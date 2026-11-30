use std::{net::SocketAddr, sync::Arc, time::Duration};

use chrono::Utc;
use edge::{
    AppState, build_router,
    config::EdgeConfig,
    cost::CostEngine,
    ws::{
        hub::{WsHub, run_viewer_coalescer},
        protocol::{ChatEntry, JwtClaims, ServerMessage},
    },
};
use futures_util::{SinkExt, StreamExt};
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use reqwest::Client;
use serde_json::json;
use tokio::{net::TcpListener, sync::watch, time::timeout};
use tokio_tungstenite::{connect_async, tungstenite::Message as WsMsg};

const TEST_JWT_SECRET: &str = "dev_jwt_access_secret_change_in_prod_32chars";

struct TestServer {
    ws_url: String,
    hub: Arc<WsHub>,
    shutdown_tx: watch::Sender<bool>,
}

impl Drop for TestServer {
    fn drop(&mut self) {
        let _ = self.shutdown_tx.send(true);
    }
}

async fn spawn_test_server(mut config: EdgeConfig) -> TestServer {
    config.jwt_access_secret = TEST_JWT_SECRET.to_string();
    let hub = WsHub::new(config.clone());
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    tokio::spawn(run_viewer_coalescer(hub.clone(), shutdown_rx.clone()));

    let state = AppState {
        config,
        redis: None,
        http: Client::new(),
        metrics_handle: None,
        ws_hub: hub.clone(),
        cost_engine: Arc::new(CostEngine::embedded()),
        shutdown_rx,
    };

    let app = build_router(state);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });

    TestServer {
        ws_url: format!("ws://{addr}/ws"),
        hub,
        shutdown_tx,
    }
}

fn sign_test_jwt(user_id: &str, display_name: &str, slug: &str) -> String {
    let claims = JwtClaims {
        sub: user_id.to_string(),
        email: format!("{user_id}@edgecast.local"),
        display_name: display_name.to_string(),
        channel_id: format!("ch-{slug}"),
        slug: slug.to_string(),
        exp: (Utc::now().timestamp() + 900) as usize,
    };
    encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(TEST_JWT_SECRET.as_bytes()),
    )
    .unwrap()
}

type WsStream =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn send_json(ws: &mut WsStream, val: serde_json::Value) {
    ws.send(WsMsg::Text(val.to_string().into())).await.unwrap();
}

async fn recv_server_msg(ws: &mut WsStream, wait_ms: u64) -> ServerMessage {
    let frame = timeout(Duration::from_millis(wait_ms), async {
        loop {
            match ws.next().await {
                Some(Ok(WsMsg::Text(t))) => return t,
                Some(Ok(WsMsg::Ping(_))) | Some(Ok(WsMsg::Pong(_))) => continue,
                other => panic!("unexpected ws frame while waiting for ServerMessage: {other:?}"),
            }
        }
    })
    .await
    .expect("timed out waiting for ServerMessage");

    serde_json::from_str(&frame).expect("invalid ServerMessage JSON")
}

#[tokio::test]
async fn chat_requires_auth() {
    let srv = spawn_test_server(EdgeConfig::default()).await;

    let (mut guest_a, _) = connect_async(&srv.ws_url).await.unwrap();
    let (mut guest_b, _) = connect_async(&srv.ws_url).await.unwrap();

    send_json(&mut guest_a, json!({ "type": "join", "room": "demo" })).await;
    assert!(matches!(
        recv_server_msg(&mut guest_a, 1000).await,
        ServerMessage::Joined { ref room, viewers: 1, .. } if room == "demo"
    ));

    send_json(&mut guest_b, json!({ "type": "join", "room": "demo" })).await;
    assert!(matches!(
        recv_server_msg(&mut guest_b, 1000).await,
        ServerMessage::Joined { ref room, viewers: 2, .. } if room == "demo"
    ));

    // Unauthenticated chat attempt -> error{code: "unauthorized"}
    send_json(&mut guest_a, json!({ "type": "chat", "text": "hello?" })).await;
    match recv_server_msg(&mut guest_a, 1000).await {
        ServerMessage::Error { code, .. } => assert_eq!(code, "unauthorized"),
        other => panic!("expected unauthorized error, got {other:?}"),
    }

    // Authenticate locally with HS256 JWT (no Control Plane call)
    let jwt = sign_test_jwt("u-alice", "Alice", "demo");
    send_json(&mut guest_a, json!({ "type": "auth", "token": jwt })).await;
    match recv_server_msg(&mut guest_a, 1000).await {
        ServerMessage::AuthOk {
            user_id,
            display_name,
        } => {
            assert_eq!(user_id, "u-alice");
            assert_eq!(display_name, "Alice");
        }
        other => panic!("expected auth_ok, got {other:?}"),
    }

    // Now chat succeeds and unauthenticated guest_b receives it
    send_json(
        &mut guest_a,
        json!({ "type": "chat", "text": "hello world", "clientTsMs": 12345 }),
    )
    .await;

    match recv_server_msg(&mut guest_b, 1000).await {
        ServerMessage::Chat(entry) => {
            assert_eq!(entry.room, "demo");
            assert_eq!(entry.display_name, "Alice");
            assert_eq!(entry.text, "hello world");
            assert_eq!(entry.client_ts_ms, Some(12345));
        }
        other => panic!("expected broadcast chat for guest_b, got {other:?}"),
    }
}

