use std::{
    collections::VecDeque,
    net::IpAddr,
    num::NonZeroU32,
    sync::{
        Arc, RwLock,
        atomic::{AtomicUsize, Ordering},
    },
};

use axum::extract::ws::Utf8Bytes;
use dashmap::DashMap;
use governor::{
    DefaultDirectRateLimiter, Quota, RateLimiter,
    clock::{Clock, DefaultClock},
};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, broadcast, watch};
use tracing::{debug, info};

use crate::{
    config::EdgeConfig,
    ws::protocol::{ChatEntry, ServerMessage},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RejectReason {
    MaxConnections,
    MaxConnectionsPerIp,
}

impl RejectReason {
    pub fn as_label(self) -> &'static str {
        match self {
            Self::MaxConnections => "max_connections",
            Self::MaxConnectionsPerIp => "max_conns_per_ip",
        }
    }
}

pub struct Room {
    tx: broadcast::Sender<Utf8Bytes>,
    viewers: AtomicUsize,
    last_broadcast_viewers: AtomicUsize,
    history: RwLock<VecDeque<ChatEntry>>,
    history_limit: usize,
    live_status: RwLock<(bool, Option<String>)>,
}

impl Room {
    fn new(broadcast_capacity: usize, history_limit: usize) -> Self {
        let (tx, _rx) = broadcast::channel(broadcast_capacity.max(1));
        Self {
            tx,
            viewers: AtomicUsize::new(0),
            last_broadcast_viewers: AtomicUsize::new(0),
            history: RwLock::new(VecDeque::with_capacity(history_limit)),
            history_limit,
            live_status: RwLock::new((false, None)),
        }
    }

    pub fn viewer_count(&self) -> usize {
        self.viewers.load(Ordering::Relaxed)
    }

    /// Serializes once into a reference-counted `Utf8Bytes` and fans out zero-copy to all subscribers.
    pub fn broadcast_message(&self, msg: &ServerMessage) -> usize {
        let Ok(json) = serde_json::to_string(msg) else {
            return 0;
        };
        let frame = Utf8Bytes::from(json);
        let delivered = self.tx.send(frame).unwrap_or(0);
        if delivered > 0 {
            metrics::counter!("edge_ws_messages_out_total").increment(delivered as u64);
        }
        delivered
    }

    pub fn push_chat(&self, entry: ChatEntry) {
        if self.history_limit > 0
            && let Ok(mut hist) = self.history.write()
        {
            if hist.len() >= self.history_limit {
                hist.pop_front();
            }
            hist.push_back(entry.clone());
        }
        self.broadcast_message(&ServerMessage::Chat(entry));
    }

    pub fn snapshot_history(&self) -> Vec<ChatEntry> {
        self.history
            .read()
            .map(|h| h.iter().cloned().collect())
            .unwrap_or_default()
    }

    pub fn live_status(&self) -> (bool, Option<String>) {
        self.live_status
            .read()
            .map(|s| s.clone())
            .unwrap_or((false, None))
    }

    pub fn set_live_status(&self, slug: &str, live: bool, started_at: Option<String>) {
        if let Ok(mut guard) = self.live_status.write() {
            *guard = (live, started_at.clone());
        }
        self.broadcast_message(&ServerMessage::StreamStatus {
            room: slug.to_string(),
            live,
            started_at,
        });
    }

    fn flush_viewer_count_if_changed(&self, slug: &str) {
        let current = self.viewers.load(Ordering::Relaxed);
        let prev = self.last_broadcast_viewers.swap(current, Ordering::Relaxed);
        if current != prev {
            self.broadcast_message(&ServerMessage::Viewers {
                room: slug.to_string(),
                count: current,
            });
        }
    }
}

pub struct IpState {
    active_conns: AtomicUsize,
    chat_limiter: DefaultDirectRateLimiter,
}

impl IpState {
    fn new(rate_per_sec: u32, burst: u32) -> Self {
        let rps = NonZeroU32::new(rate_per_sec.max(1)).unwrap();
        let b = NonZeroU32::new(burst.max(1)).unwrap();
        Self {
            active_conns: AtomicUsize::new(0),
            chat_limiter: RateLimiter::direct(Quota::per_second(rps).allow_burst(b)),
        }
    }

    pub fn check_chat_rate(&self) -> Result<(), u64> {
        match self.chat_limiter.check() {
            Ok(()) => Ok(()),
            Err(not_until) => {
                let wait = not_until.wait_time_from(DefaultClock::default().now());
                Err(wait.as_millis().max(1) as u64)
            }
        }
    }
}

/// RAII guard holding global Semaphore permit + per-IP connection slot + active gauge.
pub struct ConnectionPermit {
    _semaphore_permit: OwnedSemaphorePermit,
    ip_state: Arc<IpState>,
    hub: Arc<WsHub>,
}

impl ConnectionPermit {
    pub fn ip_state(&self) -> &IpState {
        &self.ip_state
    }
}

impl Drop for ConnectionPermit {
    fn drop(&mut self) {
        self.ip_state.active_conns.fetch_sub(1, Ordering::Relaxed);
        let active = self.hub.active_connections.fetch_sub(1, Ordering::Relaxed) - 1;
        metrics::gauge!("edge_ws_connections_active").set(active as f64);
    }
}

/// RAII guard for a client's membership in a room. Dropping automatically decrements viewer count.
pub struct RoomMembership {
    pub slug: String,
    pub room: Arc<Room>,
    pub rx: broadcast::Receiver<Utf8Bytes>,
}

