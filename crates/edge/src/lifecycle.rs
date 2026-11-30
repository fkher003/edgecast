use std::{collections::HashMap, sync::Arc, time::Duration};

use chrono::{DateTime, Timelike, Utc};
use redis::aio::ConnectionManager;
use tokio::sync::watch;
use tracing::{debug, info, warn};

use crate::{
    auth_hook::extract_channel_slug,
    cost::CostEngine,
    mediamtx::{HlsMuxerItem, MediaMtxClient, PathItem},
    ws::{hub::WsHub, protocol::ServerMessage},
};

#[derive(Debug, Clone, PartialEq)]
pub enum SessionEvent {
    Started {
        slug: String,
        source_id: String,
        ts: DateTime<Utc>,
    },
    MetricsMinute {
        slug: String,
        source_id: String,
        minute: DateTime<Utc>,
        ingest_bytes: u64,
        egress_bytes: u64,
        viewers: usize,
    },
    Ended {
        slug: String,
        source_id: String,
        ingest_bytes: u64,
        egress_bytes: u64,
        peak_viewers: usize,
        est_cost_cdn_usd: f64,
        est_cost_selfhost_usd: f64,
        ts: DateTime<Utc>,
    },
}

#[derive(Debug, Default)]
pub struct ReconcileOutput {
    pub events: Vec<SessionEvent>,
    pub telemetry: Vec<(String, ServerMessage)>,
}

/// Computes delta from a monotonic byte counter that may reset to 0 (e.g. MediaMTX on-demand HLS muxer).
/// Never underflows and preserves bytes accumulated after a reset.
pub fn monotonic_delta(prev: u64, current: u64) -> u64 {
    if current >= prev {
        current - prev
    } else {
        current
    }
}

#[derive(Debug, Clone)]
struct ActiveSession {
    source_id: String,
    started_at: DateTime<Utc>,
    prev_raw_ingest: u64,
    total_ingest_bytes: u64,
    prev_raw_hls_egress: Option<u64>,
    total_egress_bytes: u64,
    peak_viewers: usize,

    // Rolling window for 2s WS telemetry bitrate calculation
    last_telemetry_at: DateTime<Utc>,
    window_ingest_bytes: u64,
    window_egress_bytes: u64,

    // Accumulator for periodic `metrics.minute` Redis Stream persistence
    last_metrics_flush_at: DateTime<Utc>,
    minute_ingest_bytes: u64,
    minute_egress_bytes: u64,
    minute_peak_viewers: usize,
}

impl ActiveSession {
    fn new(
        source_id: String,
        now: DateTime<Utc>,
        initial_ingest: u64,
        initial_hls_egress: Option<u64>,
        viewers: usize,
    ) -> Self {
        let egress_init = initial_hls_egress.unwrap_or(0);
        Self {
            source_id,
            started_at: now,
            prev_raw_ingest: initial_ingest,
            total_ingest_bytes: initial_ingest,
            prev_raw_hls_egress: initial_hls_egress,
            total_egress_bytes: egress_init,
            peak_viewers: viewers,
            last_telemetry_at: now,
            window_ingest_bytes: 0,
            window_egress_bytes: 0,
            last_metrics_flush_at: now,
            minute_ingest_bytes: initial_ingest,
            minute_egress_bytes: egress_init,
            minute_peak_viewers: viewers,
        }
    }