#[tokio::test]
async fn rate_limit_enforced() {
    let cfg = EdgeConfig {
        ws_chat_rate_per_sec: 3,
        ws_chat_burst: 5,
        ws_ip_chat_rate_per_sec: 100,
        ws_ip_chat_burst: 100,
        ws_viewer_flush_interval: Duration::from_secs(60),
        ..EdgeConfig::default()
    };
    let srv = spawn_test_server(cfg).await;

    let jwt = sign_test_jwt("u-spam", "Spammer", "demo");
    let (mut sender, _) = connect_async(format!("{}?token={jwt}", srv.ws_url))
        .await
        .unwrap();
    let (mut observer, _) = connect_async(&srv.ws_url).await.unwrap();

    send_json(&mut sender, json!({ "type": "join", "room": "demo" })).await;
    let _ = recv_server_msg(&mut sender, 1000).await;
    send_json(&mut observer, json!({ "type": "join", "room": "demo" })).await;
    let _ = recv_server_msg(&mut observer, 1000).await;

    // Fire 20 messages instantaneously; burst is 5 -> remaining must be rate_limited
    for i in 0..20 {
        send_json(
            &mut sender,
            json!({ "type": "chat", "text": format!("msg-{i}") }),
        )
        .await;
    }

    let mut sender_chat_count = 0usize;
    let mut rate_limited_count = 0usize;
    for _ in 0..20 {
        match recv_server_msg(&mut sender, 1000).await {
            ServerMessage::Chat(_) => sender_chat_count += 1,
            ServerMessage::RateLimited { retry_after_ms } => {
                assert!(retry_after_ms > 0);
                rate_limited_count += 1;
            }
            other => panic!("unexpected msg: {other:?}"),
        }
    }

    assert_eq!(sender_chat_count, 5, "only burst=5 messages should pass");
    assert_eq!(
        rate_limited_count, 15,
        "excess 15 messages must be rate_limited"
    );

    // Observer must only receive the 5 allowed messages, never the rate-limited ones
    let mut observer_received = 0usize;
    while let Ok(Some(Ok(WsMsg::Text(t)))) =
        timeout(Duration::from_millis(200), observer.next()).await
    {
        if matches!(
            serde_json::from_str::<ServerMessage>(&t),
            Ok(ServerMessage::Chat(_))
        ) {
            observer_received += 1;
        }
    }
    assert_eq!(observer_received, 5);
}

