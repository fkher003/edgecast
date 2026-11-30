pub mod auth_hook;
pub mod config;
pub mod cost;
pub mod lifecycle;
pub mod mediamtx;
pub mod revocation;
pub mod ws;

use std::sync::Arc;

use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use metrics_exporter_prometheus::PrometheusHandle;
use redis::aio::ConnectionManager;
use reqwest::Client;
use serde_json::{Value, json};
use tokio::sync::watch;
use tower_http::{cors::CorsLayer, trace::TraceLayer};

use crate::{config::EdgeConfig, cost::CostEngine, ws::hub::WsHub};

#[derive(Clone)]
pub struct AppState {
    pub config: EdgeConfig,
    pub redis: Option<ConnectionManager>,
    pub http: Client,
    pub metrics_handle: Option<PrometheusHandle>,
    pub ws_hub: Arc<WsHub>,
    pub cost_engine: Arc<CostEngine>,
    pub shutdown_rx: watch::Receiver<bool>,
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/metrics", get(metrics_endpoint))
        .route("/pricing", get(pricing_endpoint))
        .route(
            "/hooks/mediamtx/auth",
            post(auth_hook::handle_mediamtx_auth),
        )
        .route("/ws", get(ws::handler::ws_upgrade_handler))
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn healthz(State(state): State<AppState>) -> Json<Value> {
    Json(json!({
        "status": "ok",
        "service": "edgecast-edge",
        "version": env!("CARGO_PKG_VERSION"),
        "wsConnections": state.ws_hub.active_connections(),
    }))
}

async fn pricing_endpoint(State(state): State<AppState>) -> Json<Value> {
    Json(serde_json::to_value(state.cost_engine.pricing_config()).unwrap_or_else(|_| json!({})))
}

async fn metrics_endpoint(State(state): State<AppState>) -> String {
    if let Some(usage) = memory_stats::memory_stats() {
        metrics::gauge!("edge_process_rss_bytes").set(usage.physical_mem as f64);
    }
    state
        .metrics_handle
        .as_ref()
        .map(PrometheusHandle::render)
        .unwrap_or_default()
}
