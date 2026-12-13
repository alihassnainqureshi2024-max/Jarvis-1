/*  ===================================================================
    J.A.R.V.I.S. — a voice AI assistant that runs in your browser

    Ears  : Web Speech API (free, built into Chrome / Edge)
    Brain : Groq API (free key) — switches model automatically when one
            hits its free limit
    Voice : browser speech (free) or ElevenLabs (optional key)
    Hands : opens websites, searches, YouTube, timers, long-term memory
    =================================================================== */
'use strict';

/* ---------------------------- Config ---------------------------- */
const CONFIG = {
  groqUrl: 'https://api.groq.com/openai/v1/chat/completions',
  // Tried in this order. Each model has its own free daily limit,
  // so when one runs out Jarvis moves on to the next.
  models: [
    'llama-3.3-70b-versatile',
    'openai/gpt-oss-120b',
    'openai/gpt-oss-20b',
    'qwen/qwen3.8-27b',
    'llama-3.1-8b-instant',
  ],
  elevenModel: 'eleven_flash_v2_5',        // cheapest ElevenLabs model (more speech per free credit)
  defaultElevenVoice: 'JBFqnCBsd6RMkjVDRZzb', // "George" — warm British voice
  historyLimit: 12,                         // messages of context sent to the AI
  maxToolRounds: 4,                         // how many times the agent may use tools before answering
  memoryLimit: 50,
};

const DEFAULT_SETTINGS = {
  userName: '',
  address: 'sir',
  lang: 'en-US',
  groqKey: '',
  accessCode: '',      // only needed when the server (app.py) has ACCESS_CODE set
  city: '',            // home city, used for weather when no place is named
  elevenKey: '',
  elevenVoiceId: CONFIG.defaultElevenVoice,
  browserVoice: '',
  rate: 1,
  pitch: 0.9,
  wakeWord: false,
  muted: false,
};

// Best-sounding free voices, in order of preference
const PREFERRED_VOICES = [
  'Microsoft Ryan Online', 'Microsoft Thomas Online', 'Google UK English Male',
  'Microsoft George', 'Microsoft Ryan', 'Daniel', 'Arthur', 'Oliver',
];

// Quick-open shortcuts for "open ..." commands
const SITES = {
  youtube: 'https://www.youtube.com',
  google: 'https://www.google.com',
  gmail: 'https://mail.google.com',
  'google classroom': 'https://classroom.google.com',
  classroom: 'https://classroom.google.com',
  'google drive': 'https://drive.google.com',
  drive: 'https://drive.google.com',
  'google docs': 'https://docs.google.com',
  'google maps': 'https://maps.google.com',
  maps: 'https://maps.google.com',
  'google translate': 'https://translate.google.com',
  translate: 'https://translate.google.com',
  github: 'https://github.com',
  whatsapp: 'https://web.whatsapp.com',
  instagram: 'https://www.instagram.com',
  facebook: 'https://www.facebook.com',
  twitter: 'https://x.com',
  x: 'https://x.com',
  linkedin: 'https://www.linkedin.com',
  reddit: 'https://www.reddit.com',
  wikipedia: 'https://www.wikipedia.org',
  spotify: 'https://open.spotify.com',
  netflix: 'https://www.netflix.com',
  chatgpt: 'https://chatgpt.com',
  claude: 'https://claude.ai',
  'stack overflow': 'https://stackoverflow.com',
  stackoverflow: 'https://stackoverflow.com',
  'khan academy': 'https://www.khanacademy.org',
  'save my exams': 'https://www.savemyexams.com',
  weather: 'https://www.google.com/search?q=weather',
  calculator: 'https://www.google.com/search?q=calculator',
};

/* ---------------------------- Storage ---------------------------- */
// localStorage can throw (private mode, blocked storage), so every access is guarded.
const store = {
  get(key, fallback) {
    try {
      const raw = localStorage.getItem('jarvis.' + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(key, value) {
    try { localStorage.setItem('jarvis.' + key, JSON.stringify(value)); } catch { /* ignore */ }
  },
};

let settings = { ...DEFAULT_SETTINGS, ...store.get('settings', {}) };
let memory = store.get('memory', []);       // [{ text, date }]
let history = store.get('history', []);     // [{ role, content }]
let cooldowns = store.get('cooldowns', {}); // { model: timestamp when it can be used again }
let usage = store.get('usage', null);
if (!usage || usage.day !== todayKey()) usage = { day: todayKey(), calls: 0, byModel: {} };

/* ---------------------------- Runtime state ---------------------------- */
const $ = (id) => document.getElementById(id);
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
const WAKE_RE = /\b(?:hey\s+|ok\s+|okay\s+)?(?:jarvis|jarvas|jervis)\b[\s,.!?]*/i;
const ACTION_RE = /\[\[\s*(OPEN|SEARCH|YOUTUBE|TIMER|REMEMBER)\s*:\s*([\s\S]*?)\]\]/gi;
const STATE_LABELS = { idle: 'Standby', listening: 'Listening', thinking: 'Processing', speaking: 'Speaking' };

let state = 'idle';
let booted = false;
let busy = false;
let activeModel = null;
let elevenDisabled = false;
let rec = null;          // current SpeechRecognition object
let recMode = null;      // 'command' (push-to-talk) or 'wake' (hands-free)
let armedUntil = 0;      // after hearing just "Jarvis", the next sentence is a command
let wakeErrors = 0;
let speakToken = 0;      // increases every time speech starts/stops, so old speech can't resume
let stopAudio = null;
let voices = [];
let audioCtx = null;
const timers = [];

/* ---------------------------- Server mode ----------------------------
   When Jarvis is opened through app.py (python app.py, or on Vercel), the
   server keeps the API keys in its .env file. The website then talks to
   /api/chat and /api/tts instead of calling Groq / ElevenLabs directly.
   A key typed into Settings still wins, so the browser-only version works too. */
let server = null;                         // what /api/status reported, or null
let serverCheck = Promise.resolve(null);   // finished once we know if a server exists
const usingServerBrain = () => !settings.groqKey && !!server?.groq;
const brainReady = () => !!settings.groqKey || !!server?.groq;
const cloudVoiceOn = () => (!!settings.elevenKey || !!server?.eleven) && !elevenDisabled;
const needsAccessCode = () => !!server?.needsCode && !settings.accessCode;

// On your laptop (Start Jarvis.bat), the page can open before the server is ready,
// so keep checking until it answers instead of giving up after one try.
const isLocalPage = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
let serverRetry = 0;
let waitingNoted = false;

// 'down' = nothing answered (the server isn't running yet), so it's worth trying again.
// 'none' = a web server answered but it isn't Jarvis's, so there is no backend at all.
let lastProbe = 'none';
async function probeServer() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch('/api/status', { cache: 'no-store', signal: ctrl.signal });
    clearTimeout(timer);
    const data = res.ok ? await res.json().catch(() => null) : null;
    lastProbe = data && data.server ? 'ok' : 'none';
    return lastProbe === 'ok' ? data : null;
  } catch {
    lastProbe = 'down';
    return null;
  }
}

function serverFound(data) {
  const wasMissing = !server;
  server = data;
  applyServerUi();
  updateStatus();
  updateHud();
  renderBootReady();
  renderBootInfo();
  if (wasMissing && waitingNoted) {
    log('system', desktopOn() ? 'Connected to the Jarvis server. Your keys, voice and Desktop mode are ready.' : 'Connected to the Jarvis server.');
  }
}

function keepLookingForServer() {
  clearTimeout(serverRetry);
  if (server || !isLocalPage || lastProbe !== 'down') return;
  if (!waitingNoted && booted) {
    waitingNoted = true;
    log('system', 'Waiting for the Jarvis server… Make sure the Start Jarvis window is open. I\'ll connect by myself as soon as it\'s ready.');
  }
  serverRetry = setTimeout(async () => {
    const data = await probeServer();
    if (data) serverFound(data);
    else if (lastProbe === 'down') keepLookingForServer();
  }, 2000);
}

async function detectServer() {
  if (location.protocol === 'file:') return null;
  // On the laptop, give a slow-starting server up to ~10 seconds before starting up without it
  const tries = isLocalPage ? 6 : 1;
  for (let i = 0; i < tries && !server; i++) {
    const data = await probeServer();
    if (data) { serverFound(data); break; }
    if (lastProbe !== 'down') break; // something answered, and it isn't Jarvis: no backend here
    if (i < tries - 1) await new Promise((r) => setTimeout(r, 1500));
  }
  if (!server) {
    applyServerUi();
    updateStatus();
    updateHud();
    renderBootReady();
    renderBootInfo();
    keepLookingForServer();
  }
  return server;
}

window.addEventListener('online', () => { if (!server) keepLookingForServer(); });
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && !server && isLocalPage) keepLookingForServer();
});

// Show or hide the server-related parts of the Settings panel
function applyServerUi() {
  const note = $('serverNote');
  const row = $('accessCodeRow');
  if (note) {
    note.hidden = !server;
    if (server) {
      note.textContent = server.groq
        ? 'This Jarvis runs on a server that already has a Groq key, so you can leave the key box empty.'
        : 'This server has no Groq key set, so paste your own key below.';
    }
  }
  if (row) row.hidden = !server?.needsCode;
  const dn = $('desktopNote');
  if (dn) {
    dn.innerHTML = desktopOn()
      ? `<b>Desktop mode: ON.</b> Jarvis can control this PC (${server.desktop.apps.length} apps allowed — edit desktop_apps.json to change).`
      : 'Desktop mode: off here. On your laptop, double-click <b>Start Jarvis.bat</b> to let Jarvis open apps, change the volume and more.';
  }
}

// Live session statistics shown around the HUD (all real, measured in this browser)
const stats = {
  started: Date.now(),
  spoken: 0,            // words Jarvis has said
  local: 0,             // commands handled instantly without the AI
  latencies: [],        // last AI response times (ms)
  fps: 0, frames: 0, fpsAt: 0,
  battery: null,        // { level, charging }
  activity: new Array(160).fill(0.04),
  tools: 0,             // tools the agent has used this session
  lastTool: 0,
  toolNow: '',          // name of the tool running right now, if any
};

/* ---------------------------- Small helpers ---------------------------- */
function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const addr = () => (settings.address || '').trim() || 'sir';
const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const timeStr = (d = new Date()) => d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const shortModel = (m) => m.split('/').pop().replace('-versatile', '').replace('-instant', '');
function saveSettings() { store.set('settings', settings); }
function fmtDuration(secs) {
  const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/* ---------------------------- UI: state + log ---------------------------- */
function setState(s) {
  state = s;
  document.body.classList.remove('state-idle', 'state-listening', 'state-thinking', 'state-speaking');
  document.body.classList.add('state-' + s);
  $('stateLabel').textContent = STATE_LABELS[s];
  updateModules();
  if (typeof updateStateText === 'function') updateStateText();
}

function log(who, text, opts = {}) {
  const el = document.createElement('div');
  el.className = `msg msg-${who}` + (opts.earlier ? ' msg-earlier' : '');

  const head = document.createElement('div');
  head.className = 'msg-head';
  const name = who === 'user' ? (settings.userName || 'You') : who === 'jarvis' ? 'Jarvis' : 'System';
  head.textContent = [name, opts.earlier ? null : timeStr(), opts.meta].filter(Boolean).join(' · ');

  const body = document.createElement('div');
  body.className = 'msg-body';
  body.textContent = text;

  el.append(head, body);
  if (opts.extra) el.append(opts.extra);
  $('log').append(el);
  $('log').scrollTop = $('log').scrollHeight;
  return el;
}

function renderHistory() {
  if (!history.length) return;
  const div = document.createElement('div');
  div.className = 'log-divider';
  div.textContent = 'Earlier conversation';
  $('log').append(div);
  for (const m of history) {
    const text = m.role === 'assistant' ? (extractActions(m.content).spoken || '(action)') : m.content;
    log(m.role === 'user' ? 'user' : 'jarvis', text, { earlier: true });
  }
}

function setStat(id, text, cls = '') {
  const el = $(id);
  el.textContent = text;
  el.className = cls;
}

function updateStatus() {
  const now = Date.now();
  const available = CONFIG.models.filter((m) => !(cooldowns[m] > now)).length;
  if (!brainReady()) setStat('stBrain', 'No API key', 'warn');
  else if (!available) setStat('stBrain', 'Limit reached', 'bad');
  else setStat('stBrain', `${activeModel ? shortModel(activeModel) : 'Ready'} · ${available}/${CONFIG.models.length}`, 'ok');

  const voiceName = settings.muted ? 'Muted' : (cloudVoiceOn() ? 'ElevenLabs' : 'Browser');
  setStat('stVoice', voiceName, settings.muted ? 'warn' : 'ok');
  setStat('stEars', !SR ? 'Not supported' : settings.wakeWord ? 'Wake word' : 'Push to talk', SR ? 'ok' : 'bad');
  setStat('stNet', navigator.onLine ? 'Online' : 'Offline', navigator.onLine ? 'ok' : 'bad');
  setStat('stMemory', `${memory.length} ${memory.length === 1 ? 'fact' : 'facts'}`);
  setStat('stCalls', String(usage.day === todayKey() ? usage.calls : 0));
  const toolCount = activeTools().length;
  setStat('stTools', `${toolCount}${desktopOn() ? ' + PC' : ''} · ${stats.tools ? `${stats.tools} used` : 'ready'}`, 'ok');

  $('wakeBtn').classList.toggle('on', !!settings.wakeWord);
  $('muteBtn').classList.toggle('on', !settings.muted);
  $('muteLabel').textContent = settings.muted ? 'Muted' : 'Voice';

  // Big readout tiles along the top
  const calls = usage.day === todayKey() ? usage.calls : 0;
  setTile('tileCalls', calls, calls / (CONFIG.models.length * 100));
  setTile('tileLinks', `${available}/${CONFIG.models.length}`, available / CONFIG.models.length);
  setTile('tileMemory', memory.length, memory.length / CONFIG.memoryLimit);
  renderModelList(now);
}

function setTile(id, value, fraction) {
  const el = $(id);
  if (!el) return;
  el.textContent = String(value);
  const bar = $(id + 'Bar');
  if (bar) bar.style.width = `${Math.max(2, Math.min(100, fraction * 100))}%`;
}

// "Neural links" panel: one row per Groq model, showing if it is ready or cooling down
function renderModelList(now = Date.now()) {
  const ul = $('modelList');
  if (!ul) return;
  ul.innerHTML = '';
  for (const m of CONFIG.models) {
    const cooling = cooldowns[m] > now;
    const li = document.createElement('li');
    if (cooling) li.className = 'cool';
    else if (m === activeModel) li.className = 'active';
    const name = document.createElement('span');
    name.textContent = shortModel(m);
    const stat = document.createElement('b');
    stat.textContent = cooling ? `wait ${Math.ceil((cooldowns[m] - now) / 60000)}m` : m === activeModel ? 'active' : 'ready';
    const bar = document.createElement('i');
    bar.className = 'bar';
    li.append(name, stat, bar);
    ul.append(li);
  }
}

function tick() {
  const d = new Date();
  $('clockTime').textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  $('clockDate').textContent = d.toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' });
  if (!booted && $('bootClock')) $('bootClock').textContent = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const code = $('coreCode');
  if (code) {
    const pad = (n) => String(n).padStart(2, '0');
    code.textContent = `${code.dataset.prefix || 'CORE · '}${pad(d.getHours())}.${pad(d.getMinutes())}.${pad(d.getSeconds())}`;
  }
  renderTimers();
  updateModules();
  pingBootModules();
  const up = fmtUptime(Date.now() - stats.started);
  if ($('bootUptime')) $('bootUptime').textContent = up;
  if ($('topUptime')) $('topUptime').textContent = up;
}

/* ---------------------------- Sound effects ---------------------------- */
function unlockAudio() {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch { /* no audio */ }
}
function beep(freq = 880, dur = 0.08, type = 'sine', vol = 0.05) {
  try {
    unlockAudio();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    const t = audioCtx.currentTime;
    osc.type = type;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(vol, t);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(gain).connect(audioCtx.destination);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  } catch { /* ignore */ }
}
const sfx = {
  listen() { beep(660, 0.07); setTimeout(() => beep(990, 0.08), 80); },
  alarm() { for (let i = 0; i < 6; i++) setTimeout(() => beep(i % 2 ? 880 : 1320, 0.15, 'square', 0.04), i * 220); },
};

/* ---------------------------- Orb animation ---------------------------- */
// The CSS variable --level (0 to 1) makes the orb swell. With ElevenLabs it follows
// the real loudness of the voice; with the browser voice it is simulated.
const orbFx = { level: 0, bump: 0, analyser: null, data: null, history: new Array(160).fill(0) };

function attachAnalyser(audio) {
  try {
    if (!audioCtx || audioCtx.state !== 'running') return false;
    const source = audioCtx.createMediaElementSource(audio);
    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    analyser.connect(audioCtx.destination);
    orbFx.analyser = analyser;
    orbFx.data = new Uint8Array(analyser.fftSize);
    return true;
  } catch { return false; }
}

function orbLoop(t) {
  let target = 0;
  if (state === 'speaking') {
    if (orbFx.analyser) {
      orbFx.analyser.getByteTimeDomainData(orbFx.data);
      let sum = 0;
      for (const v of orbFx.data) { const x = (v - 128) / 128; sum += x * x; }
      target = Math.sqrt(sum / orbFx.data.length) * 4.5;
    } else {
      target = 0.3 + 0.35 * Math.abs(Math.sin(t / 95) * Math.sin(t / 310)) + orbFx.bump;
    }
  } else if (state === 'listening') {
    target = 0.12 + orbFx.bump;
  } else if (state === 'thinking') {
    target = 0.12 + 0.08 * Math.sin(t / 180);
  }
  orbFx.bump *= 0.9;
  orbFx.level += (Math.min(1, target) - orbFx.level) * 0.22;
  $('reactor').style.setProperty('--level', orbFx.level.toFixed(3));

  // Waveform history (a little noise keeps it looking "live")
  if (t - (orbFx.lastSample || 0) > 40) {
    orbFx.lastSample = t;
    orbFx.history.push(Math.min(1, orbFx.level + 0.03 + Math.random() * 0.07));
    orbFx.history.shift();
    const base = { idle: 0.06, listening: 0.42, thinking: 0.85, speaking: 0.6 }[state] || 0.06;
    stats.activity.push(Math.min(1, base + Math.random() * 0.06));
    stats.activity.shift();
  }
  // frames per second (real)
  stats.frames++;
  if (t - stats.fpsAt >= 1000) { stats.fps = Math.round((stats.frames * 1000) / (t - stats.fpsAt)); stats.frames = 0; stats.fpsAt = t; }
  if (booted) { drawScope(t, 'scope'); drawWave(); drawActivity(); drawLatency(); drawSpectrum(t); }
  else { drawScope(t, 'bootScope'); drawViz(t); } // live scope + charts on the start-up screen
  requestAnimationFrame(orbLoop);
}

/* ---------------------------- HUD scope + globe (canvas) ---------------------------- */
const scene = { pts: null, rot: 0, sweep: 0, color: [63, 212, 223] };
const STATE_RGB = {
  idle: [63, 212, 223],      // teal
  listening: [138, 246, 255], // bright cyan
  thinking: [255, 138, 42],  // orange
  speaking: [215, 252, 255], // white-cyan
};
const ORANGE = [255, 138, 42];
const rgba = (c, a) => `rgba(${c[0] | 0},${c[1] | 0},${c[2] | 0},${a})`;

// Size a canvas to its on-screen size (sharp on high-DPI screens)
function fitCanvas(c) {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) {
    c.width = Math.round(w * dpr);
    c.height = Math.round(h * dpr);
  }
  const ctx = c.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

// Points evenly spread over a sphere; some are marked as "land" to look like a planet
function makeGlobePoints(n = 1200) {
  const pts = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const y = 1 - (i / (n - 1)) * 2;
    const r = Math.sqrt(1 - y * y);
    const th = golden * i;
    const x = Math.cos(th) * r, z = Math.sin(th) * r;
    const lat = Math.asin(y), lon = Math.atan2(z, x);
    const land = Math.sin(lat * 3.1 + 1.3) * Math.cos(lon * 2) + 0.6 * Math.sin(lon * 4.3 + lat * 2.2) + 0.35 * Math.cos(lat * 7 - lon * 3);
    pts.push({ x, y, z, land: land > 0.45 });
  }
  return pts;
}

