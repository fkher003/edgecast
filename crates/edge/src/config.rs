use std::time::Duration;

#[derive(Debug, Clone)]
pub struct EdgeConfig {
    pub listen_addr: String,
    pub redis_url: String,
    pub control_plane_url: String,
    pub internal_api_secret: String,
    pub jwt_access_secret: String,
    pub mediamtx_api_url: String,
    pub auth_timeout: Duration,
    pub poll_interval: Duration,
    pub telemetry_interval: Duration,
    pub metrics_flush_interval: Duration,
    pub pricing_config_path: String,
    pub key_cache_prefix: String,
    pub edge_events_stream: String,
    pub edge_control_channel: String,

    // WebSocket hub tuning & RAM protection
    pub ws_max_connections: usize,
    pub ws_max_conns_per_ip: usize,
    pub ws_read_buffer_bytes: usize,
    pub ws_max_message_bytes: usize,
    pub ws_room_broadcast_capacity: usize,
    pub ws_chat_history_limit: usize,
    pub ws_chat_rate_per_sec: u32,
    pub ws_chat_burst: u32,
    pub ws_ip_chat_rate_per_sec: u32,
    pub ws_ip_chat_burst: u32,
    pub ws_viewer_flush_interval: Duration,
    pub ws_send_timeout: Duration,
    pub ws_max_lag_strikes: u32,
    pub ws_heartbeat_interval: Duration,
    pub ws_heartbeat_timeout: Duration,
}

impl Default for EdgeConfig {
    fn default() -> Self {
        Self {
            listen_addr: "0.0.0.0:8080".to_string(),
            redis_url: "redis://127.0.0.1:6379".to_string(),
            control_plane_url: "http://127.0.0.1:4000".to_string(),
            internal_api_secret: "dev_internal_shared_secret_change_me".to_string(),
            jwt_access_secret: "dev_jwt_access_secret_change_in_prod_32chars".to_string(),
            mediamtx_api_url: "http://127.0.0.1:9997".to_string(),
            auth_timeout: Duration::from_millis(1500),
            poll_interval: Duration::from_millis(1000),
            telemetry_interval: Duration::from_millis(2000),
            metrics_flush_interval: Duration::from_secs(60),
            pricing_config_path: "config/pricing.yaml".to_string(),
            key_cache_prefix: "sk:".to_string(),
            edge_events_stream: "edge:events".to_string(),
            edge_control_channel: "edge:control".to_string(),

            ws_max_connections: 10_000,
            ws_max_conns_per_ip: 2_000,
            ws_read_buffer_bytes: 4 * 1024,
            ws_max_message_bytes: 2 * 1024,
            ws_room_broadcast_capacity: 256,
            ws_chat_history_limit: 50,
            ws_chat_rate_per_sec: 3,
            ws_chat_burst: 5,
            ws_ip_chat_rate_per_sec: 50,
            ws_ip_chat_burst: 100,
            ws_viewer_flush_interval: Duration::from_millis(2000),
            ws_send_timeout: Duration::from_millis(2000),
            ws_max_lag_strikes: 2,
            ws_heartbeat_interval: Duration::from_secs(15),
            ws_heartbeat_timeout: Duration::from_secs(30),
        }
    }
}