impl Drop for RoomMembership {
    fn drop(&mut self) {
        self.room.viewers.fetch_sub(1, Ordering::Relaxed);
    }
}

pub struct WsHub {
    pub config: EdgeConfig,
    rooms: DashMap<String, Arc<Room>>,
    ip_states: DashMap<IpAddr, Arc<IpState>>,
    conn_semaphore: Arc<Semaphore>,
    active_connections: AtomicUsize,
}

impl WsHub {
    pub fn new(config: EdgeConfig) -> Arc<Self> {
        let max_conns = config.ws_max_connections.max(1);
        Arc::new(Self {
            config,
            rooms: DashMap::new(),
            ip_states: DashMap::new(),
            conn_semaphore: Arc::new(Semaphore::new(max_conns)),
            active_connections: AtomicUsize::new(0),
        })
    }

    pub fn active_connections(&self) -> usize {
        self.active_connections.load(Ordering::Relaxed)
    }

    pub fn try_acquire_connection(
        self: &Arc<Self>,
        ip: IpAddr,
    ) -> Result<ConnectionPermit, RejectReason> {
        let Ok(sem_permit) = self.conn_semaphore.clone().try_acquire_owned() else {
            metrics::counter!("edge_ws_rejected_total", "reason" => RejectReason::MaxConnections.as_label())
                .increment(1);
            return Err(RejectReason::MaxConnections);
        };

        let ip_state = self
            .ip_states
            .entry(ip)
            .or_insert_with(|| {
                Arc::new(IpState::new(
                    self.config.ws_ip_chat_rate_per_sec,
                    self.config.ws_ip_chat_burst,
                ))
            })
            .clone();

        let per_ip_limit = self.config.ws_max_conns_per_ip;
        if per_ip_limit > 0 {
            let mut cur = ip_state.active_conns.load(Ordering::Acquire);
            loop {
                if cur >= per_ip_limit {
                    metrics::counter!(
                        "edge_ws_rejected_total",
                        "reason" => RejectReason::MaxConnectionsPerIp.as_label()
                    )
                    .increment(1);
                    return Err(RejectReason::MaxConnectionsPerIp);
                }
                match ip_state.active_conns.compare_exchange_weak(
                    cur,
                    cur + 1,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => break,
                    Err(next) => cur = next,
                }
            }
        } else {
            ip_state.active_conns.fetch_add(1, Ordering::Relaxed);
        }

        let active = self.active_connections.fetch_add(1, Ordering::Relaxed) + 1;
        metrics::counter!("edge_ws_connections_total").increment(1);
        metrics::gauge!("edge_ws_connections_active").set(active as f64);

        Ok(ConnectionPermit {
            _semaphore_permit: sem_permit,
            ip_state,
            hub: Arc::clone(self),
        })
    }

    pub fn get_or_create_room(&self, slug: &str) -> Arc<Room> {
        if let Some(room) = self.rooms.get(slug) {
            return Arc::clone(room.value());
        }
        self.rooms
            .entry(slug.to_string())
            .or_insert_with(|| {
                Arc::new(Room::new(
                    self.config.ws_room_broadcast_capacity,
                    self.config.ws_chat_history_limit,
                ))
            })
            .clone()
    }

    pub fn join_room(
        &self,
        slug: &str,
    ) -> (RoomMembership, usize, bool, Option<String>, Vec<ChatEntry>) {
        let room = self.get_or_create_room(slug);
        let rx = room.tx.subscribe();
        let viewers = room.viewers.fetch_add(1, Ordering::Relaxed) + 1;
        let (live, started_at) = room.live_status();
        let history = room.snapshot_history();

        let membership = RoomMembership {
            slug: slug.to_string(),
            room,
            rx,
        };
        (membership, viewers, live, started_at, history)
    }

    pub fn room_viewer_count(&self, slug: &str) -> usize {
        self.rooms.get(slug).map(|r| r.viewer_count()).unwrap_or(0)
    }

    pub fn set_stream_live(&self, slug: &str, live: bool, started_at: Option<String>) {
        let room = self.get_or_create_room(slug);
        room.set_live_status(slug, live, started_at);
    }

    pub fn broadcast_telemetry(&self, slug: &str, msg: ServerMessage) {
        if let Some(room) = self.rooms.get(slug) {
            room.broadcast_message(&msg);
        }
    }

    pub fn flush_all_viewer_counts(&self) {
        for entry in self.rooms.iter() {
            entry.value().flush_viewer_count_if_changed(entry.key());
        }
    }
}

pub fn is_valid_room_slug(slug: &str) -> bool {
    if slug.len() < 3 || slug.len() > 32 {
        return false;
    }
    if slug.starts_with('-') || slug.ends_with('-') {
        return false;
    }
    slug.bytes()
        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Coalesces viewer count updates across all rooms on a fixed tick (default 2s)
/// to avoid O(N^2) broadcast storms during rapid join/leave bursts.
pub async fn run_viewer_coalescer(hub: Arc<WsHub>, mut shutdown: watch::Receiver<bool>) {
    let interval = hub.config.ws_viewer_flush_interval;
    let mut ticker = tokio::time::interval(interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);

    info!(
        interval_ms = interval.as_millis(),
        "ws viewer coalescer started"
    );

    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    debug!("ws viewer coalescer stopping");
                    break;
                }
            }
            _ = ticker.tick() => {
                hub.flush_all_viewer_counts();
            }
        }
    }
}