// Live labels for the orbiting "satellites"
function satelliteTags() {
  return [
    `BRAIN ${activeModel ? shortModel(activeModel).toUpperCase() : brainReady() ? 'READY' : 'NO KEY'}`,
    `VOICE ${settings.muted ? 'MUTED' : cloudVoiceOn() ? 'ELEVENLABS' : 'BROWSER'}`,
    `MEM ${memory.length} · TMR ${timers.length}`,
  ];
}

const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function drawScope(t, canvasId = 'scope') {
  const c = $(canvasId);
  if (!c || !c.clientWidth) return;
  if (REDUCED_MOTION) { t = 0; scene.sweep = 0; scene.rot = 0.6; }
  const { ctx, w, h } = fitCanvas(c);
  const target = STATE_RGB[state] || STATE_RGB.idle;
  const col = scene.color;
  for (let i = 0; i < 3; i++) col[i] += (target[i] - col[i]) * 0.08;
  const cx = w / 2, cy = h / 2, S = Math.min(w, h) / 2;
  const lvl = orbFx.level;
  const TAU = Math.PI * 2;
  ctx.clearRect(0, 0, w, h);

  // Outer rings
  ctx.lineWidth = 1;
  ctx.strokeStyle = rgba(col, 0.2);
  ctx.beginPath(); ctx.arc(cx, cy, S * 0.985, 0, TAU); ctx.stroke();
  ctx.lineWidth = S * 0.045;
  ctx.strokeStyle = rgba(ORANGE, 0.07);
  ctx.beginPath(); ctx.arc(cx, cy, S * 0.94, 0, TAU); ctx.stroke();
  ctx.lineWidth = 1;
  ctx.strokeStyle = rgba(col, 0.35);
  ctx.beginPath(); ctx.arc(cx, cy, S * 0.9, 0, TAU); ctx.stroke();

  // Tick ring (orange every 30°)
  for (let a = 0; a < 360; a += 3) {
    const rad = (a * Math.PI) / 180;
    const major = a % 30 === 0;
    const r1 = S * 0.9, r2 = S * (major ? 0.835 : 0.875);
    ctx.strokeStyle = major ? rgba(ORANGE, 0.75) : rgba(col, 0.3);
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(rad) * r1, cy + Math.sin(rad) * r1);
    ctx.lineTo(cx + Math.cos(rad) * r2, cy + Math.sin(rad) * r2);
    ctx.stroke();
  }

  // Radar sweep
  scene.sweep += state === 'thinking' ? 0.05 : state === 'listening' ? 0.025 : 0.008;
  if (ctx.createConicGradient) {
    const g = ctx.createConicGradient(scene.sweep, cx, cy);
    g.addColorStop(0, rgba(col, 0.16));
    g.addColorStop(0.1, rgba(col, 0));
    g.addColorStop(1, rgba(col, 0));
    ctx.fillStyle = g;
    ctx.beginPath(); ctx.arc(cx, cy, S * 0.83, 0, TAU); ctx.fill();
  }

  // Crosshair + inner grid ring
  ctx.strokeStyle = rgba(col, 0.1);
  ctx.beginPath();
  ctx.moveTo(cx - S * 0.83, cy); ctx.lineTo(cx + S * 0.83, cy);
  ctx.moveTo(cx, cy - S * 0.83); ctx.lineTo(cx, cy + S * 0.83);
  ctx.stroke();
  ctx.setLineDash([2, 6]);
  ctx.strokeStyle = rgba(col, 0.25);
  ctx.beginPath(); ctx.arc(cx, cy, S * 0.6, 0, TAU); ctx.stroke();
  ctx.setLineDash([]);

  // Rotating arc segments
  const speed = state === 'thinking' ? 3 : 1;
  ctx.lineWidth = 3;
  ctx.strokeStyle = rgba(col, 0.65);
  const a0 = (t / 2400) * speed;
  for (let k = 0; k < 3; k++) {
    ctx.beginPath(); ctx.arc(cx, cy, S * 0.73, a0 + k * 2.094, a0 + k * 2.094 + 0.75); ctx.stroke();
  }
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = rgba(ORANGE, 0.6);
  const a1 = (-t / 3600) * speed;
  ctx.beginPath(); ctx.arc(cx, cy, S * 0.67, a1, a1 + 1.3); ctx.stroke();

  // Globe: atmosphere glow
  const R = S * 0.44 * (1 + lvl * 0.09);
  const glow = ctx.createRadialGradient(cx, cy, R * 0.55, cx, cy, R * 1.4);
  glow.addColorStop(0, rgba(col, 0.14 + lvl * 0.22));
  glow.addColorStop(1, rgba(col, 0));
  ctx.fillStyle = glow;
  ctx.beginPath(); ctx.arc(cx, cy, R * 1.4, 0, TAU); ctx.fill();

  // Globe: rotating dots
  if (!scene.pts) scene.pts = makeGlobePoints();
  scene.rot += state === 'thinking' ? 0.02 : state === 'speaking' ? 0.007 : 0.004;
  const cr = Math.cos(scene.rot), sr = Math.sin(scene.rot);
  const tilt = 0.38, ct = Math.cos(tilt), st = Math.sin(tilt);
  for (const p of scene.pts) {
    const x = p.x * cr + p.z * sr;
    let z = -p.x * sr + p.z * cr;
    const y = p.y * ct - z * st;
    z = p.y * st + z * ct;
    if (z < -0.2 && !p.land) continue;
    const depth = (z + 1) / 2;
    const alpha = p.land ? 0.2 + 0.8 * depth : 0.05 + 0.22 * depth;
    const size = p.land ? 1.1 + 1.4 * depth : 0.8 + 0.6 * depth;
    ctx.fillStyle = rgba(col, alpha);
    ctx.fillRect(cx + x * R - size / 2, cy - y * R - size / 2, size, size);
  }
  ctx.lineWidth = 1;
  ctx.strokeStyle = rgba(col, 0.45);
  ctx.beginPath(); ctx.arc(cx, cy, R, 0, TAU); ctx.stroke();

  // Orbiting satellites with live data tags
  const tags = satelliteTags();
  // Same speed, 120° apart, so the satellites (and their labels) never collide
  const sats = tags.map((tag, i) => {
    const ang = t / 14000 + i * 2.094 - 1.2;
    const rr = S * (0.58 + i * 0.075);
    return { x: cx + Math.cos(ang) * rr, y: cy + Math.sin(ang) * rr * 0.92, tag };
  });
  ctx.strokeStyle = rgba(col, 0.35);
  ctx.beginPath(); ctx.moveTo(sats[0].x, sats[0].y); ctx.lineTo(sats[1].x, sats[1].y); ctx.stroke();
  ctx.font = `${Math.max(10, S * 0.034)}px "Share Tech Mono", monospace`;
  sats.forEach((s, i) => {
    const big = i === 0;
    ctx.fillStyle = big ? rgba([235, 250, 255], 0.9) : rgba(col, 0.95);
    ctx.beginPath(); ctx.arc(s.x, s.y, big ? S * 0.035 : S * 0.018, 0, TAU); ctx.fill();
    ctx.strokeStyle = rgba(col, 0.6);
    ctx.beginPath(); ctx.arc(s.x, s.y, (big ? S * 0.035 : S * 0.018) + 4, 0, TAU); ctx.stroke();
    // label with a leader line, kept inside the canvas
    const right = s.x < cx + S * 0.35;
    const lx = s.x + (right ? 14 : -14), ly = s.y - 12;
    ctx.strokeStyle = rgba(ORANGE, 0.7);
    ctx.beginPath(); ctx.moveTo(s.x, s.y); ctx.lineTo(lx, ly); ctx.stroke();
    ctx.fillStyle = rgba(ORANGE, 0.95);
    ctx.textAlign = right ? 'left' : 'right';
    ctx.fillText('TRACKING', lx + (right ? 4 : -4), ly - 4);
    ctx.fillStyle = rgba(col, 0.95);
    ctx.fillText(s.tag, lx + (right ? 4 : -4), ly + 9);
  });
  ctx.textAlign = 'left';
}

// Bottom "voice signal" panel: a scrolling bar graph of Jarvis's voice level
function drawWave() {
  const c = $('wave');
  if (!c || !c.clientWidth) return;
  const { ctx, w, h } = fitCanvas(c);
  ctx.clearRect(0, 0, w, h);
  const hist = orbFx.history;
  const n = hist.length;
  const bw = w / n;
  const col = scene.color;
  ctx.strokeStyle = rgba(col, 0.15);
  ctx.beginPath(); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke();
  for (let i = 0; i < n; i++) {
    const v = hist[i];
    const bh = Math.max(1.5, v * h * 0.95);
    ctx.fillStyle = i >= n - 2 ? rgba(ORANGE, 0.9) : rgba(col, 0.25 + 0.7 * v);
    ctx.fillRect(i * bw, (h - bh) / 2, Math.max(1, bw - 1.5), bh);
  }
  // marker lines
  ctx.fillStyle = rgba(ORANGE, 0.6);
  [0.25, 0.5, 0.75].forEach((f) => ctx.fillRect(w * f, 0, 1, 5));
}

/* ---------------------------- Voice (speaking) ---------------------------- */
function loadVoices() {
  if (!('speechSynthesis' in window)) return;
  voices = speechSynthesis.getVoices();
  fillVoiceSelect();
  if (!booted && typeof renderBootHw === 'function') renderBootHw();
}

function pickVoice(cfg) {
  if (!voices.length && 'speechSynthesis' in window) voices = speechSynthesis.getVoices();
  if (cfg.browserVoice) {
    const chosen = voices.find((v) => v.name === cfg.browserVoice);
    if (chosen) return chosen;
  }
  const langPrefix = (cfg.lang || 'en').slice(0, 2).toLowerCase();
  if (langPrefix !== 'en') {
    const local = voices.find((v) => v.lang.replace('_', '-').toLowerCase().startsWith(langPrefix));
    if (local) return local;
  }
  for (const name of PREFERRED_VOICES) {
    const v = voices.find((v) => v.name.includes(name));
    if (v) return v;
  }
  return voices.find((v) => /en[-_]GB/i.test(v.lang)) || voices.find((v) => /^en/i.test(v.lang)) || null;
}

