use std::time::Instant;

use axum::{Json, extract::State, http::StatusCode};
use redis::AsyncCommands;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tokio::time::timeout;
use tracing::{info, warn};

use crate::AppState;

pub const INTERNAL_SECRET_HEADER: &str = "x-internal-secret";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaMtxAuthRequest {
    #[serde(default)]
    pub user: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub ip: String,
    pub action: String,
    pub path: String,
    #[serde(default)]
    pub protocol: String,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub query: String,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CachedStreamKey {
    pub channel_id: String,
    pub slug: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct VerifyStreamKeyRequest<'a> {
    key_hash: &'a str,
    slug: &'a str,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct VerifyStreamKeyResponse {
    channel_id: String,
    slug: String,
}

/// Validates `live/<slug>` where `<slug>` matches `[a-z0-9-]{3,32}` without leading/trailing hyphen.
pub fn extract_channel_slug(path: &str) -> Option<&str> {
    let trimmed = path.trim_start_matches('/');
    let slug = trimmed.strip_prefix("live/")?;
    if slug.len() < 3 || slug.len() > 32 {
        return None;
    }
    if slug.starts_with('-') || slug.ends_with('-') {
        return None;
    }
    if !slug
        .bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return None;
    }
    Some(slug)
}

/// Extracts stream key from MediaMTX `query` string (`key=live_...`), falling back to `password`.
pub fn extract_stream_key(query: &str, password: &str) -> Option<String> {
    let raw_query = query.trim_start_matches('?');
    if !raw_query.is_empty() {
        for (k, v) in url::form_urlencoded::parse(raw_query.as_bytes()) {
            if k == "key" && !v.trim().is_empty() {
                return Some(v.into_owned());
            }
        }
    }
    if !password.trim().is_empty() {
        return Some(password.trim().to_string());
    }
    None
}

pub fn sha256_hex(plaintext: &str) -> String {
    let digest = Sha256::digest(plaintext.as_bytes());
    hex::encode(digest)
}