#[tokio::test]
async fn slow_consumer_is_dropped() {
    let cfg = EdgeConfig {
        ws_room_broadcast_capacity: 64,
        ws_max_lag_strikes: 1,
        ws_send_timeout: Duration::from_millis(120),
        ws_viewer_flush_interval: Duration::from_secs(60),
        ..EdgeConfig::default()
    };
    let srv = spawn_test_server(cfg).await;

    let (mut slow_client, _) = connect_async(&srv.ws_url).await.unwrap();
    let (mut fast_client, _) = connect_async(&srv.ws_url).await.unwrap();

    send_json(&mut slow_client, json!({ "type": "join", "room": "demo" })).await;
    let _ = recv_server_msg(&mut slow_client, 1000).await;

    send_json(&mut fast_client, json!({ "type": "join", "room": "demo" })).await;
    let _ = recv_server_msg(&mut fast_client, 1000).await;

    assert_eq!(srv.hub.active_connections(), 2);

    // Keep `slow_client` open WITHOUT reading a single byte while flooding the room
    // and actively draining `fast_client` in parallel.
    let fast_task = tokio::spawn(async move {
        let mut received = 0usize;
        let mut saw_sentinel = false;
        while let Ok(Some(Ok(frame))) = timeout(Duration::from_secs(5), fast_client.next()).await {
            if let WsMsg::Text(t) = frame
                && let Ok(ServerMessage::Chat(c)) = serde_json::from_str::<ServerMessage>(&t)
            {
                received += 1;
                if c.text == "sentinel-alive" {
                    saw_sentinel = true;
                    break;
                }
            }
        }
        (received, saw_sentinel)
    });

    // Push in small batches (<= 8 msgs < broadcast_capacity 64) so `fast_client` drains cleanly
    // while `slow_client`'s unread TCP buffer stalls -> triggers send_timeout or lag_strikes.
    let room = srv.hub.get_or_create_room("demo");
    let padding = "x".repeat(450);
    for i in 0..8000 {
        room.push_chat(ChatEntry {
            id: format!("id-{i}"),
            room: "demo".to_string(),
            user_id: "u-burst".to_string(),
            display_name: "Burst".to_string(),
            text: format!("{i}:{padding}"),
            ts_ms: 1,
            client_ts_ms: None,
        });
        if i % 8 == 7 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
        if srv.hub.active_connections() == 1 {
            break;
        }
    }

    // Wait briefly for slow_client's send_timeout / lag strike drop to complete
    let dropped = timeout(Duration::from_secs(3), async {
        loop {
            if srv.hub.active_connections() == 1 {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap_or(false);

    assert!(
        dropped,
        "slow consumer should have been dropped (active={})",
        srv.hub.active_connections()
    );

    // Prove fast_client is still healthy and receives new messages
    room.push_chat(ChatEntry {
        id: "sentinel".to_string(),
        room: "demo".to_string(),
        user_id: "u-burst".to_string(),
        display_name: "Burst".to_string(),
        text: "sentinel-alive".to_string(),
        ts_ms: 2,
        client_ts_ms: None,
    });

    let (fast_received, saw_sentinel) = fast_task.await.unwrap();
    assert!(
        saw_sentinel,
        "fast client must keep receiving after slow consumer drop"
    );
    assert!(fast_received > 0);
    drop(slow_client);
}

#[tokio::test]
async fn oversized_message_rejected() {
    let cfg = EdgeConfig {
        ws_max_message_bytes: 2048,
        ..EdgeConfig::default()
    };
    let srv = spawn_test_server(cfg).await;

    let (mut client, _) = connect_async(&srv.ws_url).await.unwrap();
    let big_payload = "a".repeat(4096);
    let _ = client.send(WsMsg::Text(big_payload.into())).await;

    // Server must terminate/close the connection due to max_message_size=2048
    let closed = timeout(Duration::from_secs(2), async {
        loop {
            match client.next().await {
                None | Some(Ok(WsMsg::Close(_))) | Some(Err(_)) => return true,
                Some(Ok(_)) => continue,
            }
        }
    })
    .await
    .unwrap_or(false);

    assert!(
        closed,
        "oversized WS frame must cause connection termination"
    );

    let cleaned = timeout(Duration::from_secs(2), async {
        loop {
            if srv.hub.active_connections() == 0 {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or(false);
    assert!(cleaned, "active connection permit must be released");
}

#[tokio::test]
async fn viewer_count_coalesced() {
    let cfg = EdgeConfig {
        ws_viewer_flush_interval: Duration::from_millis(250),
        ..EdgeConfig::default()
    };
    let srv = spawn_test_server(cfg).await;

    let (mut c1, _) = connect_async(&srv.ws_url).await.unwrap();
    send_json(&mut c1, json!({ "type": "join", "room": "demo" })).await;
    assert!(matches!(
        recv_server_msg(&mut c1, 1000).await,
        ServerMessage::Joined { viewers: 1, .. }
    ));

    // Rapidly join 3 more viewers before the next coalescer tick
    let mut others = Vec::new();
    for _ in 0..3 {
        let (mut c, _) = connect_async(&srv.ws_url).await.unwrap();
        send_json(&mut c, json!({ "type": "join", "room": "demo" })).await;
        let _ = recv_server_msg(&mut c, 1000).await;
        others.push(c);
    }

    // Collect viewer updates received by c1 over the next 400ms
    let mut viewer_events = Vec::new();
    let deadline = tokio::time::Instant::now() + Duration::from_millis(450);
    while tokio::time::Instant::now() < deadline {
        match timeout(Duration::from_millis(100), c1.next()).await {
            Ok(Some(Ok(WsMsg::Text(t)))) => {
                if let Ok(ServerMessage::Viewers { count, .. }) =
                    serde_json::from_str::<ServerMessage>(&t)
                {
                    viewer_events.push(count);
                }
            }
            _ => continue,
        }
    }

    assert!(
        !viewer_events.is_empty(),
        "expected coalesced viewers broadcast"
    );
    assert!(
        viewer_events.len() <= 2,
        "join burst of 3 viewers must be coalesced, got events={viewer_events:?}"
    );
    assert_eq!(*viewer_events.last().unwrap(), 4);

    // Drop 2 viewers -> coalesced down to 2
    others.truncate(1);
    let mut final_count = 0;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(600);
    while tokio::time::Instant::now() < deadline {
        if let Ok(Some(Ok(WsMsg::Text(t)))) = timeout(Duration::from_millis(100), c1.next()).await
            && let Ok(ServerMessage::Viewers { count, .. }) =
                serde_json::from_str::<ServerMessage>(&t)
        {
            final_count = count;
            if final_count == 2 {
                break;
            }
        }
    }
    assert_eq!(final_count, 2);
}

#[tokio::test]
async fn history_on_join() {
    let cfg = EdgeConfig {
        ws_chat_history_limit: 50,
        ws_chat_rate_per_sec: 1000,
        ws_chat_burst: 1000,
        ws_ip_chat_rate_per_sec: 1000,
        ws_ip_chat_burst: 1000,
        ws_viewer_flush_interval: Duration::from_secs(60),
        ..EdgeConfig::default()
    };
    let srv = spawn_test_server(cfg).await;

    let jwt = sign_test_jwt("u-hist", "Historian", "demo");
    let (mut writer, _) = connect_async(format!("{}?token={jwt}", srv.ws_url))
        .await
        .unwrap();
    send_json(&mut writer, json!({ "type": "join", "room": "demo" })).await;
    let _ = recv_server_msg(&mut writer, 1000).await;

    // Send 60 messages -> ring buffer keeps only the latest 50 (msg-10..=msg-59)
    for i in 0..60 {
        send_json(
            &mut writer,
            json!({ "type": "chat", "text": format!("msg-{i}") }),
        )
        .await;
        let _ = recv_server_msg(&mut writer, 1000).await;
    }

    let (mut latecomer, _) = connect_async(&srv.ws_url).await.unwrap();
    send_json(&mut latecomer, json!({ "type": "join", "room": "demo" })).await;

    match recv_server_msg(&mut latecomer, 1000).await {
        ServerMessage::Joined { history, .. } => {
            assert_eq!(history.len(), 50);
            assert_eq!(history.first().unwrap().text, "msg-10");
            assert_eq!(history.last().unwrap().text, "msg-59");
        }
        other => panic!("expected joined with history, got {other:?}"),
    }
}

#[tokio::test]
async fn max_connections_enforced() {
    let cfg = EdgeConfig {
        ws_max_connections: 3,
        ws_max_conns_per_ip: 10,
        ..EdgeConfig::default()
    };
    let srv = spawn_test_server(cfg).await;

    let (c1, _) = connect_async(&srv.ws_url).await.unwrap();
    let (c2, _) = connect_async(&srv.ws_url).await.unwrap();
    let (c3, _) = connect_async(&srv.ws_url).await.unwrap();
    assert_eq!(srv.hub.active_connections(), 3);

    // 4th connection must be rejected with HTTP 503 before WebSocket upgrade
    let err = connect_async(&srv.ws_url)
        .await
        .expect_err("4th connection must be rejected when ws_max_connections=3");
    let err_str = err.to_string();
    assert!(
        err_str.contains("503"),
        "expected HTTP 503 rejection, got: {err_str}"
    );

    // Closing one frees a Semaphore permit -> next connection succeeds
    drop(c1);
    let freed = timeout(Duration::from_secs(2), async {
        loop {
            if srv.hub.active_connections() == 2 {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or(false);
    assert!(freed);

    let (_c4, _) = connect_async(&srv.ws_url).await.unwrap();
    assert_eq!(srv.hub.active_connections(), 3);

    drop(c2);
    drop(c3);
}