    fn update_sample(&mut self, raw_ingest: u64, raw_hls_egress: Option<u64>, viewers: usize) {
        let ingest_delta = monotonic_delta(self.prev_raw_ingest, raw_ingest);
        self.prev_raw_ingest = raw_ingest;
        self.total_ingest_bytes = self.total_ingest_bytes.saturating_add(ingest_delta);
        self.window_ingest_bytes = self.window_ingest_bytes.saturating_add(ingest_delta);
        self.minute_ingest_bytes = self.minute_ingest_bytes.saturating_add(ingest_delta);

        // On-demand HLS muxer (`hlsAlwaysRemux: no`) can disappear when 0 viewers watch
        // and reappear starting at 0 when a viewer joins later.
        let egress_delta = match (self.prev_raw_hls_egress, raw_hls_egress) {
            (Some(prev), Some(curr)) => monotonic_delta(prev, curr),
            (None, Some(curr)) => curr,
            (_, None) => 0,
        };
        self.prev_raw_hls_egress = raw_hls_egress;
        self.total_egress_bytes = self.total_egress_bytes.saturating_add(egress_delta);
        self.window_egress_bytes = self.window_egress_bytes.saturating_add(egress_delta);
        self.minute_egress_bytes = self.minute_egress_bytes.saturating_add(egress_delta);

        if viewers > self.peak_viewers {
            self.peak_viewers = viewers;
        }
        if viewers > self.minute_peak_viewers {
            self.minute_peak_viewers = viewers;
        }
    }

    fn build_ended_event(
        &self,
        slug: String,
        now: DateTime<Utc>,
        cost_engine: &CostEngine,
    ) -> SessionEvent {
        let duration_secs = (now - self.started_at).num_milliseconds().max(0) as f64 / 1000.0;
        let est = cost_engine.estimate_session(self.total_egress_bytes, duration_secs);
        SessionEvent::Ended {
            slug,
            source_id: self.source_id.clone(),
            ingest_bytes: self.total_ingest_bytes,
            egress_bytes: self.total_egress_bytes,
            peak_viewers: self.peak_viewers,
            est_cost_cdn_usd: round6(est.cdn_usd),
            est_cost_selfhost_usd: round6(est.selfhost_usd),
            ts: now,
        }
    }
}

fn round6(v: f64) -> f64 {
    (v * 1_000_000.0).round() / 1_000_000.0
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}

/// Pure state machine tracking MediaMTX path lifecycle, HLS egress deltas, viewer peaks, and cost estimates.
#[derive(Debug, Default)]
pub struct SessionTracker {
    active: HashMap<String, ActiveSession>,
}

