#!/usr/bin/env node
'use strict';

// Samsung TV remote: a small server that talks to the TV and serves
// a remote-control web page you can open on your Mac or phone.

const http = require('http');
const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const os = require('os');
const WebSocket = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const REMOTE_NAME = 'Mac Remote'; // shown on the TV's "Allow?" prompt
const CONFIG_FILE = path.join(__dirname, 'tv-config.json');
const PUBLIC_DIR = path.join(__dirname, 'public');
const POLL_MS = 4000;

// Used when the TV does not return its installed-app list.
const DEFAULT_APPS = [
  { id: '3201907018807', name: 'Netflix', type: 2 },
  { id: '111299001912', name: 'YouTube', type: 2 },
  { id: '3201910019365', name: 'Prime Video', type: 2 },
  { id: '3201901017640', name: 'Disney+', type: 2 },
  { id: '3201807016597', name: 'Apple TV', type: 2 },
  { id: '3201606009684', name: 'Spotify', type: 2 },
];

const LOG_FILE = path.join(__dirname, 'remote.log');
function log(...args) {
  const line = [new Date().toLocaleString(), ...args].join(' ');
  console.log(line);
  fs.appendFile(LOG_FILE, line + '\n', () => {});
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

// ---------------------------------------------------------------- config

const config = (() => {
  try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch { return {}; }
})();
if (process.env.TV_IP) config.ip = process.env.TV_IP;

function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n');
}

// ------------------------------------------- state pushed to the web page

const state = {
  power: 'unknown',      // on | standby | off | unknown
  link: 'disconnected',  // disconnected | connecting | pairing | connected | denied
  name: config.name || null,
  model: config.model || null,
  ip: config.ip || null,
  keyboard: false,       // true while the TV shows its on-screen keyboard
  waking: false,
};
const sseClients = new Set();

function setState(patch) {
  let changed = false;
  for (const [k, v] of Object.entries(patch)) {
    if (state[k] !== v) { state[k] = v; changed = true; }
  }
  if (!changed) return;
  const msg = `data: ${JSON.stringify(state)}\n\n`;
  for (const res of sseClients) res.write(msg);
}

// ------------------------------------------------- finding the TV

function getDeviceInfo(ip, timeout = 2500) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: ip, port: 8001, path: '/api/v2/', timeout }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (err) { reject(err); }
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

// SSDP search for Samsung TVs on the local network.
function discover(timeoutMs = 3000) {
  return new Promise(resolve => {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    const found = new Set();
    sock.on('message', (_msg, rinfo) => found.add(rinfo.address));
    sock.on('error', () => {});
    sock.bind(() => {
      // Many models only answer the generic DIAL search, so ask for both.
      for (const st of ['urn:samsung.com:device:RemoteControlReceiver:1', 'urn:dial-multiscreen-org:service:dial:1']) {
        const msg = Buffer.from(
          'M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\n' +
          `MX: 2\r\nST: ${st}\r\n\r\n`);
        sock.send(msg, 1900, '239.255.255.250');
      }
    });
    setTimeout(() => {
      sock.close();
      // Other devices (e.g. Chromecasts) answer DIAL too: keep the one that is a Samsung TV.
      const checks = [...found].map(async ip => {
        const info = await getDeviceInfo(ip);
        if (!info.device || info.device.OS !== 'Tizen') throw new Error('not a Samsung TV');
        return ip;
      });
      Promise.any(checks).then(resolve, () => resolve(null));
    }, timeoutMs);
  });
}

// ------------------------------------------------- TV connection

class TvConnection {
  constructor() {
    this.ws = null;
    this.ready = null;      // Promise<WebSocket> while connecting/connected
    this.retryAt = 0;       // no automatic reconnect before this time
    this.triedPairing = false;
    this.appsWaiter = null;
    this.heartbeat = null;
  }