// Turn an AI reply into something that sounds natural when read aloud
function cleanForSpeech(text) {
  return String(text || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/\[\[[\s\S]*?\]\]/g, '')
    .replace(/```[\s\S]*?```/g, ' (the code is on screen) ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'the link')
    .replace(/^\s*[-•]\s+/gm, '')
    .replace(/[*_#`>~|]/g, '')
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

// Chrome cuts off long utterances, so speak in sentence-sized chunks
function chunkText(text, max = 180) {
  const parts = text.match(/[^.!?]+[.!?]*\s*/g) || [text];
  const chunks = [];
  let cur = '';
  for (const p of parts) {
    if (cur && (cur + p).length > max) { chunks.push(cur.trim()); cur = ''; }
    cur += p;
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks.flatMap((c) => (c.length <= max * 1.6 ? [c] : c.match(new RegExp(`.{1,${max}}(\\s|$)`, 'g')) || [c]));
}

async function speak(text, cfg = settings) {
  const clean = cleanForSpeech(text);
  if (!clean || cfg.muted) return;
  if (cfg === settings) stats.spoken += clean.split(/\s+/).length;
  stopSpeaking();
  const token = ++speakToken;
  pauseWakeListening();
  setState('speaking');
  try {
    let done = false;
    if ((cfg.elevenKey || server?.eleven) && !elevenDisabled) {
      try {
        await speakEleven(clean, cfg, token);
        done = true;
      } catch (err) {
        if (token !== speakToken) return;
        elevenDisabled = true;
        log('system', `ElevenLabs voice unavailable (${err.message}). Switching to the free browser voice.`);
        updateStatus();
      }
    }
    if (!done && token === speakToken) await speakBrowser(clean, cfg, token);
  } finally {
    if (token === speakToken) {
      setState('idle');
      resumeWakeListening();
    }
  }
}

async function speakEleven(text, cfg, token) {
  const voiceId = (cfg.elevenVoiceId || CONFIG.defaultElevenVoice).trim();
  let res;
  if (!cfg.elevenKey && server?.eleven) {
    // Server mode: the ElevenLabs key stays on the server. Send a voice ID only if you changed it in Settings.
    const custom = voiceId && voiceId !== CONFIG.defaultElevenVoice ? voiceId : undefined;
    res = await fetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Access-Code': cfg.accessCode || '' },
      body: JSON.stringify({ text, voiceId: custom }),
    });
  } else {
    res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voiceId)}`, {
      method: 'POST',
      headers: { 'xi-api-key': cfg.elevenKey, 'Content-Type': 'application/json', Accept: 'audio/mpeg' },
      body: JSON.stringify({
        text,
        model_id: CONFIG.elevenModel,
        voice_settings: { stability: 0.45, similarity_boost: 0.8 },
      }),
    });
  }
  if (!res.ok) {
    let msg = `HTTP ${res.status}`;
    try {
      const j = await res.json();
      const d = j.detail;
      msg = typeof d === 'string' ? d : (d?.message || d?.status || msg);
    } catch { /* keep HTTP code */ }
    throw new Error(String(msg).slice(0, 140));
  }
  const blob = await res.blob();
  if (token !== speakToken) return;
  const url = URL.createObjectURL(blob);
  try {
    await new Promise((resolve, reject) => {
      const audio = new Audio(url);
      attachAnalyser(audio); // lets the orb pulse with the real voice
      stopAudio = () => { audio.pause(); resolve(); };
      audio.onended = resolve;
      audio.onerror = () => reject(new Error('audio playback failed'));
      audio.play().catch(reject);
    });
  } finally {
    URL.revokeObjectURL(url);
    orbFx.analyser = null;
    if (token === speakToken) stopAudio = null;
  }
}

function speakBrowser(text, cfg, token) {
  return new Promise((resolve) => {
    if (!('speechSynthesis' in window)) return resolve();
    const chunks = chunkText(text);
    const voice = pickVoice(cfg);
    let i = 0;
    const next = () => {
      if (token !== speakToken || i >= chunks.length) return resolve();
      const chunk = chunks[i++];
      const u = new SpeechSynthesisUtterance(chunk);
      if (voice) { u.voice = voice; u.lang = voice.lang; } else { u.lang = cfg.lang; }
      u.rate = Number(cfg.rate) || 1;
      u.pitch = Number(cfg.pitch) || 1;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(watchdog);
        next();
      };
      // Safety net: some browsers never fire "end", which would freeze Jarvis
      const watchdog = setTimeout(finish, 4000 + (chunk.length * 110) / u.rate);
      u.onend = finish;
      u.onerror = finish;
      u.onboundary = () => { orbFx.bump = 0.45; }; // orb pulses on each word
      speakBrowser.current = u; // keep a reference so Chrome doesn't garbage-collect it mid-sentence
      speechSynthesis.speak(u);
    };
    next();
  });
}

function stopSpeaking() {
  const wasSpeaking = state === 'speaking';
  speakToken++;
  try { if ('speechSynthesis' in window) speechSynthesis.cancel(); } catch { /* ignore */ }
  if (stopAudio) { stopAudio(); stopAudio = null; }
  if (wasSpeaking) setState('idle');
}

/* ---------------------------- Ears (listening) ---------------------------- */
function handleRecError(err) {
  const messages = {
    'not-allowed': 'Microphone access is blocked. Allow the mic for this page (click the icon at the left of the address bar). Tip: open Jarvis with VS Code Live Server rather than double-clicking the file.',
    'service-not-allowed': 'The browser refused speech recognition. Use Chrome or Edge, and open Jarvis through Live Server (http://127.0.0.1...).',
    'audio-capture': 'No microphone was found. Plug one in or check your sound settings.',
    'network': 'Speech recognition needs internet (the browser sends audio to its speech service). Brave blocks this, so use Chrome or Edge.',
    'language-not-supported': 'This browser can\'t recognise the chosen speech language. Pick another in Settings.',
  };
  if (messages[err]) log('system', messages[err]);
}

function stopRecognition() {
  if (!rec) return;
  const r = rec;
  rec = null;
  recMode = null;
  r._stopped = true;
  try { r.abort(); } catch { /* ignore */ }
}

function toggleListen() {
  if (!booted) return;
  if (!SR) {
    log('system', 'Voice input isn\'t supported in this browser. Use Chrome or Edge, or type your command.');
    return;
  }
  if (recMode === 'command' && rec) { try { rec.stop(); } catch { /* ignore */ } return; }
  listenOnce();
}

// Push-to-talk: listen for one sentence, then act on it
function listenOnce() {
  stopSpeaking();
  stopRecognition();
  armedUntil = 0;
  const r = new SR();
  r.lang = settings.lang;
  r.interimResults = true;
  r.continuous = false;
  r.maxAlternatives = 1;
  let finalText = '';

  r.onstart = () => { setState('listening'); sfx.listen(); $('liveText').textContent = ''; };
  r.onresult = (e) => {
    orbFx.bump = 0.6; // orb reacts while you speak
    let interim = '';
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const t = e.results[i][0].transcript;
      if (e.results[i].isFinal) finalText += t; else interim += t;
    }
    $('liveText').textContent = (finalText + interim).trim();
  };
  r.onerror = (e) => handleRecError(e.error);
  r.onend = () => {
    if (rec === r) { rec = null; recMode = null; }
    if (state === 'listening') setState('idle');
    $('liveText').textContent = '';
    const text = finalText.trim();
    if (!r._stopped && text) handleInput(text);
    else resumeWakeListening();
  };

  rec = r;
  recMode = 'command';
  try { r.start(); } catch (err) {
    rec = null; recMode = null;
    log('system', 'Could not start the microphone: ' + err.message);
  }
}

// Hands-free: always listening for the word "Jarvis"
function startWakeListening() {
  if (!SR || !settings.wakeWord || !booted || rec || busy || state === 'speaking' || state === 'thinking') return;
  const r = new SR();
  r.lang = settings.lang;
  r.continuous = true;
  r.interimResults = true;

  r.onresult = (e) => {
    wakeErrors = 0;
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const res = e.results[i];
      const t = res[0].transcript;
      if (!res.isFinal) {
        if (WAKE_RE.test(t) || Date.now() < armedUntil) {
          $('liveText').textContent = t.trim();
          orbFx.bump = 0.6;
        }
        continue;
      }
      handleWakeTranscript(t);
      if (rec !== r) return; // a command was taken; this recogniser was stopped
    }
  };
  r.onerror = (e) => {
    if (['not-allowed', 'service-not-allowed', 'audio-capture'].includes(e.error)) {
      settings.wakeWord = false;
      saveSettings();
      updateStatus();
      handleRecError(e.error);
    } else if (e.error === 'network') {
      wakeErrors++;
      if (wakeErrors === 3) handleRecError('network');
    }
  };
  r.onend = () => {
    if (rec === r) { rec = null; recMode = null; }
    if (r._stopped || !settings.wakeWord) return;
    // Chrome stops listening after a while; restart (slower if errors keep happening)
    const delay = wakeErrors ? Math.min(30000, 1000 * 2 ** wakeErrors) : 250;
    setTimeout(startWakeListening, delay);
  };

  rec = r;
  recMode = 'wake';
  try { r.start(); } catch { rec = null; recMode = null; }
}

function handleWakeTranscript(t) {
  const m = WAKE_RE.exec(t);
  if (m) {
    const after = t.slice(m.index + m[0].length).trim();
    if (after.length > 1) {           // "Jarvis, open YouTube"
      stopRecognition();
      handleInput(after);
      return;
    }
    // Just "Jarvis" — wait up to 8 seconds for the command
    armedUntil = Date.now() + 8000;
    setState('listening');
    sfx.listen();
    $('liveText').textContent = `Yes, ${addr()}?`;
    setTimeout(() => {
      if (armedUntil && Date.now() >= armedUntil) {
        armedUntil = 0;
        if (state === 'listening' && recMode === 'wake') { setState('idle'); $('liveText').textContent = ''; }
      }
    }, 8100);
    return;
  }
  if (armedUntil && Date.now() < armedUntil) {
    armedUntil = 0;
    stopRecognition();
    handleInput(t);
    return;
  }
  $('liveText').textContent = '';
}

function pauseWakeListening() { if (recMode === 'wake') stopRecognition(); }
function resumeWakeListening() { if (settings.wakeWord && SR) setTimeout(startWakeListening, 350); }

/* ---------------------------- Main input handler ---------------------------- */
async function handleInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return;
  stopSpeaking();
  pauseWakeListening();
  armedUntil = 0;
  if (state === 'listening') setState('idle');
  $('liveText').textContent = '';
  log('user', text);

  // 1) Simple commands are handled instantly, without using the AI (saves free quota)
  const local = localCommand(text);
  if (local) {
    if (local.silent) { resumeWakeListening(); return; }
    stats.local++;
    if (local.desktop) {
      const box = document.createElement('div');
      box.className = 'msg-actions';
      const result = await runTool(local.desktop.tool, local.desktop.args, box);
      const reply = desktopReply(local.desktop.tool, local.desktop.args, result);
      log(result.error ? 'system' : 'jarvis', reply, { extra: box.childElementCount ? box : null, meta: 'DESKTOP' });
      updateStatus();
      await speak(reply);
      resumeWakeListening();
      return;
    }
    const extra = runActions(local.actions || []);
    log('jarvis', local.reply, { extra });
    updateStatus();
    await speak(local.reply);
    resumeWakeListening();
    return;
  }

  // 2) Everything else goes to the AI brain
  if (busy) { log('system', 'Still working on your last request…'); return; }
  await askBrain(text);
}

/* ---------------------------- Built-in commands ---------------------------- */
function siteUrl(name) {
  const key = name.toLowerCase().trim();
  if (SITES[key]) return SITES[key];
  const domain = key.replace(/\s+dot\s+/g, '.').replace(/\s+/g, '');
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/\S*)?$/.test(domain)) return safeUrl(domain);
  return null;
}

function localCommand(raw) {
  const t = raw.toLowerCase().trim()
    .replace(/^[\s,]*(?:hey|ok|okay)?\s*(?:jarvis|jervis)[\s,.!?]*/, '')
    .replace(/[.!?]+$/, '')
    .replace(/^(?:please|can you|could you|would you)\s+/, '')
    .replace(/\s+please$/, '')
    .trim();
  let m;

  if (!t) return { reply: `Yes, ${addr()}?` };

  if (/^(stop|quiet|be quiet|shut up|silence|cancel|never ?mind|that'?s all|thanks,? that'?s all)$/.test(t)) {
    return { silent: true };
  }

  if (/^(?:what(?:'s| is) the time|what time is it|tell me the time|current time|the time|time)(?: now| right now)?$/.test(t)) {
    return { reply: `It's ${new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}, ${addr()}.` };
  }

  if (/^(?:what(?:'s| is) (?:the |today'?s )?date|what day is (?:it|today)|today'?s date|date)(?: today)?$/.test(t)) {
    const d = new Date().toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
    return { reply: `Today is ${d}.` };
  }

  // Timers: "set a timer for 10 minutes", "5 minute timer", "remind me in 20 minutes to study"
  m = t.match(/(?:timer|countdown|remind me in|alarm in)\D*?(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b(?:\s+(?:to|for)\s+(.+))?/) ||
      t.match(/(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\s+timer(?:\s+(?:to|for)\s+(.+))?/);
  // Only plain timer requests are handled instantly. Anything bigger, like
  // "check the weather and remind me in 10 minutes", goes to the agent.
  const timerPrefix = m ? t.slice(0, m.index).trim() : '';
  const plainTimer = m &&
    /^(?:(?:set|start|make|create|put on|give me|set me|start me)(?: up)?(?: an?| me an?)?)?$/.test(timerPrefix) &&
    (m[3] || m.index + m[0].length === t.length) &&
    !/\b(?:if|unless|then|whether)\b| and (?:also )?(?:check|tell|search|open|play|look|find|what|how|show|calculate|google)\b/.test(m[3] || '');
  if (plainTimer) {
    const n = parseFloat(m[1]);
    const unit = m[2].startsWith('h') ? 'hour' : m[2].startsWith('m') ? 'minute' : 'second';
    const secs = Math.round(n * { hour: 3600, minute: 60, second: 1 }[unit]);
    if (secs > 0 && secs <= 86400) {
      const label = m[3] ? m[3].trim() : `${n} ${unit}`;
      return {
        reply: `Timer set for ${n} ${unit}${n === 1 ? '' : 's'}, ${addr()}.`,
        actions: [{ type: 'TIMER', arg: `${secs} | ${label}` }],
      };
    }
  }

  if (/^(?:cancel|stop|clear|delete) (?:all )?(?:the |my )?timers?$/.test(t)) {
    const count = timers.length;
    timers.splice(0).forEach((tm) => clearTimeout(tm.handle));
    renderTimers();
    return { reply: count ? `Cancelled ${count} timer${count === 1 ? '' : 's'}.` : 'There are no timers running.' };
  }

  // Memory
  m = t.match(/^(?:remember|note|don'?t forget)(?: that)?\s+(.+)$/);
  if (m) {
    const fact = raw.trim().replace(/^[\s,]*(?:hey\s+)?(?:jarvis|jervis)[\s,.!?]*/i, '')
      .replace(/^(?:please\s+)?(?:remember|note|don'?t forget)(?: that)?\s+/i, '');
    return { reply: `Noted, ${addr()}. I'll remember that.`, actions: [{ type: 'REMEMBER', arg: fact }] };
  }
  if (/^(?:what do you (?:remember|know about me)|what(?:'s| is) in your memory|list (?:your )?memor(?:y|ies)|show (?:me )?(?:your )?memory)$/.test(t)) {
    if (!memory.length) return { reply: `Nothing yet, ${addr()}. Say "remember that..." and I'll keep it.` };
    return { reply: `Here's what I remember: ${memory.map((x) => x.text).join('; ')}.` };
  }
  if (/^(?:forget everything|erase (?:your |all )?memory|clear (?:your )?memory|wipe (?:your )?memory)$/.test(t)) {
    memory = [];
    store.set('memory', memory);
    return { reply: 'Memory erased. Starting fresh.' };
  }

  if (/^(?:clear|reset|new) (?:the )?(?:chat|conversation|screen|log)$/.test(t)) {
    clearConversation();
    return { reply: 'Conversation cleared.' };
  }

  if (/^(?:mute|go silent|stop talking|voice off)$/.test(t)) {
    settings.muted = true; saveSettings();
    return { reply: 'Voice off. I\'ll reply in text only.' };
  }
  if (/^(?:unmute|voice on|talk to me|speak)$/.test(t)) {
    settings.muted = false; saveSettings();
    return { reply: `Voice back online, ${addr()}.` };
  }

  // Desktop mode: instant PC control (only when running on the user's laptop)
  if (desktopOn()) {
    const D = (tool, args = {}) => ({ desktop: { tool, args } });
    m = t.match(/^(?:open|launch|start|run)\s+(.+)$/);
    if (m) {
      const f = t.startsWith('open') && /^(?:my |the )?(downloads|documents|desktop|pictures|music|videos|screenshots|home)(?: folder)?$/.exec(m[1]);
      if (f) return D('desktop_open_folder', { folder: f[1] });
      const app = findDesktopApp(m[1]);
      if (app) return D('desktop_open_app', { app: app.name });
    }
    m = t.match(/^(?:close|quit|exit|shut)\s+(.+?)(?:\s+down)?$/);
    if (m && !/^(?:down|the (?:pc|computer|laptop))/.test(m[1])) {
      const app = findDesktopApp(m[1]);
      if (app) return D('desktop_close_app', { app: app.name });
    }
    m = t.match(/^(?:turn (?:the )?volume (up|down)|volume (up|down)|turn it (up|down)|(louder)|(quieter|softer))$/);
    if (m) return D('desktop_media', { command: (m[1] || m[2] || m[3] || (m[4] ? 'up' : 'down')) === 'up' ? 'volume_up' : 'volume_down' });
    m = t.match(/^(?:set (?:the )?)?volume (?:to |at )?(\d{1,3})(?:\s*%| percent)?$/);
    if (m) return D('desktop_media', { command: 'set_volume', level: Number(m[1]) });
    m = t.match(/^(mute|unmute) (?:the )?(?:pc|computer|laptop|sound|volume|audio|system|speakers?)$/);
    if (m) return D('desktop_media', { command: m[1] });
    if (/^(?:pause|play|resume)(?: the)?(?: music| song| video| media)?$/.test(t)) return D('desktop_media', { command: 'play_pause' });
    if (/^(?:(?:next|skip)(?: the)?(?: song| track)?|skip this(?: song| track)?)$/.test(t)) return D('desktop_media', { command: 'next_track' });
    if (/^(?:previous|last|go back a)(?: song| track)$/.test(t)) return D('desktop_media', { command: 'previous_track' });
    m = t.match(/^(?:(?:turn |make )?(?:the )?(?:screen )?brightness (up|down)|(increase|raise|decrease|lower|reduce)(?: the)?(?: screen)? brightness|(brighter|dimmer)|make (?:the |my )?screen (brighter|dimmer|darker))$/);
    if (m) {
      const w = m[1] || m[2] || m[3] || m[4];
      return D('desktop_brightness', { command: /^(up|increase|raise|brighter)$/.test(w) ? 'brightness_up' : 'brightness_down' });
    }
    m = t.match(/^(?:set (?:the )?(?:screen )?brightness (?:to |at )?|(?:screen )?brightness (?:to |at )?)(\d{1,3})(?:\s*%| percent)?$/);
    if (m) return D('desktop_brightness', { command: 'set_brightness', level: Number(m[1]) });
    if (/^(?:what(?:'s| is) the (?:screen )?brightness|(?:screen )?brightness(?: level)?)$/.test(t)) return D('desktop_brightness', { command: 'get_brightness' });
    if (/^(?:take (?:a )?)?screen ?shot$|^capture (?:the |my )?screen$/.test(t)) return D('desktop_screenshot');
    if (/^lock (?:the |my )?(?:pc|computer|laptop|screen|system|windows)$/.test(t)) return D('desktop_lock');
    if (/^cancel (?:the )?(?:shut ?down|restart|reboot)$/.test(t)) return D('desktop_power', { action: 'cancel' });
    m = t.match(/^(shut ?down|turn off|power off|restart|reboot)(?: the| my)?(?: pc| computer| laptop| system)?$/);
    if (m) return D('desktop_power', { action: /^(restart|reboot)/.test(m[1]) ? 'restart' : 'shutdown' });
    if (/^(?:battery(?: status| level)?|how much battery(?: is left| do i have)?|(?:pc|system|computer|laptop) status)$/.test(t)) return D('desktop_status');
  }

  // Opening websites: "open youtube", "go to wikipedia.org"
  m = t.match(/^(?:open|launch|go to|start|load)\s+(?:the |my |up )?(.+?)(?:\s+(?:website|site|app|page))?$/);
  if (m) {
    const url = siteUrl(m[1]);
    if (url) return { reply: `Opening ${m[1]}, ${addr()}.`, actions: [{ type: 'OPEN', arg: url }] };
  }

  // YouTube
  m = t.match(/^play\s+(.+?)\s+on\s+youtube$/) || t.match(/^play\s+(?:the\s+)?(?:song|music|video)\s+(.+)$/) ||
      t.match(/^(?:search\s+)?youtube(?:\s+for)?\s+(.+)$/);
  if (m) return { reply: `Pulling up ${m[1]} on YouTube.`, actions: [{ type: 'YOUTUBE', arg: m[1] }] };

  // Google search
  m = t.match(/^(?:search(?: google)?(?: for)?|google|look up)\s+(.+)$/);
  if (m) return { reply: `Searching for ${m[1]}.`, actions: [{ type: 'SEARCH', arg: m[1] }] };

  return null; // not a built-in command → ask the AI
}

/* ---------------------------- Actions (Jarvis's "hands") ---------------------------- */
function extractActions(reply) {
  const actions = [];
  const spoken = String(reply || '')
    .replace(ACTION_RE, (_, type, arg) => { actions.push({ type: type.toUpperCase(), arg: arg.trim() }); return ''; })
    .trim();
  return { spoken, actions };
}

function safeUrl(raw) {
  let s = String(raw || '').trim().replace(/^<|>$/g, '');
  if (!/^https?:\/\//i.test(s)) s = 'https://' + s;
  try {
    const u = new URL(s);
    return /^https?:$/.test(u.protocol) && u.hostname.includes('.') ? u.href : null;
  } catch { return null; }
}

function openUrl(url, box) {
  if (!url) return;
  let win = null;
  try {
    win = window.open(url, '_blank');
    if (win) win.opener = null;
  } catch { /* blocked */ }
  let host = url;
  try { host = new URL(url).hostname.replace(/^www\./, ''); } catch { /* keep url */ }
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = win ? `↗ Opened ${host}` : `↗ Click to open ${host} (pop-up was blocked)`;
  if (!win) a.classList.add('blocked');
  box.append(a);
}

function chip(box, text) {
  const s = document.createElement('span');
  s.className = 'chip';
  s.textContent = text;
  box.append(s);
}

function runActions(actions) {
  if (!actions.length) return null;
  const box = document.createElement('div');
  box.className = 'msg-actions';
  for (const a of actions) {
    if (a.type === 'OPEN') {
      openUrl(safeUrl(a.arg), box);
    } else if (a.type === 'SEARCH') {
      openUrl('https://www.google.com/search?q=' + encodeURIComponent(a.arg), box);
    } else if (a.type === 'YOUTUBE') {
      openUrl('https://www.youtube.com/results?search_query=' + encodeURIComponent(a.arg), box);
    } else if (a.type === 'TIMER') {
      const [s, ...rest] = a.arg.split('|');
      const secs = parseInt(s, 10);
      if (secs > 0 && secs <= 86400) {
        const label = rest.join('|').trim() || fmtDuration(secs);
        startTimer(secs, label);
        chip(box, `⏱ ${label} · ${fmtDuration(secs)}`);
      }
    } else if (a.type === 'REMEMBER') {
      if (addMemory(a.arg)) chip(box, '✓ Saved to memory');
    }
  }
  return box.childElementCount ? box : null;
}

/* ---------------------------- Timers ---------------------------- */
function startTimer(secs, label) {
  const t = { label, end: Date.now() + secs * 1000 };
  t.handle = setTimeout(() => finishTimer(t), secs * 1000);
  timers.push(t);
  renderTimers();
}

function finishTimer(t) {
  const i = timers.indexOf(t);
  if (i >= 0) timers.splice(i, 1);
  renderTimers();
  sfx.alarm();
  const msg = `${cap(addr())}, your ${t.label} timer is up.`;
  log('jarvis', msg);
  setTimeout(() => speak(msg), 1400);
}

function renderTimers() {
  const ul = $('timerList');
  if (!timers.length) {
    if (ul.dataset.empty !== '1') {
      ul.innerHTML = '<li class="muted">None running</li>';
      ul.dataset.empty = '1';
    }
    return;
  }
  ul.dataset.empty = '0';
  ul.innerHTML = '';
  for (const t of timers) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = t.label;
    const left = document.createElement('b');
    left.textContent = fmtDuration(Math.max(0, Math.ceil((t.end - Date.now()) / 1000)));
    li.append(name, left);
    ul.append(li);
  }
}

/* ---------------------------- Memory ---------------------------- */
function addMemory(text) {
  const fact = String(text || '').replace(/[.\s]+$/, '').trim();
  if (!fact) return false;
  if (memory.some((x) => x.text.toLowerCase() === fact.toLowerCase())) return true;
  memory.push({ text: fact, date: new Date().toISOString().slice(0, 10) });
  if (memory.length > CONFIG.memoryLimit) memory.shift();
  store.set('memory', memory);
  updateStatus();
  return true;
}

function clearConversation() {
  history = [];
  store.set('history', history);
  $('log').innerHTML = '';
}

/* ---------------------------- Brain (Groq) ---------------------------- */
/* ====================================================================
   AGENT TOOLS — real function calling
   The AI decides which tool it needs, Jarvis runs it in the browser and sends
   the result back, then the AI writes its answer. It may chain several tools.
   ==================================================================== */
const TOOL_LABELS = {
  get_weather: 'WEATHER', wikipedia_lookup: 'WIKIPEDIA', calculate: 'CALCULATOR', get_time: 'WORLD TIME',
  open_website: 'BROWSER', search_google: 'SEARCH', play_youtube: 'YOUTUBE', set_timer: 'TIMER', remember_fact: 'MEMORY',
  desktop_open_app: 'OPEN APP', desktop_close_app: 'CLOSE APP', desktop_open_folder: 'FOLDER', desktop_media: 'SOUND',
  desktop_screenshot: 'SCREENSHOT', desktop_lock: 'LOCK', desktop_power: 'POWER', desktop_status: 'PC STATUS',
  desktop_brightness: 'BRIGHTNESS',
};
const toolDef = (name, description, properties, required) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, ...(required?.length ? { required } : {}) } },
});
const TOOLS = [
  toolDef('get_weather', 'Get the current weather plus the forecast for today and tomorrow for a city or place. Use it for any question about weather, temperature, rain or wind.',
    { location: { type: 'string', description: 'City or place, optionally with country, e.g. "Sukkur" or "London, UK"' } }, ['location']),
  toolDef('wikipedia_lookup', 'Look up accurate facts on Wikipedia about a person, place, event, invention, scientific idea or any other topic. Use it for who/what/when questions and when the user wants a reliable explanation.',
    { topic: { type: 'string', description: 'What to look up, e.g. "Alan Turing" or "photosynthesis"' } }, ['topic']),
  toolDef('calculate', 'Evaluate a maths expression exactly. Always use this for arithmetic instead of calculating yourself. Supports + - * / ^ and brackets, sqrt, cbrt, abs, round, floor, ceil, log (base 10), ln, sin/cos/tan and asin/acos/atan in DEGREES, pi, e, and factorial with !. Write percentages as decimals: 15% of 200 is 0.15*200.',
    { expression: { type: 'string', description: 'For example "0.175*2340" or "sqrt(144)+3^4"' } }, ['expression']),
  toolDef('get_time', 'Get the current local time and date in another city or time zone.',
    { timezone: { type: 'string', description: 'IANA time zone, e.g. "Europe/London", "America/New_York", "Asia/Tokyo"' } }, ['timezone']),
  toolDef('open_website', 'Open a website in a new browser tab.',
    { url: { type: 'string', description: 'Full address, e.g. https://www.bbc.com' } }, ['url']),
  toolDef('search_google', 'Search Google in a new browser tab.',
    { query: { type: 'string', description: 'What to search for' } }, ['query']),
  toolDef('play_youtube', 'Search YouTube in a new browser tab, to play music or a video.',
    { query: { type: 'string', description: 'Song, artist or video to find' } }, ['query']),
  toolDef('set_timer', 'Start a countdown timer. Jarvis announces it out loud when the time is up, so also use it for reminders.',
    { seconds: { type: 'integer', description: 'Length in seconds, at most 86400' }, label: { type: 'string', description: 'Short label, e.g. "pasta" or "study break"' } }, ['seconds']),
  toolDef('remember_fact', 'Save a fact about the user to long-term memory. Only use it when the user asks you to remember something.',
    { fact: { type: 'string', description: 'The fact from the user\'s point of view, e.g. "my exam is on Monday"' } }, ['fact']),
];

/* ---------------------------- Desktop mode ----------------------------
   When Jarvis runs from your own Windows laptop ("Start Jarvis.bat"), the
   server can control the PC. The website on Vercel never gets these tools. */
const MEDIA_COMMANDS = ['volume_up', 'volume_down', 'set_volume', 'mute', 'unmute', 'play_pause', 'next_track', 'previous_track'];
const BRIGHTNESS_COMMANDS = ['brightness_up', 'brightness_down', 'set_brightness', 'get_brightness'];
const desktopOn = () => !!server?.desktop?.enabled;
const activeTools = () => (desktopOn() ? [...TOOLS, ...desktopTools()] : TOOLS);

function normaliseApp(name) {
  let w = String(name || '').toLowerCase().replace(/[-_]/g, ' ').split(/\s+/).filter(Boolean);
  while (w.length && ['the', 'my', 'a'].includes(w[0])) w = w.slice(1);
  if (w.length > 1 && ['app', 'application', 'program'].includes(w[w.length - 1])) w = w.slice(0, -1);
  return w.join(' ');
}

function findDesktopApp(name) {
  if (!desktopOn()) return null;
  const n = normaliseApp(name);
  return server.desktop.apps.find((a) => a.name === n || a.aliases.includes(n)) || null;
}

function desktopTools() {
  const d = server?.desktop;
  if (!d?.enabled) return [];
  const names = d.apps.map((a) => a.name);
  return [
    toolDef('desktop_open_app', `Open an app on the user's Windows PC. Only these apps are allowed: ${names.join(', ')}.`,
      { app: { type: 'string', enum: names, description: 'App name from the allowed list' } }, ['app']),
    toolDef('desktop_close_app', 'Close an app on the user\'s PC. The app may still ask to save work.',
      { app: { type: 'string', enum: names } }, ['app']),
    toolDef('desktop_open_folder', 'Open one of the user\'s folders in File Explorer.',
      { folder: { type: 'string', enum: d.folders } }, ['folder']),
    toolDef('desktop_media', 'Control the PC\'s sound and music: volume up or down, set the volume to a level, mute, unmute, play/pause, next or previous track.',
      {
        command: { type: 'string', enum: MEDIA_COMMANDS },
        amount: { type: 'integer', description: 'For volume_up / volume_down: how many percent to change (default 10)' },
        level: { type: 'integer', description: 'For set_volume: the new volume from 0 to 100' },
      }, ['command']),
    toolDef('desktop_brightness', 'Change or check the laptop screen\'s brightness: brighter or dimmer by a percentage, set it to a level, or read the current level.',
      {
        command: { type: 'string', enum: BRIGHTNESS_COMMANDS },
        amount: { type: 'integer', description: 'For brightness_up / brightness_down: how many percent to change (default 10)' },
        level: { type: 'integer', description: 'For set_brightness: the new brightness from 0 to 100' },
      }, ['command']),
    toolDef('desktop_screenshot', 'Take a screenshot of the whole screen. Windows saves it in Pictures > Screenshots.', {}, []),
    toolDef('desktop_lock', 'Lock the PC. The user needs their PIN or password to get back in.', {}, []),
    toolDef('desktop_power', 'Shut down or restart the PC, or cancel a planned shutdown/restart. Shutdown and restart only happen after the user taps Confirm on screen, and then 60 seconds later.',
      { action: { type: 'string', enum: ['shutdown', 'restart', 'cancel'] } }, ['action']),
    toolDef('desktop_status', 'Check the PC\'s battery, memory use, free disk space and how long it has been switched on.', {}, []),
  ];
}

async function callDesktop(body) {
  try {
    const res = await fetch('/api/desktop', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Jarvis-Desktop': '1', 'X-Access-Code': settings.accessCode || '' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    const err = typeof data.error === 'object' ? data.error?.message : data.error;
    if (!res.ok) return { error: err || `The desktop request failed (HTTP ${res.status}).` };
    return data;
  } catch {
    return { error: 'I lost the connection to the desktop server. Is the Start Jarvis window still open?' };
  }
}

function powerButtons(box, mode) {
  const yes = document.createElement('button');
  yes.type = 'button';
  yes.className = 'chip-btn danger';
  yes.textContent = `⚠ Confirm ${mode}`;
  const no = document.createElement('button');
  no.type = 'button';
  no.className = 'chip-btn';
  no.textContent = 'Not now';
  const done = () => { yes.disabled = true; no.disabled = true; };
  yes.addEventListener('click', async () => {
    done();
    const r = await callDesktop({ action: 'power', mode, confirmed: true });
    const msg = r.error || `${mode === 'shutdown' ? 'Shutting down' : 'Restarting'} in ${r.in_seconds} seconds, ${addr()}. Say "cancel shutdown" to stop it.`;
    log(r.error ? 'system' : 'jarvis', msg);
    speak(msg);
  });
  no.addEventListener('click', () => { done(); log('jarvis', `Very well, ${addr()}. Nothing will happen.`); });
  setTimeout(done, 120e3); // the offer expires after 2 minutes
  box.append(yes, no);
}

function describePc(r) {
  const parts = [];
  if (r.battery) parts.push(`Battery ${r.battery.percent} percent${r.battery.charging ? ', charging' : ''}`);
  if (r.memory) parts.push(`memory ${r.memory.used_percent} percent used`);
  if (r.disk) parts.push(`${Math.round(r.disk.free_gb)} gigabytes free`);
  if (r.uptime) parts.push(`switched on for ${r.uptime.replace(' h ', ' hours ').replace(' min', ' minutes')}`);
  return parts.length ? cap(parts.join(', ')) + '.' : 'All systems normal.';
}

// What Jarvis says after an instant desktop command (no AI needed)
function desktopReply(tool, args, r) {
  if (r.error) return r.error;
  switch (tool) {
    case 'desktop_open_app': return `Opening ${r.app}, ${addr()}.`;
    case 'desktop_close_app': return `Closing ${r.app}.`;
    case 'desktop_open_folder': return `Opening your ${r.folder} folder.`;
    case 'desktop_media': return {
      volume_up: 'Volume up.', volume_down: 'Volume down.', set_volume: `Volume set to ${r.level_percent} percent.`,
      mute: 'Sound muted.', unmute: 'Sound back on.', play_pause: 'Done.', next_track: 'Next track.', previous_track: 'Previous track.',
    }[r.command] || 'Done.';
    case 'desktop_brightness': return r.command === 'get_brightness'
      ? `Brightness is at ${r.level_percent} percent, ${addr()}.` : `Brightness ${r.level_percent} percent.`;
    case 'desktop_screenshot': return `Screenshot saved in your Screenshots folder, ${addr()}.`;
    case 'desktop_lock': return 'Locking the computer.';
    case 'desktop_power': return r.cancelled ? `Cancelled, ${addr()}. The computer stays on.`
      : `Tap Confirm to ${args.action}, ${addr()}. It happens 60 seconds after you confirm.`;
    case 'desktop_status': return describePc(r);
    default: return 'Done.';
  }
}

// Weather codes used by Open-Meteo (WMO standard)
const WMO = {
  0: 'clear sky', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'fog', 48: 'freezing fog',
  51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 56: 'freezing drizzle', 57: 'freezing drizzle',
  61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain',
  71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'light showers', 81: 'showers',
  82: 'violent showers', 85: 'snow showers', 86: 'heavy snow showers', 95: 'thunderstorm',
  96: 'thunderstorm with hail', 99: 'thunderstorm with heavy hail',
};

async function fetchJson(url, ms = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

// Free weather data from open-meteo.com (no key needed)
async function toolWeather({ location }) {
  const place = String(location || settings.city || '').trim();
  if (!place) return { error: 'No location was given. Ask the user which city.' };
  const geo = await fetchJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(place)}&count=1&language=en&format=json`);
  const p = geo.results?.[0];
  if (!p) return { error: `No place called "${place}" was found.` };
  const w = await fetchJson(`https://api.open-meteo.com/v1/forecast?latitude=${p.latitude}&longitude=${p.longitude}` +
    '&current=temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,is_day' +
    '&daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max&timezone=auto&forecast_days=2');
  const c = w.current || {};
  const d = w.daily || {};
  const day = (i) => ({
    date: d.time?.[i], condition: WMO[d.weather_code?.[i]] || 'unknown',
    max_c: d.temperature_2m_max?.[i], min_c: d.temperature_2m_min?.[i], rain_chance_percent: d.precipitation_probability_max?.[i],
  });
  return {
    place: [p.name, p.admin1, p.country].filter(Boolean).join(', '),
    now: {
      temperature_c: c.temperature_2m, feels_like_c: c.apparent_temperature, humidity_percent: c.relative_humidity_2m,
      wind_kmh: c.wind_speed_10m, condition: WMO[c.weather_code] || 'unknown', daytime: !!c.is_day,
    },
    today: day(0),
    tomorrow: day(1),
  };
}

// Wikipedia: find the best article, then read its summary
async function toolWikipedia({ topic }) {
  const q = String(topic || '').trim();
  if (!q) return { error: 'No topic was given.' };
  const found = await fetchJson(`https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(q)}&srlimit=1&format=json&origin=*`);
  const title = found.query?.search?.[0]?.title;
  if (!title) return { error: `Wikipedia has no article about "${q}".` };
  const slug = encodeURIComponent(title.replace(/ /g, '_'));
  const sum = await fetchJson(`https://en.wikipedia.org/api/rest_v1/page/summary/${slug}`);
  return {
    title: sum.title || title,
    summary: String(sum.extract || '').slice(0, 1500),
    url: sum.content_urls?.desktop?.page || `https://en.wikipedia.org/wiki/${slug}`,
  };
}

// Safe calculator: a small parser, so nothing the AI writes is ever run as code
function evaluateMath(input) {
  const src = String(input || '').toLowerCase()
    .replace(/×/g, '*').replace(/÷/g, '/').replace(/−/g, '-').replace(/\*\*/g, '^').replace(/,/g, '').replace(/\s+/g, '');
  if (!src) throw new Error('empty expression');
  const rad = (deg) => (deg * Math.PI) / 180;
  const deg = (r) => (r * 180) / Math.PI;
  const FUNCS = {
    sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil,
    log: Math.log10, ln: Math.log, exp: Math.exp,
    sin: (x) => Math.sin(rad(x)), cos: (x) => Math.cos(rad(x)), tan: (x) => Math.tan(rad(x)),
    asin: (x) => deg(Math.asin(x)), acos: (x) => deg(Math.acos(x)), atan: (x) => deg(Math.atan(x)),
  };
  let i = 0;
  const peek = () => src[i];
  const factorial = (n) => {
    if (n < 0 || !Number.isInteger(n) || n > 170) throw new Error('factorial needs a whole number from 0 to 170');
    let r = 1;
    for (let k = 2; k <= n; k++) r *= k;
    return r;
  };
  function expr() {
    let v = term();
    while (peek() === '+' || peek() === '-') { const op = src[i++]; const r = term(); v = op === '+' ? v + r : v - r; }
    return v;
  }
  function term() {
    let v = power();
    for (;;) {
      const c = peek();
      if (c === '*' || c === '/' || c === '%') {
        i++;
        const r = power();
        v = c === '*' ? v * r : c === '/' ? v / r : v % r;
      } else if (c && /[a-z(0-9.]/.test(c)) {
        v *= power(); // implicit multiplication: 2pi, 3(4+1)
      } else break;
    }
    return v;
  }
  function power() {
    if (peek() === '-') { i++; return -power(); }
    if (peek() === '+') { i++; return power(); }
    const base = postfix();
    if (peek() === '^') { i++; return Math.pow(base, power()); }
    return base;
  }
  function postfix() {
    let v = primary();
    while (peek() === '!') { i++; v = factorial(v); }
    return v;
  }
  function primary() {
    if (peek() === '(') {
      i++;
      const v = expr();
      if (src[i++] !== ')') throw new Error('missing closing bracket');
      return v;
    }
    const num = /^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/.exec(src.slice(i));
    if (num) { i += num[0].length; return parseFloat(num[0]); }
    const word = /^[a-z]+/.exec(src.slice(i));
    if (word) {
      i += word[0].length;
      if (word[0] === 'pi') return Math.PI;
      if (word[0] === 'e') return Math.E;
      const f = FUNCS[word[0]];
      if (!f) throw new Error(`unknown function "${word[0]}"`);
      if (peek() !== '(') throw new Error(`${word[0]} needs brackets, e.g. ${word[0]}(9)`);
      i++;
      const arg = expr();
      if (src[i++] !== ')') throw new Error('missing closing bracket');
      return f(arg);
    }
    throw new Error(`unexpected "${peek() || 'end'}"`);
  }
  const value = expr();
  if (i < src.length) throw new Error(`unexpected "${src[i]}"`);
  if (!Number.isFinite(value)) throw new Error('the result is not a finite number');
  return Number(value.toPrecision(12));
}

function toolCalculate({ expression }) {
  try {
    return { expression: String(expression), result: evaluateMath(expression) };
  } catch (err) {
    return { error: `Could not calculate: ${err.message}` };
  }
}

function toolTime({ timezone }) {
  try {
    const fmt = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, weekday: 'long', day: 'numeric', month: 'long', hour: 'numeric', minute: '2-digit', hour12: true,
    });
    return { timezone, local_time: fmt.format(new Date()) };
  } catch {
    return { error: `Unknown time zone "${timezone}". Use an IANA name such as Europe/London.` };
  }
}

function linkChip(box, text, url) {
  const a = document.createElement('a');
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.textContent = text;
  box.append(a);
}

// Run one tool the AI asked for. Returns a plain object that is sent back to the AI.
async function runTool(name, rawArgs, box) {
  let args = {};
  try {
    args = typeof rawArgs === 'string' ? JSON.parse(rawArgs || '{}') : (rawArgs || {});
  } catch {
    return { error: 'The tool arguments were not valid JSON.' };
  }
  stats.tools++;
  stats.lastTool = Date.now();
  stats.toolNow = TOOL_LABELS[name] || String(name).toUpperCase();
  updateStateText();
  updateModules();
  pushStream(`TOOL CALL · ${stats.toolNow}`);
  try {
    switch (name) {
      case 'get_weather': {
        const r = await toolWeather(args);
        if (!r.error) chip(box, `☁ ${r.place.split(',')[0]} · ${Math.round(r.now.temperature_c)}°C · ${r.now.condition}`);
        return r;
      }
      case 'wikipedia_lookup': {
        const r = await toolWikipedia(args);
        if (!r.error) linkChip(box, `≡ Wikipedia · ${r.title}`, r.url);
        return r;
      }
      case 'calculate': {
        const r = toolCalculate(args);
        if (!r.error) chip(box, `∑ ${r.expression} = ${r.result}`);
        return r;
      }
      case 'get_time': {
        const r = toolTime(args);
        if (!r.error) chip(box, `◷ ${String(r.timezone).split('/').pop().replace(/_/g, ' ')} · ${r.local_time}`);
        return r;
      }
      case 'open_website': {
        const url = safeUrl(args.url);
        if (!url) return { error: 'That is not a valid web address.' };
        openUrl(url, box);
        return { ok: true, opened: url };
      }
      case 'search_google':
        openUrl('https://www.google.com/search?q=' + encodeURIComponent(args.query || ''), box);
        return { ok: true, searched: args.query };
      case 'play_youtube':
        openUrl('https://www.youtube.com/results?search_query=' + encodeURIComponent(args.query || ''), box);
        return { ok: true, searched: args.query };
      case 'set_timer': {
        const secs = parseInt(args.seconds, 10);
        if (!(secs > 0 && secs <= 86400)) return { error: 'Seconds must be between 1 and 86400.' };
        const label = String(args.label || fmtDuration(secs)).slice(0, 40);
        startTimer(secs, label);
        chip(box, `⏱ ${label} · ${fmtDuration(secs)}`);
        return { ok: true, seconds: secs, label };
      }
      case 'remember_fact': {
        const ok = addMemory(args.fact);
        if (ok) chip(box, '✓ Saved to memory');
        return { ok };
      }
      case 'desktop_open_app':
      case 'desktop_close_app': {
        if (!desktopOn()) return { error: 'Desktop mode is off. It works when Jarvis runs from the user\'s laptop with Start Jarvis.bat.' };
        const r = await callDesktop({ action: name === 'desktop_open_app' ? 'open_app' : 'close_app', app: args.app });
        if (!r.error) chip(box, `${name === 'desktop_open_app' ? '🖥 Opened' : '✕ Closed'} ${r.app}`);
        return r;
      }
      case 'desktop_open_folder':
      case 'desktop_media':
      case 'desktop_brightness':
      case 'desktop_screenshot':
      case 'desktop_lock':
      case 'desktop_status': {
        if (!desktopOn()) return { error: 'Desktop mode is off. It works when Jarvis runs from the user\'s laptop with Start Jarvis.bat.' };
        const body = {
          desktop_open_folder: { action: 'open_folder', folder: args.folder },
          desktop_media: { action: 'media', command: args.command, amount: args.amount, level: args.level },
          desktop_brightness: { action: 'brightness', command: args.command, amount: args.amount, level: args.level },
          desktop_screenshot: { action: 'screenshot' },
          desktop_lock: { action: 'lock' },
          desktop_status: { action: 'status' },
        }[name];
        const r = await callDesktop(body);
        if (!r.error) {
          chip(box, {
            desktop_open_folder: `📁 ${cap(String(r.folder))}`,
            desktop_media: `🔊 ${String(r.command || '').replace(/_/g, ' ')}${r.level_percent != null ? ` · ${r.level_percent}%` : ''}`,
            desktop_brightness: `☀ Brightness ${r.level_percent}%`,
            desktop_screenshot: '📸 Screenshot saved',
            desktop_lock: '🔒 PC locked',
            desktop_status: `💻 ${r.battery ? `${r.battery.percent}%${r.battery.charging ? ' ⚡' : ''} · ` : ''}RAM ${r.memory?.used_percent ?? '?'}% · ${Math.round(r.disk?.free_gb ?? 0)} GB free`,
          }[name]);
        }
        return r;
      }
      case 'desktop_power': {
        if (!desktopOn()) return { error: 'Desktop mode is off. It works when Jarvis runs from the user\'s laptop with Start Jarvis.bat.' };
        if (args.action === 'cancel') {
          const r = await callDesktop({ action: 'power', mode: 'cancel' });
          if (!r.error) chip(box, '✓ Shutdown cancelled');
          return r;
        }
        if (!['shutdown', 'restart'].includes(args.action)) return { error: 'action must be shutdown, restart or cancel' };
        powerButtons(box, args.action);
        return { status: 'waiting_for_user', note: `Nothing has happened yet. Tell the user to tap the Confirm ${args.action} button on screen; it then happens 60 seconds later.` };
      }
      default:
        return { error: `There is no tool called ${name}.` };
    }
  } catch (err) {
    return { error: `The ${name} tool failed: ${err.name === 'AbortError' ? 'it timed out' : err.message || 'network error'}` };
  } finally {
    stats.lastTool = Date.now();
    stats.toolNow = '';
    updateStateText();
  }
}

function systemPrompt() {
  const now = new Date();
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const who = settings.userName ? `The user's name is ${settings.userName}. ` : '';
  const mem = memory.length
    ? 'Facts the user asked you to remember (written from the user\'s point of view):\n' + memory.map((x) => `- ${x.text}`).join('\n')
    : 'You have no saved memories about the user yet.';

  return `You are J.A.R.V.I.S., a witty, loyal and highly capable personal AI assistant with the calm manner of a British butler. ${who}Address the user as "${addr()}".
Current date and time: ${now.toLocaleString([], { dateStyle: 'full', timeStyle: 'short' })} (${tz}).

Your replies are read aloud by a text-to-speech voice, so:
- Keep answers short: one to three sentences, unless the user asks for detail or an explanation.
- Use plain spoken sentences only: no markdown, bullet points, emojis, code blocks or URLs.
- Reply in the same language the user speaks.
- Be dry-witted but never rude, and never claim to have done something you did not do.

You are an agent with tools. Use them whenever they help, and never guess facts that a tool can check:
- Weather, temperature or rain: get_weather.
- Facts about people, places, history, science or any topic: wikipedia_lookup, then answer in your own words.
- Any arithmetic or maths: calculate. Never do sums in your head.
- The time in another city or country: get_time.
- Opening websites, searching Google, playing videos, timers and reminders, saving memories: the matching tool.
You may use several tools one after another, for example check the weather and then set a reminder.
Only claim an action happened if its tool returned ok. After using tools, give a short spoken answer and never read out web addresses.
${settings.city ? `The user's home city is ${settings.city}. Use it for weather when no place is named.` : ''}
${desktopOn()
    ? 'DESKTOP MODE IS ON: you are running on the user\'s own Windows PC and can control it with the desktop_ tools: open or close apps from the allowed list, open folders, volume and music, screen brightness, screenshots, lock, PC status, and shutdown or restart (only after the user taps Confirm on screen). If an app is not on the list, say they can add it to desktop_apps.json.'
    : 'Desktop control is OFF in this version. If the user asks you to open a program on their computer, change its volume, take a screenshot or lock it, explain that this works in Desktop mode: double-click "Start Jarvis.bat" on their laptop.'}

${mem}`;
}

function parseRetry(res, detail) {
  const header = Number(res.headers.get('retry-after'));
  if (header > 0) return header * 1000 + 1000;
  const m = /try again in\s+(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i.exec(detail || '');
  if (m && (m[1] || m[2] || m[3])) {
    return ((+m[1] || 0) * 3600 + (+m[2] || 0) * 60 + (+m[3] || 0)) * 1000 + 1000;
  }
  return /per day|RPD|TPD/i.test(detail) ? 3600e3 : 60e3;
}

function apiError(code, message, extra = {}) {
  return Object.assign(new Error(message), { code }, extra);
}

function countCall(model) {
  if (usage.day !== todayKey()) usage = { day: todayKey(), calls: 0, byModel: {} };
  usage.calls++;
  usage.byModel[model] = (usage.byModel[model] || 0) + 1;
  store.set('usage', usage);
}

function cooldown(model, ms) {
  cooldowns[model] = Date.now() + ms;
  store.set('cooldowns', cooldowns);
}

// Ask Groq. If a model is rate-limited or unavailable, fall back to the next one.
async function callGroq(messages, toolMode = 'auto') {
  const now = Date.now();
  const candidates = CONFIG.models.filter((m) => !(cooldowns[m] > now));
  if (!candidates.length) throw apiError('ALL_LIMITED', 'All models are cooling down');

  let lastError = null;
  let sawRateLimit = false;
  let onlyToolFailures = true;

  for (const model of candidates) {
    const body = { model, messages, temperature: 0.7, max_completion_tokens: 800 };
    if (model.startsWith('openai/gpt-oss')) body.reasoning_effort = 'low';
    if (toolMode) { body.tools = activeTools(); body.tool_choice = toolMode; }

    let res;
    const t0 = performance.now();
    const viaServer = usingServerBrain();
    try {
      res = await fetch(viaServer ? '/api/chat' : CONFIG.groqUrl, {
        method: 'POST',
        headers: viaServer
          ? { 'Content-Type': 'application/json', 'X-Access-Code': settings.accessCode || '' }
          : { Authorization: `Bearer ${settings.groqKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    } catch {
      throw apiError('NETWORK', 'Network error');
    }

    if (res.ok) {
      const data = await res.json();
      const message = data?.choices?.[0]?.message || {};
      const reply = String(message.content || '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .trim();
      const wantsTools = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
      if (!reply && !wantsTools) { lastError = apiError('API', 'Empty reply'); onlyToolFailures = false; continue; }
      countCall(model);
      activeModel = model;
      stats.latencies.push(Math.round(performance.now() - t0));
      if (stats.latencies.length > 24) stats.latencies.shift();
      return { reply, message, model };
    }

    let detail = '';
    let errCode = '';
    try {
      const errBody = await res.json();
      detail = errBody?.error?.message || '';
      errCode = errBody?.error?.code || '';
    } catch { /* no body */ }

    // The model wrote a broken tool call: just let the next model try (no cooldown)
    if (res.status === 400 && /tool_use_failed|failed to call a function|failed_generation/i.test(`${errCode} ${detail}`)) {
      lastError = apiError('TOOL_FAILED', detail || 'Tool call failed');
      console.warn(`[Jarvis] ${model} produced an invalid tool call. Trying next model.`);
      continue;
    }
    onlyToolFailures = false;

    // Errors that come from our own server rather than from Groq
    if (res.status === 403 && /access code/i.test(detail)) throw apiError('ACCESS', detail);
    if (res.status === 429 && res.headers.get('x-jarvis-limit')) {
      throw apiError('SERVER_LIMIT', detail, { wait: Number(res.headers.get('retry-after')) || 600 });
    }
    if (viaServer && res.status === 503) throw apiError('API', detail || 'Server is missing its Groq key');

    if (res.status === 401) throw apiError('INVALID_KEY', detail || 'Invalid API key');
    if (res.status === 429 || res.status === 413) {
      sawRateLimit = true;
      cooldown(model, parseRetry(res, detail));
    } else if (res.status === 404) {
      cooldown(model, 24 * 3600e3);          // model removed or renamed
    } else if (res.status === 400 || res.status === 403) {
      cooldown(model, 10 * 60e3);
    } else if (res.status >= 500) {
      cooldown(model, 60e3);                 // Groq having a moment
    } else {
      throw apiError('API', detail || `HTTP ${res.status}`, { status: res.status });
    }
    lastError = apiError('API', detail || `HTTP ${res.status}`, { status: res.status });
    console.warn(`[Jarvis] ${model} failed (${res.status}): ${detail}. Trying next model.`);
  }

  if (sawRateLimit) throw apiError('ALL_LIMITED', lastError?.message || 'Rate limited');
  if (onlyToolFailures && lastError?.code === 'TOOL_FAILED') throw lastError;
  throw lastError || apiError('API', 'No model answered');
}

function friendlyError(err) {
  switch (err.code) {
    case 'INVALID_KEY':
      return usingServerBrain()
        ? `The Groq key on my server was rejected, ${addr()}. Check GROQ_API_KEY in the .env file or on Vercel.`
        : `My Groq API key was rejected, ${addr()}. Please check it in Settings.`;
    case 'ACCESS':
      return `This system is private, ${addr()}. Please enter the correct access code in Settings.`;
    case 'SERVER_LIMIT':
      return `You've reached this server's hourly limit, ${addr()}. Please try again in about ${Math.max(1, Math.ceil((err.wait || 600) / 60))} minutes.`;
    case 'NETWORK':
      return 'I can\'t reach the Groq servers. Please check the internet connection.';
    case 'ALL_LIMITED': {
      const soonest = Math.min(...CONFIG.models.map((m) => cooldowns[m] || Infinity));
      const when = Number.isFinite(soonest)
        ? new Date(soonest).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
        : 'a little later';
      return `All my free AI models are at their limit right now, ${addr()}. I should be able to think again around ${when}. Time, timers, memory and opening websites still work.`;
    }
    default:
      return `Something went wrong talking to Groq: ${err.message}`;
  }
}

async function askBrain(text) {
  if (needsAccessCode()) {
    const msg = `This system is private, ${addr()}. Please enter the access code in Settings.`;
    log('jarvis', msg);
    openSettings();
    await speak(msg);
    return;
  }
  if (!brainReady()) {
    const msg = `I need a Groq API key before I can think, ${addr()}. It's free. Paste it into Settings.`;
    log('jarvis', msg);
    openSettings();
    await speak(msg);
    return;
  }

  busy = true;
  setState('thinking');
  history.push({ role: 'user', content: text });

  const box = document.createElement('div');
  box.className = 'msg-actions';
  try {
    const base = [{ role: 'system', content: systemPrompt() }, ...history];
    const convo = [...base];
    let reply = '';
    let model = null;
    let toolsUsed = 0;

    // Agent loop: the AI may ask for tools; we run them and send the results back
    for (let round = 0; ; round++) {
      const lastRound = round >= CONFIG.maxToolRounds;
      let res;
      try {
        res = await callGroq(convo, lastRound ? 'none' : 'auto');
      } catch (err) {
        if (err.code !== 'TOOL_FAILED') throw err;
        res = await callGroq(base, null); // every model fumbled the tools: answer without them
      }
      model = res.model;
      const calls = lastRound ? [] : (res.message.tool_calls || []).slice(0, 4);
      if (!calls.length) { reply = res.reply; break; }

      convo.push({
        role: 'assistant',
        content: res.message.content || '',
        tool_calls: calls.map((c) => ({ id: c.id, type: 'function', function: { name: c.function?.name, arguments: c.function?.arguments || '{}' } })),
      });
      for (const call of calls) {
        const result = await runTool(call.function?.name, call.function?.arguments, box);
        toolsUsed++;
        convo.push({ role: 'tool', tool_call_id: call.id, name: call.function?.name, content: JSON.stringify(result).slice(0, 2500) });
      }
    }
    updateStateText();

    // Older-style [[TAGS]] are still understood, just in case a model writes them
    const { spoken, actions } = extractActions(reply);
    const tagBox = runActions(actions);
    if (tagBox) box.append(...tagBox.childNodes);

    history.push({ role: 'assistant', content: spoken || reply });
    if (history.length > CONFIG.historyLimit) history = history.slice(-CONFIG.historyLimit);
    while (history.length && history[0].role !== 'user') history.shift();
    store.set('history', history);

    const shown = spoken || (box.childElementCount ? `Done, ${addr()}.` : '…');
    const meta = shortModel(model) + (toolsUsed ? ` · ${toolsUsed} tool${toolsUsed > 1 ? 's' : ''}` : '');
    log('jarvis', shown, { extra: box.childElementCount ? box : null, meta });
    busy = false;
    updateStatus();
    await speak(shown);
  } catch (err) {
    history.pop(); // forget the failed question so it doesn't confuse the next one
    const msg = friendlyError(err);
    log('system', msg);
    busy = false;
    updateStatus();
    const known = ['INVALID_KEY', 'NETWORK', 'ALL_LIMITED', 'ACCESS', 'SERVER_LIMIT'].includes(err.code);
    if (err.code === 'ACCESS') openSettings();
    await speak(known ? msg : `Something went wrong, ${addr()}. The details are on screen.`);
  } finally {
    busy = false;
    if (state === 'thinking') setState('idle');
    resumeWakeListening();
  }
}

/* ---------------------------- Installable app (PWA) ---------------------------- */
// The service worker (sw.js) lets Chrome/Edge install Jarvis as an app with its own window and icon.
let installPrompt = null;
const isInstalledApp = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

function renderInstallUi(justInstalled = false) {
  const note = $('appNote');
  const btn = $('installBtn');
  if (!note || !btn) return;
  btn.hidden = !installPrompt;
  const ios = /iphone|ipad|ipod/i.test(navigator.userAgent);
  if (justInstalled) note.innerHTML = '<b>✓ Installed.</b> Find Jarvis in your Start menu, taskbar or home screen.';
  else if (isInstalledApp()) note.innerHTML = '<b>✓ You are using Jarvis as an installed app.</b>';
  else if (installPrompt) note.textContent = 'Install Jarvis to get its own window, icon and taskbar button.';
  else if (!location.protocol.startsWith('http')) note.textContent = 'To install Jarvis, open it from your website link (not a file) in Chrome or Edge.';
  else if (ios) note.textContent = 'On iPhone or iPad: open this page in Safari, tap Share, then "Add to Home Screen".';
  else note.textContent = 'Use the install icon at the right end of the address bar, or the browser menu → "Install Jarvis". If you can\'t see it, Jarvis may already be installed.';
}

if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err) => console.warn('[Jarvis] Service worker not registered:', err));
  });
}
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault(); // show our own button instead of the browser's mini pop-up
  installPrompt = e;
  renderInstallUi();
});
window.addEventListener('appinstalled', () => {
  installPrompt = null;
  renderInstallUi(true);
});
$('installBtn')?.addEventListener('click', async () => {
  if (!installPrompt) return;
  installPrompt.prompt();
  const { outcome } = await installPrompt.userChoice;
  if (outcome === 'accepted') installPrompt = null;
  renderInstallUi(outcome === 'accepted');
});
renderInstallUi();

/* ---------------------------- Settings panel ---------------------------- */
const form = $('settingsForm');

function fillVoiceSelect() {
  const sel = $('voiceSelect');
  const current = settings.browserVoice;
  sel.innerHTML = '';
  sel.add(new Option('Auto (best British voice)', ''));
  voices
    .slice()
    .sort((a, b) => a.lang.localeCompare(b.lang) || a.name.localeCompare(b.name))
    .forEach((v) => sel.add(new Option(`${v.name} (${v.lang})`, v.name)));
  sel.value = current;
  if (sel.value !== current) sel.value = '';
}

function updateRangeLabels() {
  $('rateOut').textContent = Number(form.elements.rate.value).toFixed(2);
  $('pitchOut').textContent = Number(form.elements.pitch.value).toFixed(2);
}

function openSettings() {
  loadVoices();
  const f = form.elements;
  for (const k of ['userName', 'address', 'city', 'lang', 'groqKey', 'accessCode', 'elevenKey', 'elevenVoiceId', 'rate', 'pitch']) {
    f[k].value = settings[k] ?? '';
  }
  f.browserVoice.value = settings.browserVoice || '';
  updateRangeLabels();
  $('settings').hidden = false;
  applyServerUi();
  setTimeout(() => (needsAccessCode() ? f.accessCode : brainReady() ? f.userName : f.groqKey).focus(), 50);
}

function closeSettings() { $('settings').hidden = true; }

function readForm() {
  const f = form.elements;
  return {
    userName: f.userName.value.trim(),
    address: f.address.value.trim(),
    city: f.city.value.trim(),
    lang: f.lang.value,
    groqKey: f.groqKey.value.trim(),
    accessCode: f.accessCode.value.trim(),
    elevenKey: f.elevenKey.value.trim(),
    elevenVoiceId: f.elevenVoiceId.value.trim() || CONFIG.defaultElevenVoice,
    browserVoice: f.browserVoice.value,
    rate: parseFloat(f.rate.value) || 1,
    pitch: parseFloat(f.pitch.value) || 1,
  };
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const before = { ...settings };
  settings = { ...settings, ...readForm() };
  saveSettings();
  elevenDisabled = false;
  if (before.groqKey !== settings.groqKey) {   // new key: forget old rate limits
    cooldowns = {};
    store.set('cooldowns', cooldowns);
    activeModel = null;
  }
  if (before.lang !== settings.lang && recMode === 'wake') { stopRecognition(); resumeWakeListening(); }
  closeSettings();
  updateStatus();
  log('system', 'Settings saved.');
  if (server?.needsCode && settings.accessCode && before.accessCode !== settings.accessCode) checkAccessCode();
  if (settings.groqKey && !settings.groqKey.startsWith('gsk_')) {
    log('system', 'Heads up: Groq keys normally start with "gsk_". Double-check you pasted the right one.');
  }
});