impl SessionTracker {
    #[allow(clippy::too_many_arguments)]
    pub fn reconcile<F>(
        &mut self,
        paths: &[PathItem],
        hls_muxers: &[HlsMuxerItem],
        viewer_lookup: F,
        now: DateTime<Utc>,
        telemetry_interval: Duration,
        metrics_flush_interval: Duration,
        cost_engine: &CostEngine,
    ) -> ReconcileOutput
    where
        F: Fn(&str) -> usize,
    {
        let mut out = ReconcileOutput::default();

        // Map slug -> current HLS muxer bytesSent (true HTTP egress per M0 spike)
        let mut hls_by_slug: HashMap<&str, u64> = HashMap::new();
        for muxer in hls_muxers {
            if let Some(slug) = extract_channel_slug(&muxer.path) {
                hls_by_slug.insert(slug, muxer.bytes_sent);
            }
        }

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

        // 1. Detect ended sessions (disappeared or no longer ready)
        let ended_slugs: Vec<String> = self
            .active
            .keys()
            .filter(|slug| !seen_ready.contains_key(*slug))
            .cloned()
            .collect();

        for slug in ended_slugs {
            if let Some(prev) = self.active.remove(&slug) {
                out.events
                    .push(prev.build_ended_event(slug, now, cost_engine));
            }
        }

        // 2. Detect newly started, replaced, or continuing live sessions
        for (slug, (source_id, raw_ingest)) in seen_ready {
            let viewers = viewer_lookup(&slug);
            let raw_hls = hls_by_slug.get(slug.as_str()).copied();

            match self.active.get_mut(&slug) {
                Some(existing) if existing.source_id == source_id => {
                    existing.update_sample(raw_ingest, raw_hls, viewers);

                    // Emit WS telemetry every `telemetry_interval` (default 2s)
                    let tel_elapsed_ms = (now - existing.last_telemetry_at).num_milliseconds();
                    if tel_elapsed_ms >= telemetry_interval.as_millis() as i64 {
                        let dt_secs = (tel_elapsed_ms as f64 / 1000.0).max(0.001);
                        let ingest_kbps = round2(
                            (existing.window_ingest_bytes as f64 * 8.0) / (dt_secs * 1000.0),
                        );
                        let egress_kbps = round2(
                            (existing.window_egress_bytes as f64 * 8.0) / (dt_secs * 1000.0),
                        );
                        let duration_secs =
                            (now - existing.started_at).num_milliseconds().max(0) as f64 / 1000.0;
                        let est = cost_engine
                            .estimate_session(existing.total_egress_bytes, duration_secs);

                        out.telemetry.push((
                            slug.clone(),
                            ServerMessage::Telemetry {
                                room: slug.clone(),
                                ingest_kbps,
                                egress_kbps,
                                egress_gb: round6(est.egress_gb),
                                est_cost_cdn_usd: round6(est.cdn_usd),
                                est_cost_selfhost_usd: round6(est.selfhost_usd),
                                viewers,
                                ts_ms: now.timestamp_millis(),
                            },
                        ));

                        existing.window_ingest_bytes = 0;
                        existing.window_egress_bytes = 0;
                        existing.last_telemetry_at = now;
                    }

                    // Emit `metrics.minute` to Redis Streams every `metrics_flush_interval` (default 60s)
                    let flush_elapsed_ms =
                        (now - existing.last_metrics_flush_at).num_milliseconds();
                    if flush_elapsed_ms >= metrics_flush_interval.as_millis() as i64 {
                        let bucket_ts = now.with_nanosecond(0).unwrap_or(now);
                        out.events.push(SessionEvent::MetricsMinute {
                            slug: slug.clone(),
                            source_id: existing.source_id.clone(),
                            minute: bucket_ts,
                            ingest_bytes: existing.minute_ingest_bytes,
                            egress_bytes: existing.minute_egress_bytes,
                            viewers: existing.minute_peak_viewers,
                        });

                        existing.minute_ingest_bytes = 0;
                        existing.minute_egress_bytes = 0;
                        existing.minute_peak_viewers = viewers;
                        existing.last_metrics_flush_at = now;
                    }
                }
                Some(existing) => {
                    out.events
                        .push(existing.build_ended_event(slug.clone(), now, cost_engine));
                    *existing =
                        ActiveSession::new(source_id.clone(), now, raw_ingest, raw_hls, viewers);
                    out.events.push(SessionEvent::Started {
                        slug,
                        source_id,
                        ts: now,
                    });
                }
                None => {
                    self.active.insert(
                        slug.clone(),
                        ActiveSession::new(source_id.clone(), now, raw_ingest, raw_hls, viewers),
                    );
                    out.events.push(SessionEvent::Started {
                        slug,
                        source_id,
                        ts: now,
                    });
                }
            }
        }

        out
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
        SessionEvent::MetricsMinute {
            slug,
            source_id,
            minute,
            ingest_bytes,
            egress_bytes,
            viewers,
        } => {
            cmd.arg("type")
                .arg("metrics.minute")
                .arg("slug")
                .arg(slug)
                .arg("sourceId")
                .arg(source_id)
                .arg("minute")
                .arg(minute.to_rfc3339())
                .arg("ingestBytes")
                .arg(ingest_bytes.to_string())
                .arg("egressBytes")
                .arg(egress_bytes.to_string())
                .arg("viewers")
                .arg(viewers.to_string());
        }
        SessionEvent::Ended {
            slug,
            source_id,
            ingest_bytes,
            egress_bytes,
            peak_viewers,
            est_cost_cdn_usd,
            est_cost_selfhost_usd,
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
                .arg("egressBytes")
                .arg(egress_bytes.to_string())
                .arg("peakViewers")
                .arg(peak_viewers.to_string())
                .arg("estCostCdnUsd")
                .arg(format!("{est_cost_cdn_usd:.6}"))
                .arg("estCostSelfhostUsd")
                .arg(format!("{est_cost_selfhost_usd:.6}"))
                .arg("ts")
                .arg(ts.to_rfc3339());
        }
    }

    cmd.query_async(conn).await
}

