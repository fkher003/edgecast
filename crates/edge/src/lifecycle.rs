use std::{collections::HashMap, sync::Arc, time::Duration};

use chrono::{DateTime, Utc};
use redis::aio::ConnectionManager;
use tokio::sync::watch;
use tracing::{debug, info, warn};

use crate::{
    auth_hook::extract_channel_slug,
    mediamtx::{MediaMtxClient, PathItem},
    ws::hub::WsHub,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionEvent {
    Started {
        slug: String,
        source_id: String,
        ts: DateTime<Utc>,
    },
    Ended {
        slug: String,
        source_id: String,
        ingest_bytes: u64,
        ts: DateTime<Utc>,
    },
}

#[derive(Debug, Clone)]
struct ActiveSession {
    source_id: String,
    last_ingest_bytes: u64,
}

/// Pure state machine tracking ready/not-ready transitions of MediaMTX paths.
#[derive(Debug, Default)]
pub struct SessionTracker {
    active: HashMap<String, ActiveSession>,
}

impl SessionTracker {
    pub fn reconcile(&mut self, paths: &[PathItem], now: DateTime<Utc>) -> Vec<SessionEvent> {
        let mut events = Vec::new();
        let mut seen_ready: HashMap<String, (String, u64)> = HashMap::new();

        for path in paths {
            if !path.ready {
                continue;
            }
            let Some(slug) = extract_channel_slug(&path.name) else {
                continue;
            };
            let source_id = path
                .source
                .as_ref()
                .map(|s| s.id.clone())
                .unwrap_or_else(|| format!("{}:{}", slug, now.timestamp()));
            seen_ready.insert(slug.to_string(), (source_id, path.bytes_received));
        }

        // Detect ended sessions (disappeared or no longer ready)
        let ended_slugs: Vec<String> = self
            .active
            .keys()
            .filter(|slug| !seen_ready.contains_key(*slug))
            .cloned()
            .collect();

        for slug in ended_slugs {
            if let Some(prev) = self.active.remove(&slug) {
                events.push(SessionEvent::Ended {
                    slug,
                    source_id: prev.source_id,
                    ingest_bytes: prev.last_ingest_bytes,
                    ts: now,
                });
            }
        }

        // Detect newly started or replaced sessions
        for (slug, (source_id, bytes_received)) in seen_ready {
            match self.active.get_mut(&slug) {
                Some(existing) if existing.source_id == source_id => {
                    existing.last_ingest_bytes = bytes_received;
                }
                Some(existing) => {
                    let old = existing.clone();
                    events.push(SessionEvent::Ended {
                        slug: slug.clone(),
                        source_id: old.source_id,
                        ingest_bytes: old.last_ingest_bytes,
                        ts: now,
                    });
                    *existing = ActiveSession {
                        source_id: source_id.clone(),
                        last_ingest_bytes: bytes_received,
                    };
                    events.push(SessionEvent::Started {
                        slug,
                        source_id,
                        ts: now,
                    });
                }
                None => {
                    self.active.insert(
                        slug.clone(),
                        ActiveSession {
                            source_id: source_id.clone(),
                            last_ingest_bytes: bytes_received,
                        },
                    );
                    events.push(SessionEvent::Started {
                        slug,
                        source_id,
                        ts: now,
                    });
                }
            }
        }

        events
    }
}

pub async fn emit_session_event(
    conn: &mut ConnectionManager,
    stream_name: &str,
    event: &SessionEvent,
) -> redis::RedisResult<String> {
    let mut cmd = redis::cmd("XADD");
    cmd.arg(stream_name).arg("*");

    match event {
        SessionEvent::Started {
            slug,
            source_id,
            ts,
        } => {
            cmd.arg("type")
                .arg("session.started")
                .arg("slug")
                .arg(slug)
                .arg("sourceId")
                .arg(source_id)
                .arg("ts")
                .arg(ts.to_rfc3339());
        }
        SessionEvent::Ended {
            slug,
            source_id,
            ingest_bytes,
            ts,
        } => {
            cmd.arg("type")
                .arg("session.ended")
                .arg("slug")
                .arg(slug)
                .arg("sourceId")
                .arg(source_id)
                .arg("ingestBytes")
                .arg(ingest_bytes.to_string())
                .arg("ts")
                .arg(ts.to_rfc3339());
        }
    }

    cmd.query_async(conn).await
}

pub async fn run_lifecycle_poller(
    mediamtx: MediaMtxClient,
    mut redis: ConnectionManager,
    ws_hub: Arc<WsHub>,
    stream_name: String,
    interval: Duration,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut tracker = SessionTracker::default();
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    info!(stream = %stream_name, interval_ms = interval.as_millis(), "lifecycle poller started");

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    info!("lifecycle poller stopping");
                    break;
                }
            }
            _ = ticker.tick() => {
                match mediamtx.list_paths().await {
                    Ok(paths) => {
                        let events = tracker.reconcile(&paths, Utc::now());
                        for event in events {
                            match &event {
                                SessionEvent::Started { slug, ts, .. } => {
                                    ws_hub.set_stream_live(slug, true, Some(ts.to_rfc3339()));
                                }
                                SessionEvent::Ended { slug, .. } => {
                                    ws_hub.set_stream_live(slug, false, None);
                                }
                            }

                            match emit_session_event(&mut redis, &stream_name, &event).await {
                                Ok(id) => {
                                    info!(stream_id = %id, ?event, "emitted lifecycle event to Redis Streams");
                                    metrics::counter!("edge_lifecycle_events_total").increment(1);
                                }
                                Err(err) => {
                                    warn!(error = %err, ?event, "failed to emit lifecycle event");
                                }
                            }
                        }
                    }
                    Err(err) => {
                        debug!(error = %err, "MediaMTX path poll failed");
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mediamtx::PathSource;

    fn ready_path(name: &str, id: &str, bytes: u64) -> PathItem {
        PathItem {
            name: name.to_string(),
            ready: true,
            ready_time: None,
            source: Some(PathSource {
                source_type: "rtmpConn".to_string(),
                id: id.to_string(),
            }),
            bytes_received: bytes,
            bytes_sent: 0,
        }
    }

    #[test]
    fn tracks_start_update_replace_and_end_transitions() {
        let mut tracker = SessionTracker::default();
        let t0 = Utc::now();

        // 1. Stream goes live
        let ev1 = tracker.reconcile(&[ready_path("live/demo", "src-1", 1000)], t0);
        assert_eq!(
            ev1,
            vec![SessionEvent::Started {
                slug: "demo".to_string(),
                source_id: "src-1".to_string(),
                ts: t0
            }]
        );

        // 2. Same source continues -> no duplicate start event, bytes updated
        let ev2 = tracker.reconcile(&[ready_path("live/demo", "src-1", 5000)], t0);
        assert!(ev2.is_empty());

        // 3. Reconnect with a new source id -> Ended(old) then Started(new)
        let ev3 = tracker.reconcile(&[ready_path("live/demo", "src-2", 200)], t0);
        assert_eq!(
            ev3,
            vec![
                SessionEvent::Ended {
                    slug: "demo".to_string(),
                    source_id: "src-1".to_string(),
                    ingest_bytes: 5000,
                    ts: t0,
                },
                SessionEvent::Started {
                    slug: "demo".to_string(),
                    source_id: "src-2".to_string(),
                    ts: t0,
                }
            ]
        );

        // 4. Stream stops -> Ended(src-2)
        let ev4 = tracker.reconcile(&[], t0);
        assert_eq!(
            ev4,
            vec![SessionEvent::Ended {
                slug: "demo".to_string(),
                source_id: "src-2".to_string(),
                ingest_bytes: 200,
                ts: t0,
            }]
        );
    }
}