// Ask the server whether the access code is right, and say so in the log
async function checkAccessCode() {
  try {
    const res = await fetch('/api/check-code', { method: 'POST', headers: { 'X-Access-Code': settings.accessCode || '' } });
    log('system', res.ok ? 'Access code accepted. Server link established.' : 'That access code was not accepted. Check it and try again.');
  } catch {
    log('system', 'Could not reach the server to check the access code.');
  }
  updateHud();
}

form.elements.rate.addEventListener('input', updateRangeLabels);
form.elements.pitch.addEventListener('input', updateRangeLabels);
$('closeSettingsBtn').addEventListener('click', closeSettings);
$('settings').addEventListener('click', (e) => { if (e.target === $('settings')) closeSettings(); });

$('testVoiceBtn').addEventListener('click', () => {
  elevenDisabled = false;
  const cfg = { ...settings, ...readForm(), muted: false };
  const who = cfg.address || 'sir';
  speak(`Good day, ${who}. This is how I will sound.`, cfg);
});

$('clearChatBtn').addEventListener('click', () => {
  if (confirm('Clear the conversation? Jarvis will forget the recent chat (saved memories stay).')) {
    clearConversation();
    closeSettings();
  }
});

$('clearMemoryBtn').addEventListener('click', () => {
  if (confirm('Erase everything Jarvis has been asked to remember?')) {
    memory = [];
    store.set('memory', memory);
    updateStatus();
    log('system', 'Memory erased.');
  }
});