pub async fn handle_mediamtx_auth(
    State(state): State<AppState>,
    Json(req): Json<MediaMtxAuthRequest>,
) -> StatusCode {
    let started = Instant::now();

    // Public read playback is allowed without auth (normally excluded in mediamtx.yml too).
    if req.action == "read" {
        metrics::counter!("edge_auth_hook_total", "result" => "allow", "source" => "public_read")
            .increment(1);
        return StatusCode::OK;
    }

    if req.action != "publish" {
        metrics::counter!("edge_auth_hook_total", "result" => "deny", "source" => "unsupported_action")
            .increment(1);
        return StatusCode::FORBIDDEN;
    }

    let Some(slug) = extract_channel_slug(&req.path) else {
        warn!(path = %req.path, ip = %req.ip, "publish denied: invalid path");
        metrics::counter!("edge_auth_hook_total", "result" => "deny", "source" => "invalid_path")
            .increment(1);
        return StatusCode::UNAUTHORIZED;
    };

    let Some(stream_key) = extract_stream_key(&req.query, &req.password) else {
        warn!(slug = %slug, ip = %req.ip, "publish denied: missing stream key");
        metrics::counter!("edge_auth_hook_total", "result" => "deny", "source" => "missing_key")
            .increment(1);
        return StatusCode::UNAUTHORIZED;
    };

    let key_hash = sha256_hex(&stream_key);

    // 1. Fast path: Redis cache lookup (`sk:{sha256hex}`)
    if let Some(mut conn) = state.redis.clone() {
        let redis_key = format!("{}{}", state.config.key_cache_prefix, key_hash);
        match timeout(
            state.config.auth_timeout,
            conn.get::<_, Option<String>>(&redis_key),
        )
        .await
        {
            Ok(Ok(Some(raw))) => match serde_json::from_str::<CachedStreamKey>(&raw) {
                Ok(cached) if cached.slug == slug => {
                    record_latency(started, "allow", "redis");
                    info!(slug = %slug, channel_id = %cached.channel_id, ip = %req.ip, "publish allowed (redis hit)");
                    return StatusCode::OK;
                }
                Ok(cached) => {
                    record_latency(started, "deny", "slug_mismatch");
                    warn!(
                        requested_slug = %slug,
                        key_slug = %cached.slug,
                        ip = %req.ip,
                        "publish denied: slug mismatch (redis hit)"
                    );
                    return StatusCode::UNAUTHORIZED;
                }
                Err(err) => {
                    warn!(error = %err, "corrupt redis stream key payload; falling back to control plane");
                }
            },
            Ok(Ok(None)) => {
                // Cache miss -> fall through to Control Plane
            }
            Ok(Err(err)) => {
                warn!(error = %err, "redis lookup error; falling back to control plane");
            }
            Err(_) => {
                warn!("redis lookup timed out; falling back to control plane");
            }
        }
    }

    // 2. Fallback: Control Plane internal verify (fail-closed on timeout or 5xx)
    let verify_url = format!(
        "{}/internal/stream-keys/verify",
        state.config.control_plane_url.trim_end_matches('/')
    );
    let body = VerifyStreamKeyRequest {
        key_hash: &key_hash,
        slug,
    };

    let resp = timeout(
        state.config.auth_timeout,
        state
            .http
            .post(&verify_url)
            .header(INTERNAL_SECRET_HEADER, &state.config.internal_api_secret)
            .json(&body)
            .send(),
    )
    .await;

    match resp {
        Ok(Ok(res)) if res.status().is_success() => {
            match res.json::<VerifyStreamKeyResponse>().await {
                Ok(verified) if verified.slug == slug => {
                    record_latency(started, "allow", "control_plane");
                    info!(
                        slug = %slug,
                        channel_id = %verified.channel_id,
                        ip = %req.ip,
                        "publish allowed (control plane fallback)"
                    );
                    StatusCode::OK
                }
                Ok(_) => {
                    record_latency(started, "deny", "slug_mismatch");
                    StatusCode::UNAUTHORIZED
                }
                Err(err) => {
                    record_latency(started, "error", "control_plane_decode");
                    warn!(error = %err, "failed to decode control plane verify response (fail-closed)");
                    StatusCode::SERVICE_UNAVAILABLE
                }
            }
        }
        Ok(Ok(res))
            if res.status() == StatusCode::NOT_FOUND
                || res.status() == StatusCode::UNAUTHORIZED =>
        {
            record_latency(started, "deny", "control_plane");
            warn!(slug = %slug, ip = %req.ip, status = %res.status(), "publish denied by control plane");
            StatusCode::UNAUTHORIZED
        }
        Ok(Ok(res)) => {
            record_latency(started, "error", "control_plane_status");
            warn!(slug = %slug, status = %res.status(), "unexpected control plane status (fail-closed)");
            StatusCode::SERVICE_UNAVAILABLE
        }
        Ok(Err(err)) => {
            record_latency(started, "error", "control_plane_network");
            warn!(slug = %slug, error = %err, "control plane request failed (fail-closed)");
            StatusCode::SERVICE_UNAVAILABLE
        }
        Err(_) => {
            record_latency(started, "error", "timeout");
            warn!(slug = %slug, "control plane verify timed out (fail-closed)");
            StatusCode::SERVICE_UNAVAILABLE
        }
    }
}

fn record_latency(started: Instant, result: &'static str, source: &'static str) {
    let elapsed_ms = started.elapsed().as_secs_f64() * 1000.0;
    metrics::counter!("edge_auth_hook_total", "result" => result, "source" => source).increment(1);
    metrics::histogram!("edge_auth_hook_duration_ms", "source" => source).record(elapsed_ms);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_valid_and_invalid_channel_slugs() {
        assert_eq!(extract_channel_slug("live/demo"), Some("demo"));
        assert_eq!(extract_channel_slug("/live/alice-01"), Some("alice-01"));
        assert_eq!(extract_channel_slug("live/ab"), None);
        assert_eq!(extract_channel_slug("live/-bad"), None);
        assert_eq!(extract_channel_slug("live/bad-"), None);
        assert_eq!(extract_channel_slug("live/UPPER"), None);
        assert_eq!(extract_channel_slug("other/demo"), None);
    }

    #[test]
    fn extracts_key_from_query_or_password_fallback() {
        assert_eq!(
            extract_stream_key("key=live_abc123&foo=bar", ""),
            Some("live_abc123".to_string())
        );
        assert_eq!(
            extract_stream_key("?key=live_xyz", ""),
            Some("live_xyz".to_string())
        );
        assert_eq!(
            extract_stream_key("", "live_from_pass"),
            Some("live_from_pass".to_string())
        );
        assert_eq!(extract_stream_key("foo=bar", ""), None);
    }

    #[test]
    fn hashes_stream_key_identically_to_control_plane() {
        // Matches M1 seed output for `live_devkey_change_me`
        assert_eq!(
            sha256_hex("live_devkey_change_me"),
            "434538daeb3a34bf0b2f93558e23a4b65dc087dd0db2cefd04499e2e2940e28d"
        );
    }
}