  connect() {
    if (this.ready) return this.ready;
    if (!config.ip) return Promise.reject(new HttpError(503, 'No TV found on the network yet.'));

    const secure = config.tokenAuth !== false; // 2018+ TVs need wss + token
    const name = Buffer.from(REMOTE_NAME).toString('base64');
    let url = secure ? `wss://${config.ip}:8002` : `ws://${config.ip}:8001`;
    url += `/api/v2/channels/samsung.remote.control?name=${encodeURIComponent(name)}`;
    if (secure && config.token) url += `&token=${encodeURIComponent(config.token)}`;

    const pairing = secure && !config.token;
    if (pairing) {
      this.triedPairing = true;
      log('Pairing: choose "Allow" on the TV screen…');
    }
    setState({ link: pairing ? 'pairing' : 'connecting' });

    this.ready = new Promise((resolve, reject) => {
      // The TV uses a self-signed certificate, so it can't be verified.
      const ws = new WebSocket(url, { rejectUnauthorized: false, handshakeTimeout: 5000 });
      this.ws = ws;

      const timer = setTimeout(
        () => fail(new HttpError(504, 'The TV did not answer. If it shows a prompt, choose "Allow".')),
        35000);

      const fail = err => {
        clearTimeout(timer);
        if (this.retryAt !== Infinity) this.retryAt = Date.now() + 15000;
        this.reset(ws);
        reject(err);
      };

      ws.on('message', raw => {
        let msg;
        try { msg = JSON.parse(raw); } catch { return; }
        switch (msg.event) {
          case 'ms.channel.connect': {
            clearTimeout(timer);
            const token = msg.data && msg.data.token;
            if (token && token !== config.token) {
              config.token = token;
              saveConfig();
              log('Paired with the TV. Token saved to tv-config.json.');
            }
            this.retryAt = 0;
            this.startHeartbeat(ws);
            setState({ link: 'connected' });
            log('Connected to the TV.');
            resolve(ws);
            break;
          }
          case 'ms.channel.unauthorized':
            this.retryAt = Infinity; // don't keep re-prompting
            setState({ link: 'denied' });
            fail(new HttpError(403,
              'The TV refused access. On the TV, open Settings › General › External Device Manager › ' +
              'Device Connection Manager › Device List, allow "Mac Remote", then try again.'));
            break;
          case 'ms.channel.timeOut':
            fail(new HttpError(504, 'The "Allow" prompt on the TV timed out. Press any button to try again.'));
            break;
          case 'ms.remote.imeStart':
            setState({ keyboard: true });
            break;
          case 'ms.remote.imeEnd':
            setState({ keyboard: false });
            break;
          case 'ed.installedApp.get':
            if (this.appsWaiter) this.appsWaiter((msg.data && msg.data.data) || []);
            break;
          default:
            // Logged to learn what this TV sends (helps with features that don't work yet).
            log('TV event:', msg.event, JSON.stringify(msg.data === undefined ? '' : msg.data).slice(0, 200));
        }
      });
      ws.on('error', err => fail(new HttpError(502, `Can't connect to the TV (${err.message}).`)));
      ws.on('close', () => fail(new HttpError(502, 'The connection to the TV was closed.')));
    });
    return this.ready;
  }

  startHeartbeat(ws) {
    clearInterval(this.heartbeat);
    let alive = true;
    ws.on('pong', () => { alive = true; });
    this.heartbeat = setInterval(() => {
      if (!alive) { log('TV stopped answering; reconnecting.'); return this.reset(ws); }
      alive = false;
      ws.ping();
    }, 15000);
  }

  reset(ws) {
    if (ws !== this.ws) return;
    clearInterval(this.heartbeat);
    this.ws = null;
    this.ready = null;
    try { ws.terminate(); } catch { /* already gone */ }
    if (state.link !== 'denied') setState({ link: 'disconnected', keyboard: false });
  }

  close() { if (this.ws) this.reset(this.ws); }

  async send(payload) {
    if (state.power !== 'on') throw new HttpError(409, 'The TV is off. Tap the power button to switch it on.');
    const ws = await this.connect();
    ws.send(JSON.stringify(payload));
  }

  key(key) {
    return this.send({
      method: 'ms.remote.control',
      params: { Cmd: 'Click', DataOfCmd: key, Option: 'false', TypeOfRemote: 'SendRemoteKey' },
    });
  }

  // Types into the TV's on-screen keyboard (only works while it is open).
  text(str) {
    return this.send({
      method: 'ms.remote.control',
      params: { Cmd: Buffer.from(str).toString('base64'), DataOfCmd: 'base64', TypeOfRemote: 'SendInputString' },
    });
  }