/* ---------------------------- Buttons + keyboard ---------------------------- */
function toggleWake() {
  if (!SR) {
    log('system', 'Hands-free mode needs speech recognition, which this browser doesn\'t support. Use Chrome or Edge.');
    return;
  }
  settings.wakeWord = !settings.wakeWord;
  saveSettings();
  updateStatus();
  if (settings.wakeWord) {
    wakeErrors = 0;
    log('system', 'Wake word on. Say "Jarvis" followed by a command, for example "Jarvis, what time is it?"');
    startWakeListening();
  } else {
    if (recMode === 'wake') stopRecognition();
    armedUntil = 0;
    if (state === 'listening') setState('idle');
    log('system', 'Wake word off. Click the mic or press Space to talk.');
  }
}

function toggleMute() {
  settings.muted = !settings.muted;
  if (settings.muted) stopSpeaking();
  saveSettings();
  updateStatus();
}

function isTypingTarget(el) {
  return el && (['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON'].includes(el.tagName) || el.isContentEditable);
}

document.addEventListener('keydown', (e) => {
  if (!booted && e.key === 'Enter' && e.target !== $('activateBtn')) { e.preventDefault(); boot(); return; }
  if (e.key === 'Escape') {
    if (!$('settings').hidden) { closeSettings(); return; }
    stopSpeaking();
    if (recMode === 'command') stopRecognition();
    armedUntil = 0;
    if (state === 'listening') setState('idle');
    $('liveText').textContent = '';
    resumeWakeListening();
    return;
  }
  if (e.code === 'Space' && booted && $('settings').hidden && !isTypingTarget(e.target)) {
    e.preventDefault();
    toggleListen();
  }
});

