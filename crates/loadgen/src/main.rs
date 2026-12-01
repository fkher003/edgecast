use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use clap::Parser;
use futures_util::{SinkExt, StreamExt};
use hdrhistogram::Histogram;
use jsonwebtoken::{Algorithm, EncodingKey, Header, encode};
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::watch;
use tokio_tungstenite::{connect_async, tungstenite::Message};

#[derive(Debug, Parser)]
#[command(
    name = "loadgen",
    about = "EdgeCast WebSocket benchmark load generator"
)]
struct Args {
    #[arg(long, default_value = "ws://127.0.0.1:8080/ws")]
    url: String,

    #[arg(long)]
    metrics_url: Option<String>,

    #[arg(long, default_value = "rust")]
    target: String,

    #[arg(long, default_value = "custom")]
    scenario: String,

    #[arg(long, default_value_t = 1000)]
    connections: usize,

    #[arg(long, default_value_t = 1)]
    rooms: usize,

    #[arg(long, default_value_t = 4000)]
    ramp_ms: u64,

    #[arg(long, default_value_t = 2)]
    settle_sec: u64,

    #[arg(long, default_value_t = 15)]
    duration_sec: u64,

    #[arg(long, default_value_t = 0)]
    chat_senders: usize,

    #[arg(long, default_value_t = 500)]
    chat_interval_ms: u64,

    #[arg(long, default_value = "dev_jwt_access_secret_change_in_prod_32chars")]
    jwt_secret: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct JwtClaims {
    sub: String,
    email: String,
    display_name: String,
    channel_id: String,
    slug: String,
    exp: usize,
}

#[derive(Debug, Deserialize)]
struct IncomingFrame {
    #[serde(rename = "type")]
    msg_type: String,
    text: Option<String>,
    #[serde(rename = "clientTsMs")]
    client_ts_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
struct LatencyStats {
    p50: f64,
    p95: f64,
    p99: f64,
    max: f64,
    samples: u64,
}

#[derive(Debug, Serialize)]
struct RssStats {
    baseline_mb: f64,
    steady_avg_mb: f64,
    peak_mb: f64,
    kb_per_conn: f64,
    delta_kb_per_conn: f64,
}

#[derive(Debug, Serialize)]
struct BenchReport {
    target: String,
    scenario: String,
    connections_target: usize,
    connected_peak: usize,
    failed_connects: usize,
    disconnects: usize,
    rooms: usize,
    chat_senders: usize,
    duration_sec: u64,
    messages_sent: u64,
    messages_received: u64,
    deliveries_per_sec: f64,
    rate_limited: u64,
    latency_ms: LatencyStats,
    rss: Option<RssStats>,
}

struct SharedStats {
    active: AtomicUsize,
    peak_connected: AtomicUsize,
    failed_connects: AtomicUsize,
    disconnects: AtomicUsize,
    messages_sent: AtomicU64,
    messages_received: AtomicU64,
    rate_limited: AtomicU64,
    measuring: AtomicBool,
    hist: Mutex<Histogram<u64>>,
}

impl SharedStats {
    fn new() -> Arc<Self> {
        // Record microsecond latencies up to 60s with 3 significant digits
        let hist = Histogram::<u64>::new_with_bounds(1, 60_000_000, 3).expect("valid histogram");
        Arc::new(Self {
            active: AtomicUsize::new(0),
            peak_connected: AtomicUsize::new(0),
            failed_connects: AtomicUsize::new(0),
            disconnects: AtomicUsize::new(0),
            messages_sent: AtomicU64::new(0),
            messages_received: AtomicU64::new(0),
            rate_limited: AtomicU64::new(0),
            measuring: AtomicBool::new(false),
            hist: Mutex::new(hist),
        })
    }