  launch(appId, type) {
    return this.send({
      method: 'ms.channel.emit',
      params: {
        event: 'ed.apps.launch',
        to: 'host',
        data: { appId, action_type: type === 4 ? 'NATIVE_LAUNCH' : 'DEEP_LINK', metaTag: '' },
      },
    });
  }

  async installedApps() {
    const done = new Promise(resolve => {
      const timer = setTimeout(() => { this.appsWaiter = null; resolve(null); }, 3000);
      this.appsWaiter = list => { clearTimeout(timer); this.appsWaiter = null; resolve(list); };
    });
    await this.send({ method: 'ms.channel.emit', params: { event: 'ed.installedApp.get', to: 'host' } });
    return done;
  }
}

const tv = new TvConnection();

// ------------------------------------------------- power / wake-on-LAN

function broadcastAddressFor(ip) {
  const toInt = a => a.split('.').reduce((n, o) => ((n << 8) | Number(o)) >>> 0, 0);
  const toIp = n => [24, 16, 8, 0].map(s => (n >>> s) & 255).join('.');
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      const mask = toInt(a.netmask);
      if ((toInt(a.address) & mask) === (toInt(ip) & mask)) return toIp((toInt(a.address) | ~mask) >>> 0);
    }
  }
  return null;
}

function wakeOnLan(mac) {
  const hex = String(mac || '').replace(/[^0-9a-f]/gi, '');
  if (hex.length !== 12) {
    return Promise.reject(new HttpError(409,
      "The TV's network address isn't known yet. Turn it on once with the normal remote while this app is running."));
  }
  const packet = Buffer.alloc(6 + 16 * 6, 0xff);
  for (let i = 0; i < 16; i++) Buffer.from(hex, 'hex').copy(packet, 6 + i * 6);

  const targets = ['255.255.255.255', broadcastAddressFor(config.ip || '')].filter(Boolean);
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    sock.on('error', err => { sock.close(); reject(err); });
    sock.bind(() => {
      sock.setBroadcast(true);
      const sends = [];
      for (let round = 0; round < 3; round++) {
        for (const host of targets) {
          sends.push(new Promise(r => sock.send(packet, 9, host, () => r())));
        }
      }
      Promise.all(sends).then(() => { sock.close(); resolve(); });
    });
  });
}

async function togglePower() {
  if (state.power === 'on') {
    await tv.key('KEY_POWER');
    return 'off';
  }
  await wakeOnLan(config.mac);
  setState({ waking: true });
  setTimeout(() => setState({ waking: false }), 20000);
  return 'waking';
}

// ------------------------------------------------- status polling

let polling = false;
async function refreshStatus() {
  if (polling) return;
  polling = true;
  try {
    if (!config.ip) {
      const ip = await discover();
      if (!ip) { setState({ power: 'off' }); return; }
      log(`Found a Samsung TV at ${ip}.`);
      config.ip = ip;
      saveConfig();
    }
    let device;
    try {
      device = (await getDeviceInfo(config.ip)).device || {};
    } catch {
      setState({ power: 'off', ip: config.ip });
      tv.close();
      return;
    }

    const learned = {
      name: (device.name || 'Samsung TV').replace(/^\[TV\]\s*/, ''),
      model: device.modelName || null,
      mac: device.wifiMac || config.mac,
      tokenAuth: device.TokenAuthSupport === 'true',
    };
    if (Object.entries(learned).some(([k, v]) => config[k] !== v)) {
      Object.assign(config, learned);
      saveConfig();
    }

    const power = String(device.PowerState || 'on').toLowerCase();
    setState({ power, name: config.name, model: config.model, ip: config.ip });
    if (power === 'on') setState({ waking: false });

    if (power !== 'on') {
      tv.close();
    } else if (!tv.ready && Date.now() >= tv.retryAt && (config.token || !tv.triedPairing)) {
      tv.connect().catch(err => log(err.message));
    }
  } finally {
    polling = false;
  }
}

// ------------------------------------------------- apps