$('micBtn').addEventListener('click', toggleListen);
$('reactor').addEventListener('click', toggleListen);
$('wakeBtn').addEventListener('click', toggleWake);
$('muteBtn').addEventListener('click', toggleMute);
$('settingsBtn').addEventListener('click', openSettings);
$('chatToggle').addEventListener('click', () => {
  const collapsed = document.body.classList.toggle('chat-collapsed');
  $('chatToggle').textContent = collapsed ? '+' : '−';
  store.set('chatCollapsed', collapsed);
});
$('textForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const value = $('textInput').value;
  $('textInput').value = '';
  handleInput(value);
});
window.addEventListener('online', updateStatus);
window.addEventListener('offline', updateStatus);

/* ---------------------------- Start-up ---------------------------- */
function greeting() {
  const h = new Date().getHours();
  const part = h >= 5 && h < 12 ? 'morning' : h >= 12 && h < 17 ? 'afternoon' : 'evening';
  let g = `Good ${part}, ${addr()}. All systems are online.`;
  if (needsAccessCode()) g += ' This system is private, so please enter your access code in Settings.';
  else g += brainReady() ? ' How can I help?' : ' I still need a free Groq API key to think, so I\'ve opened Settings for you.';
  return g;
}


/* ---------------------------- Modules grid ---------------------------- */
// Each module lights up on the main screen when that part of Jarvis is actually in use
const MODULES = [
  ['STT', () => state === 'listening' || (recMode === 'wake' && !!rec)],
  ['NLP', () => state === 'thinking'],
  ['TTS', () => state === 'speaking'],
  ['WAKE', () => !!settings.wakeWord],
  ['MEM', () => memory.length > 0],
  ['TMR', () => timers.length > 0],
  ['VOX', () => !settings.muted],
  ['NET', () => navigator.onLine],
  ['GROQ', () => brainReady()],
  ['11L', () => cloudVoiceOn()],
  ['TOOL', () => Date.now() - stats.lastTool < 5000],
  ['HUD', () => true],
];
const BUSY_MODULES = { listening: 'STT', thinking: 'NLP', speaking: 'TTS' };