    fn flush_latencies(&self, batch: &mut Vec<u64>) {
        if batch.is_empty() {
            return;
        }
        if let Ok(mut h) = self.hist.lock() {
            for &us in batch.iter() {
                let _ = h.record(us.clamp(1, 60_000_000));
            }
        }
        batch.clear();
    }
}

fn now_micros() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

fn sign_jwt(id: usize, room: &str, secret: &str) -> String {
    let claims = JwtClaims {
        sub: format!("bench-{id}"),
        email: format!("bench-{id}@edgecast.local"),
        display_name: format!("Bench{id}"),
        channel_id: format!("ch-{room}"),
        slug: room.to_string(),
        exp: (chrono::Utc::now().timestamp() + 3600) as usize,
    };
    encode(
        &Header::new(Algorithm::HS256),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .expect("jwt encode")
}

fn extract_latency_us(frame: &IncomingFrame) -> Option<u64> {
    if let Some(ref txt) = frame.text
        && let Some(rest) = txt.strip_prefix("b:")
        && let Some((us_str, _)) = rest.split_once(':')
        && let Ok(sent_us) = us_str.parse::<u64>()
    {
        return Some(now_micros().saturating_sub(sent_us).max(1));
    }
    if let Some(sent_ms) = frame.client_ts_ms {
        let diff_ms = (now_millis() - sent_ms).max(0) as u64;
        return Some((diff_ms * 1000).max(1));
    }
    None
}

async fn scrape_rss_bytes(http: &reqwest::Client, url: &str) -> Option<f64> {
    let text = http.get(url).send().await.ok()?.text().await.ok()?;
    for line in text.lines() {
        if line.starts_with("edge_process_rss_bytes ") {
            let val = line.split_whitespace().nth(1)?;
            return val.parse::<f64>().ok();
        }
    }
    None
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    let args = Args::parse();
    let stats = SharedStats::new();
    let http = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()?;

    let baseline_rss_bytes = match &args.metrics_url {
        Some(url) => scrape_rss_bytes(&http, url).await,
        None => None,
    };

    let (stop_tx, stop_rx) = watch::channel(false);
    let (send_start_tx, send_start_rx) = watch::channel(false);

    let rooms = args.rooms.max(1);
    let delay_us = if args.connections > 1 && args.ramp_ms > 0 {
        (args.ramp_ms * 1000) / args.connections as u64
    } else {
        0
    };

    let mut handles = Vec::with_capacity(args.connections);

    for i in 0..args.connections {
        if delay_us > 0 && i > 0 {
            tokio::time::sleep(Duration::from_micros(delay_us)).await;
        }

        let room = format!("room-{}", i % rooms);
        let is_sender = i < args.chat_senders;
        let url = if is_sender {
            let token = sign_jwt(i, &room, &args.jwt_secret);
            format!("{}?token={}", args.url, token)
        } else {
            args.url.clone()
        };

        let st = Arc::clone(&stats);
        let mut stop = stop_rx.clone();
        let mut start_send = send_start_rx.clone();
        let chat_interval = Duration::from_millis(args.chat_interval_ms.max(20));

        handles.push(tokio::spawn(async move {
            let Ok((ws_stream, _)) = connect_async(&url).await else {
                st.failed_connects.fetch_add(1, Ordering::Relaxed);
                return;
            };

            let active_now = st.active.fetch_add(1, Ordering::Relaxed) + 1;
            st.peak_connected.fetch_max(active_now, Ordering::Relaxed);

            let (mut sink, mut stream) = ws_stream.split();
            let join_msg = json!({ "type": "join", "room": room }).to_string();
            if sink.send(Message::Text(join_msg.into())).await.is_err() {
                st.active.fetch_sub(1, Ordering::Relaxed);
                st.disconnects.fetch_add(1, Ordering::Relaxed);
                return;
            }

            let mut local_latencies: Vec<u64> = Vec::with_capacity(64);
            let mut seq: u64 = 0;

            // Stagger sender ticks slightly so all senders don't fire on the same millisecond
            let initial_stagger = Duration::from_millis((i as u64 * 17) % chat_interval.as_millis().max(1) as u64);
            let mut chat_ticker = tokio::time::interval_at(
                tokio::time::Instant::now() + initial_stagger,
                chat_interval,
            );
            chat_ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

            loop {
                tokio::select! {
                    biased;

                    _ = stop.changed() => {
                        if *stop.borrow() {
                            let _ = sink.send(Message::Close(None)).await;
                            break;
                        }
                    }

                    _ = chat_ticker.tick(), if is_sender && *start_send.borrow() => {
                        seq += 1;
                        let msg = json!({
                            "type": "chat",
                            "text": format!("b:{}:{seq}", now_micros()),
                            "clientTsMs": now_millis(),
                        }).to_string();
                        if sink.send(Message::Text(msg.into())).await.is_err() {
                            st.disconnects.fetch_add(1, Ordering::Relaxed);
                            break;
                        }
                        st.messages_sent.fetch_add(1, Ordering::Relaxed);
                    }

                    _ = start_send.changed(), if is_sender && !*start_send.borrow() => {}

                    incoming = stream.next() => {
                        match incoming {
                            Some(Ok(Message::Text(txt))) => {
                                if let Ok(frame) = serde_json::from_str::<IncomingFrame>(txt.as_str()) {
                                    match frame.msg_type.as_str() {
                                        "chat" if st.measuring.load(Ordering::Relaxed) => {
                                            st.messages_received.fetch_add(1, Ordering::Relaxed);
                                            if let Some(lat_us) = extract_latency_us(&frame) {
                                                local_latencies.push(lat_us);
                                                if local_latencies.len() >= 64 {
                                                    st.flush_latencies(&mut local_latencies);
                                                }
                                            }
                                        }
                                        "rate_limited" => {
                                            st.rate_limited.fetch_add(1, Ordering::Relaxed);
                                        }
                                        _ => {}
                                    }
                                }
                            }
                            Some(Ok(Message::Ping(p))) => {
                                let _ = sink.send(Message::Pong(p)).await;
                            }
                            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => {
                                if !*stop.borrow() {
                                    st.disconnects.fetch_add(1, Ordering::Relaxed);
                                }
                                break;
                            }
                            _ => {}
                        }
                    }
                }
            }

            st.flush_latencies(&mut local_latencies);
            st.active.fetch_sub(1, Ordering::Relaxed);
        }));
    }

    // Settle so all joins complete before measurement starts
    tokio::time::sleep(Duration::from_secs(args.settle_sec)).await;

    stats.measuring.store(true, Ordering::Release);
    let _ = send_start_tx.send(true);

    let mut rss_samples: Vec<f64> = Vec::new();
    let measure_end = tokio::time::Instant::now() + Duration::from_secs(args.duration_sec);
    while tokio::time::Instant::now() < measure_end {
        if let Some(ref url) = args.metrics_url
            && let Some(bytes) = scrape_rss_bytes(&http, url).await
        {
            rss_samples.push(bytes);
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }

    // Stop sending, allow 250ms drain, then cleanly close all connections
    let _ = send_start_tx.send(false);
    tokio::time::sleep(Duration::from_millis(250)).await;
    stats.measuring.store(false, Ordering::Release);
    let _ = stop_tx.send(true);

    for h in handles {
        let _ = h.await;
    }

    let peak_connected = stats.peak_connected.load(Ordering::Relaxed);
    let messages_received = stats.messages_received.load(Ordering::Relaxed);
    let hist = stats.hist.lock().unwrap();

    let latency_ms = if hist.is_empty() {
        LatencyStats {
            p50: 0.0,
            p95: 0.0,
            p99: 0.0,
            max: 0.0,
            samples: 0,
        }
    } else {
        LatencyStats {
            p50: round2(hist.value_at_quantile(0.50) as f64 / 1000.0),
            p95: round2(hist.value_at_quantile(0.95) as f64 / 1000.0),
            p99: round2(hist.value_at_quantile(0.99) as f64 / 1000.0),
            max: round2(hist.max() as f64 / 1000.0),
            samples: hist.len(),
        }
    };

    let rss = if !rss_samples.is_empty() {
        let baseline = baseline_rss_bytes.unwrap_or(rss_samples[0]);
        let avg = rss_samples.iter().sum::<f64>() / rss_samples.len() as f64;
        let peak = rss_samples.iter().cloned().fold(0.0_f64, f64::max);
        let denom = peak_connected.max(1) as f64;
        Some(RssStats {
            baseline_mb: round2(baseline / (1024.0 * 1024.0)),
            steady_avg_mb: round2(avg / (1024.0 * 1024.0)),
            peak_mb: round2(peak / (1024.0 * 1024.0)),
            kb_per_conn: round2((avg / 1024.0) / denom),
            delta_kb_per_conn: round2(((avg - baseline).max(0.0) / 1024.0) / denom),
        })
    } else {
        None
    };

    let report = BenchReport {
        target: args.target,
        scenario: args.scenario,
        connections_target: args.connections,
        connected_peak: peak_connected,
        failed_connects: stats.failed_connects.load(Ordering::Relaxed),
        disconnects: stats.disconnects.load(Ordering::Relaxed),
        rooms,
        chat_senders: args.chat_senders,
        duration_sec: args.duration_sec,
        messages_sent: stats.messages_sent.load(Ordering::Relaxed),
        messages_received,
        deliveries_per_sec: round2(messages_received as f64 / args.duration_sec.max(1) as f64),
        rate_limited: stats.rate_limited.load(Ordering::Relaxed),
        latency_ms,
        rss,
    };

    println!("{}", serde_json::to_string_pretty(&report)?);
    Ok(())
}

fn round2(v: f64) -> f64 {
    (v * 100.0).round() / 100.0
}
