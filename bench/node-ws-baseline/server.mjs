import http from 'node:http';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { WebSocketServer, WebSocket } from 'ws';

const PORT = parseInt(process.env.PORT ?? '8081', 10);
const JWT_SECRET =
  process.env.JWT_ACCESS_SECRET ?? 'dev_jwt_access_secret_change_in_prod_32chars';
const MAX_CONNECTIONS = parseInt(process.env.EDGE_WS_MAX_CONNECTIONS ?? '10000', 10);
const MAX_MESSAGE_BYTES = parseInt(process.env.EDGE_WS_MAX_MESSAGE_BYTES ?? '2048', 10);
const CHAT_HISTORY_LIMIT = parseInt(process.env.EDGE_WS_CHAT_HISTORY_LIMIT ?? '50', 10);
const VIEWER_FLUSH_MS = parseInt(process.env.EDGE_WS_VIEWER_FLUSH_MS ?? '2000', 10);
const MAX_BUFFERED_BYTES = 64 * 1024;
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;

/**
 * Room structure mirroring `crates/edge/src/ws/hub.rs`:
 * - clients: Set<WebSocket>
 * - history: latest 50 ChatEntry objects
 * - lastBroadcastViewers: coalesced every 2s
 */
const rooms = new Map();
let activeConnections = 0;
let totalConnections = 0;
let messagesOut = 0;
let slowDrops = 0;

function getOrCreateRoom(slug) {
  let room = rooms.get(slug);
  if (!room) {
    room = {
      slug,
      clients: new Set(),
      history: [],
      lastBroadcastViewers: 0,
    };
    rooms.set(slug, room);
  }
  return room;
}

/**
 * Fair serialize-once fan-out (identical optimization to Rust Edge).
 */
function broadcastRoom(room, payloadObj) {
  if (room.clients.size === 0) return;
  const serialized = JSON.stringify(payloadObj);
  for (const client of room.clients) {
    if (client.readyState !== WebSocket.OPEN) continue;
    if (client.bufferedAmount > MAX_BUFFERED_BYTES) {
      slowDrops += 1;
      client.terminate();
      continue;
    }
    client.send(serialized);
    messagesOut += 1;
  }
}

function verifyJwt(token) {
  try {
    const claims = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
    if (!claims || typeof claims !== 'object' || !claims.sub) return null;
    return {
      userId: String(claims.sub),
      displayName: String(claims.displayName ?? claims.sub),
    };
  } catch {
    return null;
  }
}

const server = http.createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        service: 'node-ws-baseline',
        wsConnections: activeConnections,
      }),
    );
    return;
  }

  if (req.url === '/metrics') {
    const mem = process.memoryUsage();
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(
      [
        `edge_process_rss_bytes ${mem.rss}`,
        `node_heap_used_bytes ${mem.heapUsed}`,
        `edge_ws_connections_active ${activeConnections}`,
        `edge_ws_connections_total ${totalConnections}`,
        `edge_ws_messages_out_total ${messagesOut}`,
        `edge_ws_slow_consumer_disconnects_total ${slowDrops}`,
      ].join('\n') + '\n',
    );
    return;
  }

  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: MAX_MESSAGE_BYTES,
  perMessageDeflate: false,
});

server.on('upgrade', (req, socket, head) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname !== '/ws') {
    socket.destroy();
    return;
  }
  if (activeConnections >= MAX_CONNECTIONS) {
    socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }

  const queryToken = url.searchParams.get('token');
  wss.handleUpgrade(req, socket, head, (ws) => {
    wss.emit('connection', ws, queryToken);
  });
});

wss.on('connection', (ws, queryToken) => {
  activeConnections += 1;
  totalConnections += 1;

  let authUser = queryToken ? verifyJwt(queryToken) : null;
  let currentRoom = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      ws.send(JSON.stringify({ type: 'error', code: 'invalid_message', message: 'Malformed JSON' }));
      return;
    }

    if (msg.type === 'join') {
      const slug = String(msg.room ?? '').trim().toLowerCase();
      if (!SLUG_REGEX.test(slug)) {
        ws.send(JSON.stringify({ type: 'error', code: 'invalid_room', message: 'Invalid room' }));
        return;
      }
      if (currentRoom) {
        currentRoom.clients.delete(ws);
      }
      currentRoom = getOrCreateRoom(slug);
      currentRoom.clients.add(ws);
      ws.send(
        JSON.stringify({
          type: 'joined',
          room: slug,
          viewers: currentRoom.clients.size,
          live: false,
          history: currentRoom.history,
        }),
      );
      return;
    }

    if (msg.type === 'auth') {
      const verified = verifyJwt(String(msg.token ?? ''));
      if (!verified) {
        ws.send(JSON.stringify({ type: 'error', code: 'unauthorized', message: 'Invalid JWT' }));
        return;
      }
      authUser = verified;
      ws.send(
        JSON.stringify({
          type: 'auth_ok',
          userId: authUser.userId,
          displayName: authUser.displayName,
        }),
      );
      return;
    }

    if (msg.type === 'chat') {
      if (!authUser) {
        ws.send(
          JSON.stringify({
            type: 'error',
            code: 'unauthorized',
            message: 'Authentication required to chat',
          }),
        );
        return;
      }
      if (!currentRoom) {
        ws.send(
          JSON.stringify({ type: 'error', code: 'not_joined', message: 'Join a room first' }),
        );
        return;
      }
      const text = String(msg.text ?? '').trim();
      if (!text || text.length > 500) return;

      const entry = {
        id: crypto.randomUUID(),
        room: currentRoom.slug,
        userId: authUser.userId,
        displayName: authUser.displayName,
        text,
        tsMs: Date.now(),
        ...(msg.clientTsMs !== undefined ? { clientTsMs: msg.clientTsMs } : {}),
      };

      if (CHAT_HISTORY_LIMIT > 0) {
        if (currentRoom.history.length >= CHAT_HISTORY_LIMIT) {
          currentRoom.history.shift();
        }
        currentRoom.history.push(entry);
      }

      broadcastRoom(currentRoom, { type: 'chat', ...entry });
      return;
    }

    if (msg.type === 'ping') {
      ws.send(JSON.stringify({ type: 'pong' }));
    }
  });

  ws.on('close', () => {
    activeConnections -= 1;
    if (currentRoom) {
      currentRoom.clients.delete(ws);
      currentRoom = null;
    }
  });

  ws.on('error', () => {
    // close handler performs cleanup
  });
});

// Coalesced viewer-count flush every 2s (matches Rust Edge)
const coalescer = setInterval(() => {
  for (const room of rooms.values()) {
    const count = room.clients.size;
    if (count !== room.lastBroadcastViewers) {
      room.lastBroadcastViewers = count;
      broadcastRoom(room, { type: 'viewers', room: room.slug, count });
    }
  }
}, VIEWER_FLUSH_MS);

server.listen(PORT, '0.0.0.0', () => {
  console.log(`node-ws-baseline listening on 0.0.0.0:${PORT}`);
});

function shutdown() {
  clearInterval(coalescer);
  wss.close();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
