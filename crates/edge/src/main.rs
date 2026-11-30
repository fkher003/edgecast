use std::{net::SocketAddr, sync::Arc, time::Duration};

use edge::{
    AppState, build_router,
    config::EdgeConfig,
    cost::CostEngine,
    lifecycle::run_lifecycle_poller,
    mediamtx::MediaMtxClient,
    revocation::run_revocation_listener,
    ws::hub::{WsHub, run_viewer_coalescer},
};
use metrics_exporter_prometheus::PrometheusBuilder;
use reqwest::Client;
use tokio::{net::TcpListener, sync::watch};
use tracing::{info, warn};
use tracing_subscriber::{EnvFilter, fmt, layer::SubscriberExt, util::SubscriberInitExt};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info"));
    tracing_subscriber::registry()
        .with(filter)
        .with(fmt::layer().json())
        .init();

    let config = EdgeConfig::from_env();
    let metrics_handle = PrometheusBuilder::new().install_recorder()?;

    let redis_client = redis::Client::open(config.redis_url.as_str())?;
    let redis_conn = redis::aio::ConnectionManager::new(redis_client).await?;
    info!(redis_url = %config.redis_url, "connected to Redis");

    let http = Client::builder()
        .timeout(config.auth_timeout + Duration::from_millis(500))
        .build()?;
    let mediamtx = MediaMtxClient::new(config.mediamtx_api_url.clone());
    let ws_hub = WsHub::new(config.clone());
    let cost_engine = Arc::new(CostEngine::load_or_embedded(&config.pricing_config_path));

    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let poller_handle = tokio::spawn(run_lifecycle_poller(
        mediamtx.clone(),
        redis_conn.clone(),
        ws_hub.clone(),
        cost_engine.clone(),
        config.edge_events_stream.clone(),
        config.poll_interval,
        config.telemetry_interval,
        config.metrics_flush_interval,
        shutdown_rx.clone(),
    ));

    let revocation_handle = tokio::spawn(run_revocation_listener(
        config.redis_url.clone(),
        config.edge_control_channel.clone(),
        mediamtx,
        shutdown_rx.clone(),
    ));

    let coalescer_handle = tokio::spawn(run_viewer_coalescer(ws_hub.clone(), shutdown_rx.clone()));

    let state = AppState {
        config: config.clone(),
        redis: Some(redis_conn),
        http,
        metrics_handle: Some(metrics_handle),
        ws_hub,
        cost_engine,
        shutdown_rx,
    };
    let app = build_router(state);

    let listener = TcpListener::bind(&config.listen_addr).await?;
    info!(addr = %config.listen_addr, "edgecast-edge listening");

    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown_signal(shutdown_tx))
    .await?;

    let _ = tokio::time::timeout(Duration::from_secs(3), async {
        let _ = poller_handle.await;
        let _ = revocation_handle.await;
        let _ = coalescer_handle.await;
    })
    .await;

    info!("edgecast-edge shut down cleanly");
    Ok(())
}

async fn shutdown_signal(shutdown_tx: watch::Sender<bool>) {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };

    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut sig) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            sig.recv().await;
        }
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {}
        _ = terminate => {}
    }

    warn!("shutdown signal received");
    let _ = shutdown_tx.send(true);
}
