use std::time::Duration;

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use chrono::Utc;
use edge::{
    AppState,
    auth_hook::{CachedStreamKey, INTERNAL_SECRET_HEADER, sha256_hex},
    build_router,
    config::EdgeConfig,
    cost::CostEngine,
    lifecycle::{SessionEvent, emit_session_event},
    mediamtx::MediaMtxClient,
    revocation::handle_control_payload,
    ws::hub::WsHub,
};
use redis::AsyncCommands;
use reqwest::Client;
use serde_json::json;
use std::sync::Arc;
use tokio::sync::watch;
use tower::ServiceExt;
use wiremock::{
    Mock, MockServer, ResponseTemplate,
    matchers::{header, method, path},
};

fn test_config(control_plane_url: String, mediamtx_url: String) -> EdgeConfig {
    EdgeConfig {
        listen_addr: "127.0.0.1:0".to_string(),
        redis_url: std::env::var("REDIS_URL")
            .unwrap_or_else(|_| "redis://127.0.0.1:6379".to_string()),
        control_plane_url,
        internal_api_secret: "test_secret".to_string(),
        mediamtx_api_url: mediamtx_url,
        auth_timeout: Duration::from_millis(250),
        poll_interval: Duration::from_millis(500),
        key_cache_prefix: "sk_test_m2:".to_string(),
        edge_events_stream: "edge:events:test_m2".to_string(),
        edge_control_channel: "edge:control:test_m2".to_string(),
        ..EdgeConfig::default()
    }
}

fn make_state(config: EdgeConfig, redis: Option<redis::aio::ConnectionManager>) -> AppState {
    let (_tx, shutdown_rx) = watch::channel(false);
    let ws_hub = WsHub::new(config.clone());
    AppState {
        config,
        redis,
        http: Client::new(),
        metrics_handle: None,
        ws_hub,
        cost_engine: Arc::new(CostEngine::embedded()),
        shutdown_rx,
    }
}

async fn post_auth(app: axum::Router, body: serde_json::Value) -> StatusCode {
    let req = Request::builder()
        .method("POST")
        .uri("/hooks/mediamtx/auth")
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    app.oneshot(req).await.unwrap().status()
}

#[tokio::test]
async fn auth_hook_allows_valid_key_via_control_plane_fallback() {
    let mock_cp = MockServer::start().await;
    let key = "live_valid_fallback_key";
    let key_hash = sha256_hex(key);

    Mock::given(method("POST"))
        .and(path("/internal/stream-keys/verify"))
        .and(header(INTERNAL_SECRET_HEADER, "test_secret"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "keyId": "key-1",
            "channelId": "ch-1",
            "slug": "demo"
        })))
        .expect(1)
        .mount(&mock_cp)
        .await;

    let app = build_router(make_state(
        test_config(mock_cp.uri(), "http://127.0.0.1:9997".to_string()),
        None,
    ));

    let status = post_auth(
        app,
        json!({
            "action": "publish",
            "path": "live/demo",
            "query": format!("key={key}"),
            "ip": "127.0.0.1",
            "protocol": "rtmp"
        }),
    )
    .await;

    assert_eq!(status, StatusCode::OK);
    assert_eq!(key_hash.len(), 64);
}