// Starts an app through the TV's web API on port 8001, which reports whether it worked.
function restLaunch(appId) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: config.ip, port: 8001, method: 'POST', timeout: 4000,
      path: `/api/v2/applications/${encodeURIComponent(appId)}`,
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: body.slice(0, 200) }));
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

async function launchApp(appId, type, name) {
  if (state.power !== 'on') throw new HttpError(409, 'The TV is off. Tap the power button to switch it on.');
  try {
    const { status, body } = await restLaunch(appId);
    log(`Start ${name} (${appId}) via web API: HTTP ${status} ${body}`);
    if (status >= 200 && status < 300) return;
  } catch (err) {
    log(`Start ${name} (${appId}) via web API failed: ${err.message}`);
  }
  // Fallback: ask through the remote-control connection (gives no feedback).
  log(`Start ${name} (${appId}) via remote channel.`);
  await tv.launch(appId, type);
}

let appsCache = null;
async function getApps() {
  if (appsCache) return appsCache;
  // Only ask an already-connected TV, so opening the page never starts a pairing prompt.
  if (state.power === 'on' && state.link === 'connected') {
    const list = await tv.installedApps().catch(() => null);
    if (list && list.length) {
      appsCache = {
        source: 'tv',
        apps: list.map(a => ({ id: a.appId, name: a.name, type: a.app_type })),
      };
      return appsCache;
    }
    log('The TV did not send its list of installed apps; showing the default apps.');
  }
  return { source: 'default', apps: DEFAULT_APPS };
}

// ------------------------------------------------- web server

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json',
};

function sendJson(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 10000) { reject(new HttpError(413, 'Request too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new HttpError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, pathname) {
  if (pathname === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(state)}\n\n`);
    sseClients.add(res);
    const keepAlive = setInterval(() => res.write(': ping\n\n'), 25000);
    req.on('close', () => { clearInterval(keepAlive); sseClients.delete(res); });
    return;
  }
  if (pathname === '/api/apps' && req.method === 'GET') return sendJson(res, 200, await getApps());

  if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
  // Requiring JSON stops other websites from sending commands in the background.
  if (!/^application\/json\b/.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Expected JSON');
  const body = await readJson(req);

  switch (pathname) {
    case '/api/key':
      if (!/^KEY_[A-Z0-9_]{1,30}$/.test(body.key || '')) throw new HttpError(400, 'Unknown key');
      await tv.key(body.key);
      return sendJson(res, 200, { ok: true });
    case '/api/text':
      if (typeof body.text !== 'string' || body.text.length > 500) throw new HttpError(400, 'Invalid text');
      await tv.text(body.text);
      return sendJson(res, 200, { ok: true });
    case '/api/launch':
      if (!/^[\w.-]{1,64}$/.test(body.id || '')) throw new HttpError(400, 'Invalid app id');
      await launchApp(body.id, Number(body.type), String(body.name || body.id).slice(0, 60));
      return sendJson(res, 200, { ok: true });
    case '/api/power':
      return sendJson(res, 200, { ok: true, result: await togglePower() });
    case '/api/pair':
      tv.retryAt = 0;
      if (state.link === 'denied') setState({ link: 'disconnected' });
      await tv.connect();
      return sendJson(res, 200, { ok: true });
    default:
      throw new HttpError(404, 'Not found');
  }
}

function serveStatic(res, pathname) {
  const file = path.normalize(path.join(PUBLIC_DIR, pathname === '/' ? 'index.html' : pathname));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  try {
    if (pathname.startsWith('/api/')) await handleApi(req, res, pathname);
    else serveStatic(res, decodeURIComponent(pathname));
  } catch (err) {
    if (!res.headersSent) sendJson(res, err.status || 500, { error: err.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  const lan = Object.values(os.networkInterfaces()).flat()
    .filter(a => a && a.family === 'IPv4' && !a.internal).map(a => a.address);
  console.log('\nSamsung TV remote is running');
  console.log(`  On this computer: http://localhost:${PORT}`);
  for (const ip of lan) console.log(`  On your phone:    http://${ip}:${PORT}   (same Wi-Fi)`);
  console.log('Press Ctrl+C to stop.\n');
  refreshStatus();
  setInterval(refreshStatus, POLL_MS);
});