impl EdgeConfig {
    pub fn from_env() -> Self {
        let d = Self::default();
        Self {
            listen_addr: env_or("EDGE_LISTEN_ADDR", &d.listen_addr),
            redis_url: env_or("REDIS_URL", &d.redis_url),
            control_plane_url: env_or("CONTROL_PLANE_URL", &d.control_plane_url),
            internal_api_secret: env_or("INTERNAL_API_SECRET", &d.internal_api_secret),
            jwt_access_secret: env_or("JWT_ACCESS_SECRET", &d.jwt_access_secret),
            mediamtx_api_url: env_or("MEDIAMTX_API_URL", &d.mediamtx_api_url),
            auth_timeout: Duration::from_millis(env_u64(
                "EDGE_AUTH_TIMEOUT_MS",
                d.auth_timeout.as_millis() as u64,
            )),
            poll_interval: Duration::from_millis(env_u64(
                "EDGE_POLL_INTERVAL_MS",
                d.poll_interval.as_millis() as u64,
            )),
            telemetry_interval: Duration::from_millis(env_u64(
                "EDGE_TELEMETRY_INTERVAL_MS",
                d.telemetry_interval.as_millis() as u64,
            )),
            metrics_flush_interval: Duration::from_secs(env_u64(
                "EDGE_METRICS_FLUSH_SEC",
                d.metrics_flush_interval.as_secs(),
            )),
            pricing_config_path: env_or("EDGE_PRICING_CONFIG_PATH", &d.pricing_config_path),
            key_cache_prefix: env_or("EDGE_KEY_CACHE_PREFIX", &d.key_cache_prefix),
            edge_events_stream: env_or("EDGE_EVENTS_STREAM", &d.edge_events_stream),
            edge_control_channel: env_or("EDGE_CONTROL_CHANNEL", &d.edge_control_channel),

            ws_max_connections: env_usize("EDGE_WS_MAX_CONNECTIONS", d.ws_max_connections),
            ws_max_conns_per_ip: env_usize("EDGE_WS_MAX_CONNS_PER_IP", d.ws_max_conns_per_ip),
            ws_read_buffer_bytes: env_usize("EDGE_WS_READ_BUFFER_BYTES", d.ws_read_buffer_bytes),
            ws_max_message_bytes: env_usize("EDGE_WS_MAX_MESSAGE_BYTES", d.ws_max_message_bytes),
            ws_room_broadcast_capacity: env_usize(
                "EDGE_WS_ROOM_BROADCAST_CAPACITY",
                d.ws_room_broadcast_capacity,
            ),
            ws_chat_history_limit: env_usize("EDGE_WS_CHAT_HISTORY_LIMIT", d.ws_chat_history_limit),
            ws_chat_rate_per_sec: env_u32("EDGE_WS_CHAT_RATE_PER_SEC", d.ws_chat_rate_per_sec),
            ws_chat_burst: env_u32("EDGE_WS_CHAT_BURST", d.ws_chat_burst),
            ws_ip_chat_rate_per_sec: env_u32(
                "EDGE_WS_IP_CHAT_RATE_PER_SEC",
                d.ws_ip_chat_rate_per_sec,
            ),
            ws_ip_chat_burst: env_u32("EDGE_WS_IP_CHAT_BURST", d.ws_ip_chat_burst),
            ws_viewer_flush_interval: Duration::from_millis(env_u64(
                "EDGE_WS_VIEWER_FLUSH_MS",
                d.ws_viewer_flush_interval.as_millis() as u64,
            )),
            ws_send_timeout: Duration::from_millis(env_u64(
                "EDGE_WS_SEND_TIMEOUT_MS",
                d.ws_send_timeout.as_millis() as u64,
            )),
            ws_max_lag_strikes: env_u32("EDGE_WS_MAX_LAG_STRIKES", d.ws_max_lag_strikes),
            ws_heartbeat_interval: Duration::from_secs(env_u64(
                "EDGE_WS_HEARTBEAT_INTERVAL_SEC",
                d.ws_heartbeat_interval.as_secs(),
            )),
            ws_heartbeat_timeout: Duration::from_secs(env_u64(
                "EDGE_WS_HEARTBEAT_TIMEOUT_SEC",
                d.ws_heartbeat_timeout.as_secs(),
            )),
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

fn env_u32(key: &str, default: u32) -> u32 {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse::<u32>().ok())
        .unwrap_or(default)
}

fn env_usize(key: &str, default: usize) -> usize {
    std::env::var(key)
        .ok()
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(default)
}
