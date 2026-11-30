use std::time::Duration;

use futures_util::StreamExt;
use serde::Deserialize;
use tokio::sync::watch;
use tracing::{info, warn};

use crate::mediamtx::MediaMtxClient;

/// Matches M1 Control Plane `KeyRevokedEvent` published on Redis `edge:control`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlEvent {
    #[serde(rename = "type")]
    pub event_type: String,
    pub channel_id: String,
    pub slug: String,
    #[serde(default)]
    pub revoked_at: String,
}

pub async fn handle_control_payload(payload: &str, mediamtx: &MediaMtxClient) -> usize {
    let event = match serde_json::from_str::<ControlEvent>(payload) {
        Ok(ev) => ev,
        Err(err) => {
            warn!(error = %err, payload = %payload, "ignoring malformed edge:control message");
            return 0;
        }
    };

    if event.event_type != "key.revoked" {
        return 0;
    }

    info!(
        channel_id = %event.channel_id,
        slug = %event.slug,
        revoked_at = %event.revoked_at,
        "received key.revoked event; kicking active RTMP publisher(s)"
    );

    match mediamtx.kick_publishers_for_slug(&event.slug).await {
        Ok(count) => count,
        Err(err) => {
            warn!(slug = %event.slug, error = %err, "failed to kick publisher after key.revoked");
            0
        }
    }
}

pub async fn run_revocation_listener(
    redis_url: String,
    channel_name: String,
    mediamtx: MediaMtxClient,
    mut shutdown: watch::Receiver<bool>,
) {
    info!(channel = %channel_name, "revocation listener started");

    loop {
        if *shutdown.borrow() {
            break;
        }

        let client = match redis::Client::open(redis_url.as_str()) {
            Ok(c) => c,
            Err(err) => {
                warn!(error = %err, "invalid Redis URL for revocation listener");
                tokio::time::sleep(Duration::from_secs(2)).await;
                continue;
            }
        };

        let mut pubsub = match client.get_async_pubsub().await {
            Ok(ps) => ps,
            Err(err) => {
                warn!(error = %err, "revocation listener failed to connect to Redis; retrying");
                tokio::select! {
                    _ = shutdown.changed() => break,
                    _ = tokio::time::sleep(Duration::from_secs(1)) => continue,
                }
            }
        };

        if let Err(err) = pubsub.subscribe(&channel_name).await {
            warn!(error = %err, channel = %channel_name, "failed to subscribe; retrying");
            tokio::select! {
                _ = shutdown.changed() => break,
                _ = tokio::time::sleep(Duration::from_secs(1)) => continue,
            }
        }

        let mut stream = pubsub.on_message();
        loop {
            tokio::select! {
                _ = shutdown.changed() => {
                    if *shutdown.borrow() {
                        info!("revocation listener stopping");
                        return;
                    }
                }
                maybe_msg = stream.next() => {
                    match maybe_msg {
                        Some(msg) => {
                            if let Ok(payload) = msg.get_payload::<String>() {
                                handle_control_payload(&payload, &mediamtx).await;
                            }
                        }
                        None => {
                            warn!("Redis pub/sub stream closed; reconnecting");
                            break;
                        }
                    }
                }
            }
        }
    }
}
