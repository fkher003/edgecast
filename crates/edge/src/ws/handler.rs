use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    num::NonZeroU32,
    sync::Arc,
    time::{Duration, Instant},
};

use axum::{
    extract::{
        ConnectInfo, FromRequestParts, Query, State,
        ws::{Message, Utf8Bytes, WebSocket, WebSocketUpgrade},
    },
    http::{StatusCode, request::Parts},
    response::{IntoResponse, Response},
};
use chrono::Utc;
use futures_util::{SinkExt, StreamExt, stream::SplitSink};
use governor::{
    Quota, RateLimiter,
    clock::{Clock, DefaultClock},
};
use serde::Deserialize;
use tokio::{
    sync::{broadcast::error::RecvError, watch},
    time::timeout,
};
use tracing::debug;
use uuid::Uuid;

use crate::{
    AppState,
    ws::{
        hub::{ConnectionPermit, RoomMembership, WsHub, is_valid_room_slug},
        protocol::{AuthUser, ChatEntry, ClientMessage, ServerMessage, verify_access_jwt},
    },
};

const MAX_CHAT_TEXT_CHARS: usize = 500;

#[derive(Debug, Deserialize, Default)]
pub struct WsQuery {
    pub token: Option<String>,
}

/// Extracts peer IP from `ConnectInfo<SocketAddr>` if configured, falling back to `127.0.0.1`.
pub struct PeerIp(pub IpAddr);

impl<S: Send + Sync> FromRequestParts<S> for PeerIp {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(parts: &mut Parts, _state: &S) -> Result<Self, Self::Rejection> {
        let ip = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|ci| ci.0.ip())
            .unwrap_or(IpAddr::V4(Ipv4Addr::LOCALHOST));
        Ok(PeerIp(ip))
    }
}

pub async fn ws_upgrade_handler(
    ws: WebSocketUpgrade,
    PeerIp(peer_ip): PeerIp,
    Query(query): Query<WsQuery>,
    State(state): State<AppState>,
) -> Response {
    let permit = match state.ws_hub.try_acquire_connection(peer_ip) {
        Ok(p) => p,
        Err(reason) => {
            debug!(%peer_ip, reason = reason.as_label(), "ws connection rejected");
            return (StatusCode::SERVICE_UNAVAILABLE, "Connection limit reached").into_response();
        }
    };

    let initial_auth = query
        .token
        .as_deref()
        .and_then(|t| verify_access_jwt(t, &state.config.jwt_access_secret).ok());

    let hub = Arc::clone(&state.ws_hub);
    let shutdown = state.shutdown_rx.clone();

    ws.read_buffer_size(hub.config.ws_read_buffer_bytes)
        .write_buffer_size(0)
        .max_message_size(hub.config.ws_max_message_bytes)
        .max_frame_size(hub.config.ws_max_message_bytes)
        .on_upgrade(move |socket| handle_socket(socket, hub, permit, initial_auth, shutdown))
}

async fn recv_room_frame(membership: &mut Option<RoomMembership>) -> Result<Utf8Bytes, RecvError> {
    match membership {
        Some(m) => m.rx.recv().await,
        None => std::future::pending().await,
    }
}

async fn send_json_with_timeout(
    sink: &mut SplitSink<WebSocket, Message>,
    msg: &ServerMessage,
    send_timeout: Duration,
) -> Result<(), ()> {
    let Ok(json) = serde_json::to_string(msg) else {
        return Ok(());
    };
    send_frame_with_timeout(sink, Message::Text(Utf8Bytes::from(json)), send_timeout).await
}

async fn send_frame_with_timeout(
    sink: &mut SplitSink<WebSocket, Message>,
    frame: Message,
    send_timeout: Duration,
) -> Result<(), ()> {
    match timeout(send_timeout, sink.send(frame)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) => Err(()),
        Err(_) => {
            metrics::counter!("edge_ws_slow_consumer_disconnects_total", "reason" => "send_timeout")
                .increment(1);
            Err(())
        }
    }
}

