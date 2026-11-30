pub mod auth_hook;
pub mod config;
pub mod lifecycle;
pub mod mediamtx;
pub mod revocation;

use axum::{
    Json, Router,
    extract::State,
    routing::{get, post},
};
use metrics_exporter_prometheus::PrometheusHandle;
use redis::aio::ConnectionManager;
use reqwest::Client;
use serde_json::{Value, json};
use tower_http::{cors::CorsLayer, trace::TraceLayer};

use crate::config::EdgeConfig;

#[derive(Clone)]
pub struct AppState {
    pub config: EdgeConfig,
    pub redis: Option<ConnectionManager>,
    pub http: Client,
    pub metrics_handle: Option<PrometheusHandle>,
}

pub fn build_router(state: AppState) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/metrics", get(metrics_endpoint))
        .route(
            "/hooks/mediamtx/auth",
            post(auth_hook::handle_mediamtx_auth),
        )
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
        .with_state(state)
}

async fn healthz() -> Json<Value> {
    Json(json!({
        "status": "ok",
        "service": "edgecast-edge",
        "version": env!("CARGO_PKG_VERSION"),
    }))
}

async fn metrics_endpoint(State(state): State<AppState>) -> String {
    state
        .metrics_handle
        .as_ref()
        .map(PrometheusHandle::render)
        .unwrap_or_default()
}