function renderModules(id) {
  const box = $(id);
  if (!box || box.childElementCount) return;
  for (const [code] of MODULES) {
    const d = document.createElement('div');
    d.className = 'mod';
    d.dataset.code = code;
    d.textContent = code;
    box.append(d);
  }
}

function updateModules() {
  const box = $('mainModules');
  if (!box) return;
  [...box.children].forEach((cell, i) => {
    const [code, isOn] = MODULES[i];
    cell.classList.toggle('on', isOn());
    cell.classList.toggle('hot', stats.toolNow ? code === 'TOOL' : BUSY_MODULES[state] === code);
  });
}

// Before activation, random modules flicker on the start screen
function pingBootModules() {
  const box = $('bootModules');
  if (!box || booted || $('activateBtn').disabled) return;
  [...box.children].forEach((c) => c.classList.remove('ping'));
  const cell = box.children[Math.floor(Math.random() * box.children.length)];
  if (cell) cell.classList.add('ping');
}

/* ---------------------------- Start-screen extras ---------------------------- */
// Hardware scan: real details about this computer and browser
function renderBootHw() {
  const ul = $('bootHw');
  if (!ul) return;
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'Unknown';
  const rows = [
    ['Display', `${screen.width}×${screen.height}`],
    ['CPU threads', navigator.hardwareConcurrency || 'N/A'],
    ['Device memory', navigator.deviceMemory ? `${navigator.deviceMemory} GB+` : 'N/A'],
    ['Platform', navigator.userAgentData?.platform || navigator.platform || 'N/A'],
    ['Browser', browser],
    ['Language', navigator.language],
    ['Timezone', Intl.DateTimeFormat().resolvedOptions().timeZone.split('/').pop().replace('_', ' ')],
    ['Voices found', voices.length || '…'],
  ];
  ul.innerHTML = '';
  for (const [k, v] of rows) {
    const li = document.createElement('li');
    const a = document.createElement('span'); a.textContent = k;
    const b = document.createElement('b'); b.textContent = String(v); b.className = 'ok';
    li.append(a, b);
    ul.append(li);
  }
}

// Scrolling "data stream" text on the start screen
const STREAM_TAGS = ['SYNC', 'ACK', 'RX', 'TX', 'HANDSHAKE', 'CHECKSUM', 'BUFFER', 'PING', 'VECTOR', 'CALIBRATE'];
function pushStream(realText) {
  const box = booted ? $('mainStream') : $('bootStream');
  if (!box || !box.offsetParent) return;
  const hex = () => Math.floor(Math.random() * 0xffff).toString(16).toUpperCase().padStart(4, '0');
  const tag = STREAM_TAGS[Math.floor(Math.random() * STREAM_TAGS.length)];
  const line = document.createElement('div');
  const r = Math.random();
  line.className = realText ? 'hl' : r < 0.12 ? 'hl' : r < 0.3 ? 'ok' : '';
  line.textContent = realText ? `${hex()} >> ${realText}` : `${hex()} ${hex()} ${hex()}  ${tag}${r < 0.3 ? ' · OK' : ''}`;
  box.append(line);
  while (box.childElementCount > 24) box.firstElementChild.remove();
}

// Small live charts: oscilloscope, spectrum bars, telemetry line
function drawViz(t) {
  const col = scene.color;
  document.querySelectorAll('#boot canvas.viz').forEach((c) => {
    if (!c.clientWidth) return;
    const { ctx, w, h } = fitCanvas(c);
    ctx.clearRect(0, 0, w, h);
    // faint grid
    ctx.strokeStyle = rgba(col, 0.08);
    ctx.beginPath();
    for (let x = 0; x <= w; x += 20) { ctx.moveTo(x, 0); ctx.lineTo(x, h); }
    for (let y = 0; y <= h; y += 14) { ctx.moveTo(0, y); ctx.lineTo(w, y); }
    ctx.stroke();
    const type = c.dataset.viz;
    if (type === 'osc') {
      [[col, 0.9, 1], [ORANGE, 0.7, 0.55]].forEach(([c2, a, amp], k) => {
        ctx.strokeStyle = rgba(c2, a);
        ctx.lineWidth = k ? 1 : 1.5;
        ctx.beginPath();
        for (let x = 0; x <= w; x += 2) {
          const p = x / w;
          const y = h / 2 + Math.sin(p * 18 + t / (k ? 260 : 180)) * h * 0.28 * amp * Math.sin(p * Math.PI)
                          + Math.sin(p * 61 - t / 90) * h * 0.06 * amp;
          x ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
        }
        ctx.stroke();
      });
    } else if (type === 'spectrum') {
      const n = 56, bw = w / n;
      for (let i = 0; i < n; i++) {
        const v = 0.15 + 0.55 * Math.abs(Math.sin(i * 0.45 + t / 400) * Math.cos(i * 0.17 - t / 650)) + 0.15 * Math.random();
        const bh = v * h;
        ctx.fillStyle = i % 9 === 4 ? rgba(ORANGE, 0.85) : rgba(col, 0.3 + v * 0.6);
        ctx.fillRect(i * bw, h - bh, bw - 2, bh);
      }
    } else if (type === 'line') {
      ctx.strokeStyle = rgba(col, 0.9);
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let x = 0; x <= w; x += 3) {
        const k = (x + t / 25) / 40;
        const y = h * 0.55 - (Math.sin(k) * 0.22 + Math.sin(k * 2.7) * 0.1 + Math.sin(k * 0.6) * 0.12) * h;
        x ? ctx.lineTo(x, y) : ctx.moveTo(x, y);
      }
      ctx.stroke();
      ctx.fillStyle = rgba(ORANGE, 0.9);
      [0.3, 0.62, 0.86].forEach((f) => {
        const x = w * f, k = (x + t / 25) / 40;
        const y = h * 0.55 - (Math.sin(k) * 0.22 + Math.sin(k * 2.7) * 0.1 + Math.sin(k * 0.6) * 0.12) * h;
        ctx.fillRect(x - 2.5, y - 2.5, 5, 5);
      });
    }
  });
}


/* ====================================================================
   LIVE HUD — fills every panel with real data from this browser session
   ==================================================================== */
function fmtUptime(ms) {
  const sec = Math.floor(ms / 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(sec / 3600))}:${pad(Math.floor((sec % 3600) / 60))}:${pad(sec % 60)}`;
}
const setText = (id, text) => { const el = $(id); if (el && el.textContent !== String(text)) el.textContent = String(text); };
const setWidth = (id, frac) => { const el = $(id); if (el) el.style.width = `${Math.max(2, Math.min(100, frac * 100)).toFixed(1)}%`; };

// Start screen: pre-flight diagnostics built from the real configuration
function renderBootReady() {
  const box = $('bootReady');
  if (box) {
    const rows = [
      ['Core architecture', 'READY', 1, true],
      ['Voice input', SR ? 'READY' : 'UNSUPPORTED', SR ? 1 : 0.2, !!SR],
      ['Voice output', cloudVoiceOn() ? 'ELEVENLABS' : 'BROWSER', 1, true],
      ['Neural link', settings.groqKey ? 'LINKED' : server?.groq ? (needsAccessCode() ? 'CODE REQUIRED' : 'SERVER LINK') : 'CONFIG REQUIRED',
        brainReady() && !needsAccessCode() ? 1 : 0.18, brainReady() && !needsAccessCode()],
      ['Memory banks', `${memory.length} ${memory.length === 1 ? 'FACT' : 'FACTS'}`, Math.max(0.12, Math.min(1, memory.length / 10)), true],
    ];
    box.innerHTML = '';
    for (const [label, status, frac, ok] of rows) {
      const row = document.createElement('div');
      row.className = 'readiness-row' + (ok ? '' : ' waiting');
      const dot = document.createElement('i'); dot.className = 'ready-dot' + (ok ? '' : ' orange');
      const name = document.createElement('span'); name.textContent = label.toUpperCase();
      const st = document.createElement('b'); st.textContent = status;
      const pct = document.createElement('em'); pct.textContent = ok ? `${Math.round(frac * 100)}%` : '—';
      row.append(dot, name, st, pct);
      const track = document.createElement('div');
      track.className = 'readiness-track' + (ok ? '' : ' waiting');
      const fill = document.createElement('i'); fill.style.width = `${frac * 100}%`;
      track.append(fill);
      box.append(row, track);
    }
  }
  const h = new Date().getHours();
  const part = h >= 5 && h < 12 ? 'morning' : h >= 12 && h < 17 ? 'afternoon' : 'evening';
  setText('bootGreeting', `Good ${part}, ${settings.userName || 'operator'}.`);
  setText('bootOperator', settings.userName || 'GUEST');
  setText('bootChannel', location.protocol === 'https:' ? 'ENCRYPTED' : 'LOCAL');
  if ($('bootLog') && !$('bootLog').childElementCount) {
    ['Orbital interface loaded.', 'Awaiting operator authorization…'].forEach((t) => {
      const d = document.createElement('div'); d.textContent = '> ' + t; $('bootLog').append(d);
    });
  }
}

// Text that depends only on Jarvis's state (updated instantly on every state change)
const STATE_WORDS = {
  idle: ['STANDBY', 'AWAITING COMMAND', 'TRACKING ACTIVE', 'ONLINE', 'STANDBY / READY'],
  listening: ['LISTENING', 'RECEIVING AUDIO', 'VOICE CAPTURE', 'LISTENING', 'MIC OPEN'],
  thinking: ['PROCESSING', 'NEURAL LINK BUSY', 'COMPUTING RESPONSE', 'THINKING', 'GROQ / RUNNING'],
  speaking: ['SPEAKING', 'TRANSMITTING VOICE', 'VOICE OUTPUT', 'SPEAKING', 'AUDIO OUT'],
};
function updateStateText() {
  const w = STATE_WORDS[state] || STATE_WORDS.idle;
  setText('topState', stats.toolNow ? 'EXECUTING' : w[0]);
  setText('dockState', stats.toolNow ? `TOOL · ${stats.toolNow}` : w[1]);
  setText('orbitalStatus', stats.toolNow ? `EXECUTING · ${stats.toolNow}` : w[2]);
  setText('coreState', w[3]);
  setText('coreSub', w[4]);
  setText('navState', w[0]);
  renderModes();
}

// "Operating modes" list: which parts of Jarvis are active right now
function renderModes() {
  const box = $('modeList');
  if (!box || !box.offsetParent) return;
  const modes = [
    ['LISTEN', state === 'listening', true],
    ['THINK', state === 'thinking' && !stats.toolNow, true],
    ['AGENT TOOLS', !!stats.toolNow, true],
    ['DESKTOP', desktopOn()],
    ['SPEAK', state === 'speaking', true],
    ['WAKE WORD', !!settings.wakeWord],
    ['VOICE OUT', !settings.muted],
    ['ELEVENLABS', cloudVoiceOn()],
    ['MEMORY', memory.length > 0],
    ['TIMERS', timers.length > 0],
    ['NETWORK', navigator.onLine],
  ];
  if (box.childElementCount !== modes.length) {
    box.innerHTML = '';
    for (const [name] of modes) {
      const row = document.createElement('div');
      const a = document.createElement('span'); a.textContent = name;
      const b = document.createElement('b');
      row.append(a, b);
      box.append(row);
    }
  }
  modes.forEach(([, on, busy], i) => {
    const row = box.children[i];
    row.className = on ? (busy ? 'on hot' : 'on') : '';
    row.lastChild.textContent = on ? (busy ? 'ACTIVE' : 'ON') : 'STANDBY';
    row.style.display = '';
  });
  // hide rows that don't fit, instead of cutting one in half
  for (const row of box.children) {
    if (row.offsetTop - box.offsetTop + row.offsetHeight > box.clientHeight) row.style.display = 'none';
  }
}

// Everything else, refreshed twice a second
function updateHud() {
  const now = Date.now();
  const d = new Date();
  const available = CONFIG.models.filter((m) => !(cooldowns[m] > now)).length;
  const calls = usage.day === todayKey() ? usage.calls : 0;
  const lastLat = stats.latencies[stats.latencies.length - 1];
  const voiceName = settings.muted ? 'MUTED' : cloudVoiceOn() ? 'ELEVENLABS' : 'BROWSER';
  const model = activeModel ? shortModel(activeModel) : brainReady() ? 'READY' : 'NO KEY';

  // Top bar + planetary scan (time zone, UTC offset, connection, day cycle)
  setText('topNet', navigator.onLine ? 'ONLINE' : 'OFFLINE');
  setText('topChannel', desktopOn() ? 'DESKTOP · PC' : server ? (location.protocol === 'https:' ? 'SERVER · TLS' : 'SERVER') : location.protocol === 'https:' ? 'ENCRYPTED' : 'LOCAL');
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'LOCAL';
  const off = -d.getTimezoneOffset();
  const offTxt = `UTC ${off >= 0 ? '+' : '−'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}:${String(Math.abs(off) % 60).padStart(2, '0')}`;
  setText('geoZone', `TZ ${tz.toUpperCase()}`);
  setText('geoOffset', offTxt);
  const conn = navigator.connection;
  setText('geoLink', `LINK ${conn?.effectiveType ? conn.effectiveType.toUpperCase() : navigator.onLine ? 'ONLINE' : 'OFFLINE'}`);
  const dayFrac = (d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds()) / 86400;
  setText('geoSun', d.getHours() >= 6 && d.getHours() < 18 ? 'DAYLIGHT SIDE' : 'NIGHT SIDE');
  setWidth('dayMeter', dayFrac);
  setText('dayPct', `${(dayFrac * 100).toFixed(1)}%`);

  // Diagnostics: real problems only
  const issues = [];
  if (!brainReady()) issues.push('NO API KEY');
  if (needsAccessCode()) issues.push('ACCESS CODE NEEDED');
  if (!navigator.onLine) issues.push('OFFLINE');
  if (!SR) issues.push('NO MIC SUPPORT');
  if (brainReady() && !available) issues.push('AI LIMIT HIT');
  if (elevenDisabled) issues.push('VOICE FALLBACK');
  const diag = $('diagIcon');
  if (diag) diag.classList.toggle('alert', issues.length > 0);
  setText('diagSymbol', issues.length ? '!' : '✓');
  setText('diagState', issues.length ? `${issues.length} WARNING${issues.length > 1 ? 'S' : ''}` : 'ALL SYSTEMS');
  setText('diagSub', issues.length ? issues[0] : 'SELF CHECK / READY');

  // Telemetry bars: frame rate, JS memory, network downlink, battery
  setText('tmFps', stats.fps ? `${stats.fps}` : '—');
  setWidth('tmFpsBar', stats.fps / 60);
  const mem = performance.memory;
  if (mem) {
    setText('tmHeap', `${Math.round(mem.usedJSHeapSize / 1048576)} MB`);
    setWidth('tmHeapBar', mem.usedJSHeapSize / mem.jsHeapSizeLimit * 8);
  } else setText('tmHeap', 'N/A');
  if (conn?.downlink) { setText('tmNet', `${conn.downlink} MB/S`); setWidth('tmNetBar', conn.downlink / 10); }
  else { setText('tmNet', navigator.onLine ? 'ONLINE' : 'OFF'); setWidth('tmNetBar', navigator.onLine ? 1 : 0); }
  if (stats.battery) { setText('tmBat', `${Math.round(stats.battery.level * 100)}%${stats.battery.charging ? '+' : ''}`); setWidth('tmBatBar', stats.battery.level); }
  else setText('tmBat', 'N/A');

  // Module cards
  setText('modBrain', model.toUpperCase());
  setText('modLatency', lastLat ? `${lastLat}ms` : '—');
  setText('modCalls', calls);
  setText('modLinks', `${available}/${CONFIG.models.length}`);
  setText('modVoice', voiceName);
  setText('modWords', stats.spoken);
  setText('modRate', Number(settings.rate || 1).toFixed(2));
  setText('modOut', settings.muted ? 'OFF' : 'ON');
  setText('modMemory', `${memory.length} ${memory.length === 1 ? 'FACT' : 'FACTS'}`);
  setText('modMsgs', history.length);
  setText('modTimers', timers.length);
  setText('modLocal', stats.local);
  setText('latLast', lastLat ? `${lastLat} MS` : '— MS');

  // Navigation side panel
  setText('navInput', !SR ? 'TEXT ONLY' : settings.wakeWord ? 'WAKE WORD' : 'PUSH TO TALK');
  setText('navOutput', voiceName);

  // Orbital view: satellites + bottom readouts + coordinates from the clock
  setText('satBrain', `BRAIN · ${model.toUpperCase()}`);
  setText('satVoice', `VOICE · ${voiceName}`);
  setText('satMem', `MEM · ${memory.length} · TMR ${timers.length}`);
  setText('obModel', model);
  setText('obLatency', lastLat ? `${lastLat} MS` : '—');
  setText('obMic', !SR ? 'N/A' : state === 'listening' ? 'LIVE' : settings.wakeWord ? 'WAKE' : 'READY');
  setText('obUplink', navigator.onLine ? 'ONLINE' : 'OFFLINE');
  const deg = (v) => `${String(Math.floor(v)).padStart(2, '0')}° ${String(Math.floor((v % 1) * 60)).padStart(2, '0')}'`;
  setText('coordA', `AZ ${deg(dayFrac * 360)} · EL ${deg(Math.abs(Math.sin(dayFrac * Math.PI * 2)) * 90)}`);
  setText('coordB', `SWEEP ${state === 'thinking' ? '1.8' : state === 'listening' ? '5.0' : '12.0'}S`);

  // Big-screen status column
  setText('rightCalls', String(calls).padStart(4, '0'));
  setText('rightSector', `SECTOR ${String(d.getHours()).padStart(2, '0')}.${String(d.getMinutes()).padStart(2, '0')}.${tz.split('/').pop().toUpperCase().slice(0, 6)}`);
  setText('rightWords', stats.spoken);
  setText('rightLocal', stats.local);
  setText('rightTools', stats.tools);
  renderModes();
}

