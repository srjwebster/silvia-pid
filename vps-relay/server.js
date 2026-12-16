const express = require('express');
const cors = require('cors');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');
const { io: ioClient } = require('socket.io-client');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PI_URL = (process.env.PI_URL || '').replace(/\/+$/, '');
const INDEX_HTML_PATH = path.resolve(
  process.env.INDEX_HTML_PATH || path.join(__dirname, '..', 'index.html')
);
const HISTORY_LIMIT = parseInt(process.env.HISTORY_LIMIT || '600', 10);
const ALLOW_REMOTE_WRITES = process.env.ALLOW_REMOTE_WRITES === 'true';
const PI_API_KEY = process.env.PI_API_KEY || '';
const PI_TLS_INSECURE = process.env.PI_TLS_INSECURE === 'true';

if (!PI_URL) {
  console.error('Missing required PI_URL environment variable (e.g. http://192.168.1.50:80)');
  process.exit(1);
}

const app = express();
app.use(cors());
app.use(express.json());

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

// In-memory state cached from the Raspberry Pi
let tempHistory = [];
let machineState = {
  machine_state: 'offline',
  machine_state_updated: null,
  description: 'Waiting for Raspberry Pi connection...'
};
let modeState = {
  mode: 'off',
  steam_timer_active: false
};
let piConnected = false;
let lastSeenAt = null;

function markSeen() {
  lastSeenAt = new Date().toISOString();
}

function trimHistory() {
  if (tempHistory.length > HISTORY_LIMIT) {
    tempHistory = tempHistory.slice(-HISTORY_LIMIT);
  }
}

async function syncInitialRestState() {
  try {
    const [modeRes, stateRes] = await Promise.all([
      fetch(`${PI_URL}/api/mode`),
      fetch(`${PI_URL}/api/machine-state`)
    ]);

    if (modeRes.ok) {
      const data = await modeRes.json();
      modeState = {
        mode: data.mode || 'off',
        steam_timer_active: Boolean(data.steam_timer_active),
        ...data
      };
      io.emit('mode_change', { mode: modeState.mode });
    }

    if (stateRes.ok) {
      machineState = await stateRes.json();
      io.emit('machine_state', machineState);
    }

    markSeen();
  } catch (err) {
    console.warn('Failed to sync initial REST state from Pi:', err.message);
  }
}

// Single outbound Socket.IO connection to the Raspberry Pi (over Tailscale)
const piSocket = ioClient(PI_URL, {
  reconnection: true,
  reconnectionDelay: 2000,
  reconnectionDelayMax: 15000,
  timeout: 10000,
  ...(PI_TLS_INSECURE ? { rejectUnauthorized: false } : {})
});

piSocket.on('connect', () => {
  console.log(`Connected to Raspberry Pi at ${PI_URL}`);
  piConnected = true;
  markSeen();
  syncInitialRestState();
});

piSocket.on('temp_history', (data) => {
  if (!Array.isArray(data)) return;
  tempHistory = data.slice(-HISTORY_LIMIT);
  markSeen();
  io.emit('temp_history', tempHistory);
});

piSocket.on('temp_update', (newReadings) => {
  if (!Array.isArray(newReadings) || newReadings.length === 0) return;
  tempHistory.push(...newReadings);
  trimHistory();
  markSeen();
  io.emit('temp_update', newReadings);
});

piSocket.on('mode_change', (data) => {
  if (!data || typeof data !== 'object') return;
  modeState = { ...modeState, ...data };
  markSeen();
  io.emit('mode_change', data);
});

piSocket.on('machine_state', (data) => {
  if (!data || typeof data !== 'object') return;
  machineState = data;
  markSeen();
  io.emit('machine_state', machineState);
});

function handlePiOffline(reason) {
  if (piConnected) {
    console.warn(`Disconnected from Raspberry Pi: ${reason}`);
  }
  piConnected = false;
  machineState = {
    machine_state: 'offline',
    machine_state_updated: lastSeenAt,
    description: 'Raspberry Pi offline (showing cached data)'
  };
  io.emit('machine_state', machineState);
}

piSocket.on('disconnect', (reason) => handlePiOffline(reason));
piSocket.on('connect_error', (err) => handlePiOffline(err.message));

// Browser clients connect to the VPS and receive cached state immediately
io.on('connection', (socket) => {
  if (tempHistory.length > 0) {
    socket.emit('temp_history', tempHistory);
  }
  socket.emit('machine_state', machineState);
  socket.emit('mode_change', { mode: modeState.mode });
});

// Serve the existing frontend directly from the VPS
app.get('/', (req, res) => {
  res.sendFile(INDEX_HTML_PATH);
});

// Cached read endpoints (zero load on the Pi)
app.get('/api/temp/get/:limit', (req, res) => {
  const requested = parseInt(req.params.limit, 10);
  const limit = Number.isFinite(requested) && requested > 0
    ? Math.min(requested, HISTORY_LIMIT)
    : HISTORY_LIMIT;
  res.json(tempHistory.slice(-limit));
});

app.get('/api/mode', (req, res) => {
  res.json({
    ...modeState,
    pi_connected: piConnected,
    last_seen_at: lastSeenAt
  });
});

app.get('/api/machine-state', (req, res) => {
  res.json(machineState);
});

app.get('/health', (req, res) => {
  res.status(200).json({
    status: 'healthy',
    relay: true,
    pi_connected: piConnected,
    last_seen_at: lastSeenAt,
    cached_readings: tempHistory.length,
    connected_clients: io.sockets.sockets.size
  });
});

// Optional write forwarding (disabled by default for public safety)
async function forwardWriteToPi(req, res) {
  if (!ALLOW_REMOTE_WRITES) {
    return res.status(403).json({
      error: 'Remote writes disabled',
      message: 'This public relay is read-only. Control the machine locally or enable ALLOW_REMOTE_WRITES.'
    });
  }

  if (!piConnected) {
    return res.status(503).json({
      error: 'Raspberry Pi offline',
      message: 'Cannot send command while the Raspberry Pi is disconnected.'
    });
  }

  try {
    const headers = {};
    const apiKey = req.headers['x-api-key'] || PI_API_KEY;
    if (apiKey) {
      headers['x-api-key'] = apiKey;
    }

    const fetchOptions = {
      method: req.method,
      headers
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      headers['content-type'] = 'application/json';
      fetchOptions.body = JSON.stringify(req.body || {});
    }

    const upstream = await fetch(`${PI_URL}${req.originalUrl}`, fetchOptions);
    const text = await upstream.text();
    res.status(upstream.status);
    try {
      res.json(JSON.parse(text));
    } catch {
      res.send(text);
    }
  } catch (err) {
    res.status(502).json({
      error: 'Upstream Pi request failed',
      message: err.message
    });
  }
}

app.get('/api/temp/set/:temp', forwardWriteToPi);
app.get('/api/mode/espresso', forwardWriteToPi);
app.get('/api/mode/steam/:duration?', forwardWriteToPi);
app.get('/api/mode/off', forwardWriteToPi);
app.get('/api/pid/set/:p-:i-:d', forwardWriteToPi);
app.get('/api/pid/update', forwardWriteToPi);
app.post('/api/pid/update', forwardWriteToPi);

server.listen(PORT, () => {
  console.log(`Silvia PID VPS relay listening on port ${PORT}`);
  console.log(`Upstream Pi URL: ${PI_URL}`);
  console.log(`Remote writes: ${ALLOW_REMOTE_WRITES ? 'ENABLED' : 'DISABLED (read-only)'}`);
});
