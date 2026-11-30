use std::time::Duration;

#[derive(Debug, Clone)]
pub struct EdgeConfig {
    pub listen_addr: String,
    pub redis_url: String,
    pub control_plane_url: String,
    pub internal_api_secret: String,
    pub mediamtx_api_url: String,
    pub auth_timeout: Duration,
    pub poll_interval: Duration,
    pub key_cache_prefix: String,
    pub edge_events_stream: String,
    pub edge_control_channel: String,
}

impl EdgeConfig {
    pub fn from_env() -> Self {
        let auth_timeout_ms = env_u64("EDGE_AUTH_TIMEOUT_MS", 1500);
        let poll_interval_ms = env_u64("EDGE_POLL_INTERVAL_MS", 1000);

        Self {
            listen_addr: env_or("EDGE_LISTEN_ADDR", "0.0.0.0:8080"),
            redis_url: env_or("REDIS_URL", "redis://127.0.0.1:6379"),
            control_plane_url: env_or("CONTROL_PLANE_URL", "http://127.0.0.1:4000"),
            internal_api_secret: env_or(
                "INTERNAL_API_SECRET",
                "dev_internal_shared_secret_change_me",
            ),
            mediamtx_api_url: env_or("MEDIAMTX_API_URL", "http://127.0.0.1:9997"),
            auth_timeout: Duration::from_millis(auth_timeout_ms),
            poll_interval: Duration::from_millis(poll_interval_ms),
            key_cache_prefix: env_or("EDGE_KEY_CACHE_PREFIX", "sk:"),
            edge_events_stream: env_or("EDGE_EVENTS_STREAM", "edge:events"),
            edge_control_channel: env_or("EDGE_CONTROL_CHANNEL", "edge:control"),
        }
    }
}

fn env_or(key: &str, default: &str) -> String {
    std::env::var(key)
        .ok()
        .filter(|v| !v.trim().is_empty())
        .unwrap_or_else(|| default.to_string())
}

fn env_u64(key: &str, default: u64) -> u64 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(default)
}