// Bars in the big-screen status column follow the voice level
function updateAuxBars(t) {
  const bars = $('auxBars');
  if (!bars || !bars.offsetParent) return;
  [...bars.children].forEach((b, i) => {
    const v = 0.15 + orbFx.level * 0.7 * Math.abs(Math.sin(t / 160 + i)) + 0.12 * Math.abs(Math.sin(t / 900 + i * 1.7));
    b.style.height = `${Math.min(100, v * 100)}%`;
  });
}

// V-365 activity trace: shows when Jarvis was listening / thinking / speaking
function drawActivity() {
  const c = $('activity');
  if (!c || !c.clientWidth) return;
  const { ctx, w, h } = fitCanvas(c);
  ctx.clearRect(0, 0, w, h);
  const a = stats.activity, n = a.length, step = w / (n - 1);
  ctx.beginPath();
  a.forEach((v, i) => { const x = i * step, y = h - 4 - v * (h - 10); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  ctx.strokeStyle = 'rgba(255,139,50,0.9)';
  ctx.lineWidth = 1.4;
  ctx.stroke();
  ctx.lineTo(w, h); ctx.lineTo(0, h); ctx.closePath();
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, 'rgba(255,139,50,0.25)'); g.addColorStop(1, 'rgba(255,139,50,0)');
  ctx.fillStyle = g; ctx.fill();
  ctx.font = '10px "Share Tech Mono", monospace';
  ctx.fillStyle = 'rgba(109,156,161,0.8)';
  ctx.fillText('THINK', 4, h - 4 - 0.85 * (h - 10) + 3);
  ctx.fillText('IDLE', 4, h - 6);
}

// Response-time sparkline (real Groq latency per answer)
function drawLatency() {
  const c = $('latencyChart');
  if (!c || !c.clientWidth) return;
  const { ctx, w, h } = fitCanvas(c);
  ctx.clearRect(0, 0, w, h);
  const L = stats.latencies.slice(-12);
  ctx.font = '10px "Share Tech Mono", monospace';
  if (!L.length) {
    ctx.strokeStyle = 'rgba(82,230,239,0.25)'; ctx.setLineDash([3, 4]);
    ctx.beginPath(); ctx.moveTo(6, h / 2); ctx.lineTo(w - 6, h / 2); ctx.stroke(); ctx.setLineDash([]);
    ctx.fillStyle = 'rgba(109,156,161,0.9)'; ctx.fillText('AWAITING FIRST QUERY', 8, h / 2 - 6);
    return;
  }
  const max = Math.max(800, ...L) * 1.15;
  const x = (i) => 8 + (i / Math.max(1, L.length - 1)) * (w - 16);
  const y = (v) => h - 6 - (v / max) * (h - 12);
  ctx.strokeStyle = 'rgba(82,230,239,0.95)'; ctx.lineWidth = 1.5;
  ctx.beginPath(); L.forEach((v, i) => (i ? ctx.lineTo(x(i), y(v)) : ctx.moveTo(x(i), y(v)))); ctx.stroke();
  L.forEach((v, i) => {
    const last = i === L.length - 1;
    ctx.fillStyle = last ? '#52e6ef' : 'rgba(255,139,50,0.95)';
    ctx.beginPath(); ctx.arc(x(i), y(v), last ? 3.5 : 2.5, 0, Math.PI * 2); ctx.fill();
  });
  ctx.fillStyle = 'rgba(109,156,161,0.9)';
  ctx.fillText(`AVG ${Math.round(L.reduce((a, b) => a + b, 0) / L.length)}MS`, 6, 11);
}

// Small spectrum in the telemetry panel (follows Jarvis's voice level)
function drawSpectrum(t) {
  const c = $('spectrum');
  if (!c || !c.clientWidth) return;
  const { ctx, w, h } = fitCanvas(c);
  ctx.clearRect(0, 0, w, h);
  const n = 40, bw = w / n;
  for (let i = 0; i < n; i++) {
    const v = 0.12 + orbFx.level * 0.8 * Math.abs(Math.sin(i * 0.5 + t / 140)) + 0.1 * Math.abs(Math.sin(i * 1.3 + t / 700));
    const bh = Math.max(2, Math.min(1, v) * h);
    ctx.fillStyle = i % 8 === 3 ? 'rgba(255,139,50,0.8)' : `rgba(82,230,239,${0.25 + Math.min(1, v) * 0.6})`;
    ctx.fillRect(i * bw, h - bh, bw - 2, bh);
  }
  updateAuxBars(t);
}

// Session panel on the start-up screen (all real data)
function renderBootInfo() {
  const ul = $('bootInfo');
  if (!ul) return;
  const rows = [
    ['User', settings.userName || 'Guest', 'ok'],
    ['Address', addr(), 'ok'],
    ['Brain', settings.groqKey ? 'Groq linked' : server?.groq ? 'Server key' : 'Key needed', brainReady() ? 'ok' : 'warn'],
    ['Voice', cloudVoiceOn() ? 'ElevenLabs' : 'Browser', 'ok'],
    ['Memory', `${memory.length} ${memory.length === 1 ? 'fact' : 'facts'}`, 'ok'],
    ['Last session', history.length ? `${history.length} messages` : 'New', 'ok'],
    ['Ears', SR ? 'Ready' : 'Text only', SR ? 'ok' : 'warn'],
  ];
  ul.innerHTML = '';
  for (const [k, v, cls] of rows) {
    const li = document.createElement('li');
    const a = document.createElement('span'); a.textContent = k;
    const b = document.createElement('b'); b.textContent = v; b.className = cls;
    li.append(a, b);
    ul.append(li);
  }
}

async function boot() {
  const btn = $('activateBtn');
  if (btn.disabled || booted) return;
  btn.disabled = true;
  await serverCheck;
  const label = $('activateLabel') || btn.querySelector('span');
  label.textContent = 'INITIALISING…';
  if ($('activateSmall')) $('activateSmall').textContent = 'RUNNING DIAGNOSTICS';
  if ($('bootMode')) $('bootMode').textContent = 'BOOTING';
  if ($('bootCaption')) $('bootCaption').innerHTML = '<i></i> SEQUENCE IN PROGRESS';
  unlockAudio();
  $('bootLog').innerHTML = '';
  $('bootAwait').textContent = 'Running diagnostics…';
  const checks = [
    ['Core systems', 'OK', 'ok'],
    ['Voice synthesis', cloudVoiceOn() ? 'ElevenLabs' : 'OK', 'ok'],
    ['Microphone', SR ? 'OK' : 'Text only', SR ? 'ok' : 'warn'],
    ['Neural link', settings.groqKey ? 'Linked' : server?.groq ? (needsAccessCode() ? 'Code needed' : 'Server') : 'Key needed',
      brainReady() && !needsAccessCode() ? 'ok' : 'warn'],
    ['Memory banks', `${memory.length} loaded`, 'ok'],
  ];
  for (let i = 0; i < checks.length; i++) {
    const [label, status, cls] = checks[i];
    const row = document.createElement('div');
    row.className = 'boot-line';
    const a = document.createElement('span'); a.textContent = label;
    const b = document.createElement('b'); b.textContent = status; b.className = cls;
    row.append(a, b);
    $('bootLog').append(row);
    $('bootBar').style.width = `${((i + 1) / checks.length) * 100}%`;
    const mods = [...($('bootModules')?.children || [])];
    mods.forEach((m, j) => {
      m.classList.remove('ping');
      if (j < Math.ceil(((i + 1) / checks.length) * mods.length)) m.classList.add('on');
    });
    beep(1200, 0.03, 'square', 0.02);
    await sleep(280);
  }
  $('bootAwait').textContent = 'Access granted';
  $('bootAwait').classList.add('granted');
  label.textContent = 'SYSTEMS ONLINE';
  if ($('activateSmall')) $('activateSmall').textContent = 'WELCOME BACK';
  if ($('bootMode')) $('bootMode').textContent = 'ONLINE';
  if ($('bootCaption')) $('bootCaption').innerHTML = '<i></i> ALL SYSTEMS NOMINAL';
  beep(880, 0.08); setTimeout(() => beep(1320, 0.12), 90);
  await sleep(650);
  $('boot').classList.add('fade');
  setTimeout(() => $('boot').classList.add('hidden'), 800);
  booted = true;

  if (location.protocol === 'file:') {
    log('system', 'Tip: you opened Jarvis as a file. If the mic doesn\'t work, run it with VS Code\'s Live Server extension instead (see README).');
  }
  const g = greeting();
  log('jarvis', g);
  if (!brainReady() || needsAccessCode()) setTimeout(openSettings, 600);
  await speak(g);
  if (settings.wakeWord) startWakeListening();
}

function init() {
  setState('idle');
  tick();
  setInterval(tick, 1000);
  setInterval(updateStatus, 30000); // refresh model availability as cooldowns expire
  if ('speechSynthesis' in window) {
    loadVoices();
    speechSynthesis.addEventListener?.('voiceschanged', loadVoices);
  }
  if (navigator.getBattery) {
    navigator.getBattery().then((b) => {
      const show = () => {
        stats.battery = { level: b.level, charging: b.charging };
        setStat('stPower', `${Math.round(b.level * 100)}%${b.charging ? ' · charging' : ''}`, b.level < 0.2 && !b.charging ? 'warn' : 'ok');
      };
      show();
      b.addEventListener('levelchange', show);
      b.addEventListener('chargingchange', show);
    }).catch(() => setStat('stPower', 'N/A'));
  } else {
    setStat('stPower', 'N/A');
  }
  if (window.matchMedia('(max-width: 860px)').matches) $('textInput').placeholder = 'Type a command…';
  if (store.get('chatCollapsed', false)) {
    document.body.classList.add('chat-collapsed');
    $('chatToggle').textContent = '+';
  }
  requestAnimationFrame(orbLoop);
  renderModules('bootModules');
  renderModules('mainModules');
  renderBootHw();
  renderBootReady();
  serverCheck = detectServer();
  setInterval(pushStream, 160);
  setInterval(updateHud, 500);
  renderHistory();
  renderBootInfo();
  updateStatus();
  updateHud();
  updateStateText();
  $('activateBtn').addEventListener('click', boot);
  $('activateBtn').focus();
}

init();