#[allow(clippy::too_many_arguments)]
pub async fn run_lifecycle_poller(
    mediamtx: MediaMtxClient,
    mut redis: ConnectionManager,
    ws_hub: Arc<WsHub>,
    cost_engine: Arc<CostEngine>,
    stream_name: String,
    poll_interval: Duration,
    telemetry_interval: Duration,
    metrics_flush_interval: Duration,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut tracker = SessionTracker::default();
    let mut ticker = tokio::time::interval(poll_interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    info!(
        stream = %stream_name,
        poll_ms = poll_interval.as_millis(),
        telemetry_ms = telemetry_interval.as_millis(),
        metrics_flush_sec = metrics_flush_interval.as_secs(),
        "lifecycle & telemetry poller started"
    );

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    info!("lifecycle & telemetry poller stopping");
                    break;
                }
            }
            _ = ticker.tick() => {
                let paths = match mediamtx.list_paths().await {
                    Ok(p) => p,
                    Err(err) => {
                        debug!(error = %err, "MediaMTX path poll failed");
                        continue;
                    }
                };
                let hls_muxers = match mediamtx.list_hls_muxers().await {
                    Ok(m) => m,
                    Err(err) => {
                        debug!(error = %err, "MediaMTX hlsmuxers poll failed");
                        Vec::new()
                    }
                };

                let out = tracker.reconcile(
                    &paths,
                    &hls_muxers,
                    |slug| ws_hub.room_viewer_count(slug),
                    Utc::now(),
                    telemetry_interval,
                    metrics_flush_interval,
                    &cost_engine,
                );

                for (slug, msg) in out.telemetry {
                    ws_hub.broadcast_telemetry(&slug, msg);
                }

                for event in out.events {
                    match &event {
                        SessionEvent::Started { slug, ts, .. } => {
                            ws_hub.set_stream_live(slug, true, Some(ts.to_rfc3339()));
                        }
                        SessionEvent::Ended { slug, .. } => {
                            ws_hub.set_stream_live(slug, false, None);
                        }
                        SessionEvent::MetricsMinute { .. } => {}
                    }

                    match emit_session_event(&mut redis, &stream_name, &event).await {
                        Ok(id) => {
                            info!(stream_id = %id, ?event, "emitted event to Redis Streams");
                            metrics::counter!("edge_lifecycle_events_total").increment(1);
                        }
                        Err(err) => {
                            warn!(error = %err, ?event, "failed to emit event to Redis Streams");
                        }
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

    fn hls_muxer(path: &str, bytes_sent: u64) -> HlsMuxerItem {
        HlsMuxerItem {
            path: path.to_string(),
            bytes_sent,
        }
    }

    #[test]
    fn monotonic_delta_handles_normal_growth_and_counter_reset() {
        assert_eq!(monotonic_delta(100, 250), 150);
        assert_eq!(monotonic_delta(250, 250), 0);
        // Counter reset to 0 and advanced to 42 -> delta is 42 (no underflow!)
        assert_eq!(monotonic_delta(500_000, 42), 42);
        assert_eq!(monotonic_delta(500_000, 0), 0);
    }

    #[test]
    fn hls_muxer_reset_and_disappear_reappear_preserves_total_egress() {
        let mut tracker = SessionTracker::default();
        let cost = CostEngine::embedded();
        let t0 = Utc::now();
        let tel_iv = Duration::from_secs(2);
        let flush_iv = Duration::from_secs(60);

        // t=0: stream starts, 0 viewers, no HLS muxer
        let o0 = tracker.reconcile(
            &[ready_path("live/demo", "src-1", 1000)],
            &[],
            |_| 0,
            t0,
            tel_iv,
            flush_iv,
            &cost,
        );
        assert!(matches!(
            o0.events.as_slice(),
            [SessionEvent::Started { .. }]
        ));

        // t=2s: viewer joins -> muxer created with 500_000 bytes
        let t2 = t0 + chrono::Duration::seconds(2);
        let o1 = tracker.reconcile(
            &[ready_path("live/demo", "src-1", 601_000)],
            &[hls_muxer("live/demo", 500_000)],
            |_| 2,
            t2,
            tel_iv,
            flush_iv,
            &cost,
        );
        assert_eq!(o1.telemetry.len(), 1);
        if let ServerMessage::Telemetry {
            ingest_kbps,
            egress_kbps,
            viewers,
            ..
        } = &o1.telemetry[0].1
        {
            // 600_000 B * 8 / 2s / 1000 = 2400 kbps
            assert!((*ingest_kbps - 2400.0).abs() < 1.0);
            // 500_000 B * 8 / 2s / 1000 = 2000 kbps
            assert!((*egress_kbps - 2000.0).abs() < 1.0);
            assert_eq!(*viewers, 2);
        } else {
            panic!("expected Telemetry message");
        }

        // t=4s: muxer closed & reopened between polls -> raw bytes_sent dropped from 500_000 to 120_000
        let t4 = t0 + chrono::Duration::seconds(4);
        let _ = tracker.reconcile(
            &[ready_path("live/demo", "src-1", 1_201_000)],
            &[hls_muxer("live/demo", 120_000)],
            |_| 5,
            t4,
            tel_iv,
            flush_iv,
            &cost,
        );

        // t=5s: muxer disappears (0 viewers)
        let t5 = t0 + chrono::Duration::seconds(5);
        let _ = tracker.reconcile(
            &[ready_path("live/demo", "src-1", 1_501_000)],
            &[],
            |_| 0,
            t5,
            tel_iv,
            flush_iv,
            &cost,
        );

        // t=6s: muxer reappears with 80_000 bytes
        let t6 = t0 + chrono::Duration::seconds(6);
        let _ = tracker.reconcile(
            &[ready_path("live/demo", "src-1", 1_801_000)],
            &[hls_muxer("live/demo", 80_000)],
            |_| 3,
            t6,
            tel_iv,
            flush_iv,
            &cost,
        );

        // t=7s: stream ends -> total egress MUST be 500_000 + 120_000 + 80_000 = 700_000, peak_viewers = 5
        let t7 = t0 + chrono::Duration::seconds(7);
        let o_end = tracker.reconcile(&[], &[], |_| 0, t7, tel_iv, flush_iv, &cost);
        match o_end.events.as_slice() {
            [
                SessionEvent::Ended {
                    ingest_bytes,
                    egress_bytes,
                    peak_viewers,
                    est_cost_cdn_usd,
                    est_cost_selfhost_usd,
                    ..
                },
            ] => {
                assert_eq!(*ingest_bytes, 1_801_000);
                assert_eq!(*egress_bytes, 700_000);
                assert_eq!(*peak_viewers, 5);
                assert!(*est_cost_cdn_usd > 0.0);
                assert!(*est_cost_selfhost_usd > 0.0);
            }
            other => panic!("expected Ended event, got {other:?}"),
        }
    }

    #[test]
    fn emits_metrics_minute_on_flush_interval() {
        let mut tracker = SessionTracker::default();
        let cost = CostEngine::embedded();
        let t0 = Utc::now();
        let tel_iv = Duration::from_secs(2);
        let flush_iv = Duration::from_secs(60);

        let _ = tracker.reconcile(
            &[ready_path("live/demo", "src-1", 1000)],
            &[hls_muxer("live/demo", 2000)],
            |_| 3,
            t0,
            tel_iv,
            flush_iv,
            &cost,
        );

        let t60 = t0 + chrono::Duration::seconds(60);
        let out = tracker.reconcile(
            &[ready_path("live/demo", "src-1", 101_000)],
            &[hls_muxer("live/demo", 302_000)],
            |_| 7,
            t60,
            tel_iv,
            flush_iv,
            &cost,
        );

        assert!(out.events.iter().any(|e| matches!(
            e,
            SessionEvent::MetricsMinute {
                slug,
                ingest_bytes: 101_000,
                egress_bytes: 302_000,
                viewers: 7,
                ..
            } if slug == "demo"
        )));
    }
}