async fn handle_socket(
    socket: WebSocket,
    hub: Arc<WsHub>,
    permit: ConnectionPermit,
    mut auth_user: Option<AuthUser>,
    mut shutdown: watch::Receiver<bool>,
) {
    let (mut sink, mut stream) = socket.split();

    let send_timeout = hub.config.ws_send_timeout;
    let max_msg_bytes = hub.config.ws_max_message_bytes;
    let max_lag_strikes = hub.config.ws_max_lag_strikes.max(1);
    let heartbeat_timeout = hub.config.ws_heartbeat_timeout;

    let conn_limiter = RateLimiter::direct(
        Quota::per_second(NonZeroU32::new(hub.config.ws_chat_rate_per_sec.max(1)).unwrap())
            .allow_burst(NonZeroU32::new(hub.config.ws_chat_burst.max(1)).unwrap()),
    );

    let mut heartbeat = tokio::time::interval(hub.config.ws_heartbeat_interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    heartbeat.tick().await; // consume immediate first tick

    let mut last_pong = Instant::now();
    let mut membership: Option<RoomMembership> = None;
    let mut lag_strikes: u32 = 0;

    loop {
        tokio::select! {
            biased;

            _ = shutdown.changed() => {
                if *shutdown.borrow() {
                    let _ = timeout(Duration::from_millis(250), sink.send(Message::Close(None))).await;
                    break;
                }
            }

            room_res = recv_room_frame(&mut membership) => {
                match room_res {
                    Ok(frame) => {
                        if send_frame_with_timeout(&mut sink, Message::Text(frame), send_timeout).await.is_err() {
                            break;
                        }
                    }
                    Err(RecvError::Lagged(skipped)) => {
                        metrics::counter!("edge_ws_lagged_messages_total").increment(skipped);
                        lag_strikes = lag_strikes.saturating_add(1);
                        if lag_strikes >= max_lag_strikes {
                            metrics::counter!(
                                "edge_ws_slow_consumer_disconnects_total",
                                "reason" => "lag_strikes"
                            )
                            .increment(1);
                            debug!(skipped, lag_strikes, "dropping slow ws consumer after lag strikes");
                            let _ = timeout(Duration::from_millis(100), sink.send(Message::Close(None))).await;
                            break;
                        }
                    }
                    Err(RecvError::Closed) => break,
                }
            }

            incoming = stream.next() => {
                match incoming {
                    Some(Ok(Message::Text(text))) => {
                        if text.len() > max_msg_bytes {
                            let _ = send_json_with_timeout(
                                &mut sink,
                                &ServerMessage::Error {
                                    code: "message_too_large".to_string(),
                                    message: format!("Message exceeds {max_msg_bytes} bytes"),
                                },
                                send_timeout,
                            ).await;
                            break;
                        }

                        let parsed = match serde_json::from_str::<ClientMessage>(text.as_str()) {
                            Ok(m) => m,
                            Err(_) => {
                                if send_json_with_timeout(
                                    &mut sink,
                                    &ServerMessage::Error {
                                        code: "invalid_message".to_string(),
                                        message: "Malformed JSON message".to_string(),
                                    },
                                    send_timeout,
                                ).await.is_err() {
                                    break;
                                }
                                continue;
                            }
                        };

                        match parsed {
                            ClientMessage::Join { room, .. } => {
                                metrics::counter!("edge_ws_messages_in_total", "type" => "join").increment(1);
                                let slug = room.trim().to_lowercase();
                                if !is_valid_room_slug(&slug) {
                                    if send_json_with_timeout(
                                        &mut sink,
                                        &ServerMessage::Error {
                                            code: "invalid_room".to_string(),
                                            message: "Invalid room slug".to_string(),
                                        },
                                        send_timeout,
                                    ).await.is_err() {
                                        break;
                                    }
                                    continue;
                                }

                                // Drop previous room membership first so viewer count decrements cleanly
                                drop(membership.take());
                                lag_strikes = 0;

                                let (m, viewers, live, started_at, history) = hub.join_room(&slug);
                                membership = Some(m);

                                if send_json_with_timeout(
                                    &mut sink,
                                    &ServerMessage::Joined {
                                        room: slug,
                                        viewers,
                                        live,
                                        started_at,
                                        history,
                                    },
                                    send_timeout,
                                ).await.is_err() {
                                    break;
                                }
                            }

                            ClientMessage::Auth { token } => {
                                metrics::counter!("edge_ws_messages_in_total", "type" => "auth").increment(1);
                                match verify_access_jwt(&token, &hub.config.jwt_access_secret) {
                                    Ok(user) => {
                                        let resp = ServerMessage::AuthOk {
                                            user_id: user.user_id.clone(),
                                            display_name: user.display_name.clone(),
                                        };
                                        auth_user = Some(user);
                                        if send_json_with_timeout(&mut sink, &resp, send_timeout).await.is_err() {
                                            break;
                                        }
                                    }
                                    Err(_) => {
                                        if send_json_with_timeout(
                                            &mut sink,
                                            &ServerMessage::Error {
                                                code: "unauthorized".to_string(),
                                                message: "Invalid or expired JWT".to_string(),
                                            },
                                            send_timeout,
                                        ).await.is_err() {
                                            break;
                                        }
                                    }
                                }
                            }

                            ClientMessage::Chat { text, client_ts_ms } => {
                                metrics::counter!("edge_ws_messages_in_total", "type" => "chat").increment(1);
                                let Some(user) = auth_user.as_ref() else {
                                    if send_json_with_timeout(
                                        &mut sink,
                                        &ServerMessage::Error {
                                            code: "unauthorized".to_string(),
                                            message: "Authentication required to chat".to_string(),
                                        },
                                        send_timeout,
                                    ).await.is_err() {
                                        break;
                                    }
                                    continue;
                                };

                                let Some(current_room) = membership.as_ref() else {
                                    if send_json_with_timeout(
                                        &mut sink,
                                        &ServerMessage::Error {
                                            code: "not_joined".to_string(),
                                            message: "Join a room before sending chat".to_string(),
                                        },
                                        send_timeout,
                                    ).await.is_err() {
                                        break;
                                    }
                                    continue;
                                };

                                let trimmed = text.trim();
                                if trimmed.is_empty() {
                                    if send_json_with_timeout(
                                        &mut sink,
                                        &ServerMessage::Error {
                                            code: "empty_message".to_string(),
                                            message: "Chat message cannot be empty".to_string(),
                                        },
                                        send_timeout,
                                    ).await.is_err() {
                                        break;
                                    }
                                    continue;
                                }
                                if trimmed.chars().count() > MAX_CHAT_TEXT_CHARS {
                                    if send_json_with_timeout(
                                        &mut sink,
                                        &ServerMessage::Error {
                                            code: "message_too_long".to_string(),
                                            message: format!("Chat exceeds {MAX_CHAT_TEXT_CHARS} characters"),
                                        },
                                        send_timeout,
                                    ).await.is_err() {
                                        break;
                                    }
                                    continue;
                                }

                                // 1. Per-connection rate limit (GCRA)
                                if let Err(not_until) = conn_limiter.check() {
                                    let retry_after_ms = not_until
                                        .wait_time_from(DefaultClock::default().now())
                                        .as_millis()
                                        .max(1) as u64;
                                    metrics::counter!("edge_ws_rate_limited_total", "scope" => "connection")
                                        .increment(1);
                                    if send_json_with_timeout(
                                        &mut sink,
                                        &ServerMessage::RateLimited { retry_after_ms },
                                        send_timeout,
                                    ).await.is_err() {
                                        break;
                                    }
                                    continue;
                                }

                                // 2. Per-IP rate limit (GCRA)
                                if let Err(retry_after_ms) = permit.ip_state().check_chat_rate() {
                                    metrics::counter!("edge_ws_rate_limited_total", "scope" => "ip")
                                        .increment(1);
                                    if send_json_with_timeout(
                                        &mut sink,
                                        &ServerMessage::RateLimited { retry_after_ms },
                                        send_timeout,
                                    ).await.is_err() {
                                        break;
                                    }
                                    continue;
                                }

                                let entry = ChatEntry {
                                    id: Uuid::new_v4().to_string(),
                                    room: current_room.slug.clone(),
                                    user_id: user.user_id.clone(),
                                    display_name: user.display_name.clone(),
                                    text: trimmed.to_string(),
                                    ts_ms: Utc::now().timestamp_millis(),
                                    client_ts_ms,
                                };
                                current_room.room.push_chat(entry);
                            }

                            ClientMessage::Ping => {
                                last_pong = Instant::now();
                                if send_json_with_timeout(&mut sink, &ServerMessage::Pong, send_timeout).await.is_err() {
                                    break;
                                }
                            }
                        }
                    }

                    Some(Ok(Message::Pong(_))) => {
                        last_pong = Instant::now();
                    }

                    Some(Ok(Message::Ping(payload))) => {
                        last_pong = Instant::now();
                        if send_frame_with_timeout(&mut sink, Message::Pong(payload), send_timeout).await.is_err() {
                            break;
                        }
                    }

                    Some(Ok(Message::Binary(_))) => {
                        let _ = send_json_with_timeout(
                            &mut sink,
                            &ServerMessage::Error {
                                code: "unsupported_binary".to_string(),
                                message: "Only JSON text frames are supported".to_string(),
                            },
                            send_timeout,
                        ).await;
                    }

                    Some(Ok(Message::Close(_))) | None => break,

                    Some(Err(err)) => {
                        debug!(error = %err, "ws receive error (likely oversized frame or reset)");
                        break;
                    }
                }
            }

            _ = heartbeat.tick() => {
                if last_pong.elapsed() > heartbeat_timeout {
                    metrics::counter!("edge_ws_heartbeat_timeouts_total").increment(1);
                    debug!("closing dead ws connection after heartbeat timeout");
                    let _ = timeout(Duration::from_millis(100), sink.send(Message::Close(None))).await;
                    break;
                }
                if send_frame_with_timeout(&mut sink, Message::Ping(Default::default()), send_timeout).await.is_err() {
                    break;
                }
            }
        }
    }

    drop(membership);
    drop(permit);
}