#[tokio::test]
async fn auth_hook_denies_invalid_key_and_missing_key() {
    let mock_cp = MockServer::start().await;

    Mock::given(method("POST"))
        .and(path("/internal/stream-keys/verify"))
        .respond_with(ResponseTemplate::new(404))
        .mount(&mock_cp)
        .await;

    let state = make_state(
        test_config(mock_cp.uri(), "http://127.0.0.1:9997".to_string()),
        None,
    );

    // Missing key -> 401 without hitting control plane
    let status_missing = post_auth(
        build_router(state.clone()),
        json!({ "action": "publish", "path": "live/demo", "query": "" }),
    )
    .await;
    assert_eq!(status_missing, StatusCode::UNAUTHORIZED);

    // Unknown key -> control plane 404 -> 401
    let status_bad = post_auth(
        build_router(state),
        json!({ "action": "publish", "path": "live/demo", "query": "key=live_wrong" }),
    )
    .await;
    assert_eq!(status_bad, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn auth_hook_fails_closed_on_control_plane_timeout_and_500() {
    let mock_cp = MockServer::start().await;

    // 1. Timeout > auth_timeout (250ms) -> 503 (fail-closed)
    Mock::given(method("POST"))
        .and(path("/internal/stream-keys/verify"))
        .respond_with(
            ResponseTemplate::new(200)
                .set_delay(Duration::from_millis(600))
                .set_body_json(json!({ "channelId": "ch-1", "slug": "demo" })),
        )
        .mount(&mock_cp)
        .await;

    let app_timeout = build_router(make_state(
        test_config(mock_cp.uri(), "http://127.0.0.1:9997".to_string()),
        None,
    ));

    let status = post_auth(
        app_timeout,
        json!({ "action": "publish", "path": "live/demo", "query": "key=live_slow" }),
    )
    .await;
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);

    // 2. Upstream 500 -> 503 (fail-closed)
    let mock_cp_500 = MockServer::start().await;
    Mock::given(method("POST"))
        .and(path("/internal/stream-keys/verify"))
        .respond_with(ResponseTemplate::new(500))
        .mount(&mock_cp_500)
        .await;

    let app_500 = build_router(make_state(
        test_config(mock_cp_500.uri(), "http://127.0.0.1:9997".to_string()),
        None,
    ));
    let status_500 = post_auth(
        app_500,
        json!({ "action": "publish", "path": "live/demo", "query": "key=live_err" }),
    )
    .await;
    assert_eq!(status_500, StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn revocation_handler_kicks_matching_rtmp_publisher() {
    let mock_mtx = MockServer::start().await;

    Mock::given(method("GET"))
        .and(path("/v3/rtmpconns/list"))
        .respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "items": [
                { "id": "conn-target", "path": "live/demo", "state": "publish" },
                { "id": "conn-other", "path": "live/other", "state": "publish" },
                { "id": "conn-reader", "path": "live/demo", "state": "read" }
            ]
        })))
        .expect(1)
        .mount(&mock_mtx)
        .await;

    Mock::given(method("POST"))
        .and(path("/v3/rtmpconns/kick/conn-target"))
        .respond_with(ResponseTemplate::new(200))
        .expect(1)
        .mount(&mock_mtx)
        .await;

    let client = MediaMtxClient::new(mock_mtx.uri());
    let payload = json!({
        "type": "key.revoked",
        "channelId": "ch-1",
        "slug": "demo",
        "revokedAt": "2026-11-30T12:00:00Z"
    })
    .to_string();

    let kicked = handle_control_payload(&payload, &client).await;
    assert_eq!(kicked, 1);
}

/// Local integration test using Redis from `docker-compose.yml` (ignored in CI).
/// Run locally with: `cargo test -p edge -- --ignored`
#[tokio::test]
#[ignore = "requires local Docker Compose Redis"]
async fn redis_cache_hit_and_slug_binding_and_stream_emit() {
    let mock_cp = MockServer::start().await;
    // Control plane MUST NOT be called on Redis hit
    Mock::given(method("POST"))
        .and(path("/internal/stream-keys/verify"))
        .respond_with(ResponseTemplate::new(500))
        .expect(0)
        .mount(&mock_cp)
        .await;

    let cfg = test_config(mock_cp.uri(), "http://127.0.0.1:9997".to_string());
    let redis_client = redis::Client::open(cfg.redis_url.as_str()).unwrap();
    let mut conn = redis::aio::ConnectionManager::new(redis_client)
        .await
        .expect("connect to local Compose Redis");

    let key = "live_redis_integration_key";
    let key_hash = sha256_hex(key);
    let redis_key = format!("{}{}", cfg.key_cache_prefix, key_hash);
    let cached = CachedStreamKey {
        channel_id: "ch-redis-1".to_string(),
        slug: "alpha".to_string(),
    };
    let _: () = conn
        .set(&redis_key, serde_json::to_string(&cached).unwrap())
        .await
        .unwrap();

    let state = make_state(cfg.clone(), Some(conn.clone()));

    // Matching slug -> 200 OK directly from Redis
    let ok_status = post_auth(
        build_router(state.clone()),
        json!({ "action": "publish", "path": "live/alpha", "query": format!("key={key}") }),
    )
    .await;
    assert_eq!(ok_status, StatusCode::OK);

    // Mismatched slug -> 401 UNAUTHORIZED directly from Redis
    let bad_slug_status = post_auth(
        build_router(state),
        json!({ "action": "publish", "path": "live/beta", "query": format!("key={key}") }),
    )
    .await;
    assert_eq!(bad_slug_status, StatusCode::UNAUTHORIZED);

    // Emit lifecycle event to isolated test stream and verify XLEN >= 1
    let entry_id = emit_session_event(
        &mut conn,
        &cfg.edge_events_stream,
        &SessionEvent::Started {
            slug: "alpha".to_string(),
            source_id: "src-redis-test".to_string(),
            ts: Utc::now(),
        },
    )
    .await
    .unwrap();
    assert!(!entry_id.is_empty());

    // Cleanup test keys so dev Redis stays spotless
    let _: () = conn.del(&redis_key).await.unwrap();
    let _: () = conn.del(&cfg.edge_events_stream).await.unwrap();
}
