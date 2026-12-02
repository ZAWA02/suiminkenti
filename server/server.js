// 枕センサ見守りシステム:Mac側のサーバー
//
// - Arduino と WebSocket(/arduino)でつながり、センサの値と状態を受け取る
// - 家族のスマホ(ブラウザ)と WebSocket(/ui)でつながり、状態を送る・返事を受け取る
// - センサの値・出来事・初期設定を data/ に保存する
//
// 起動: npm start  →  スマホのブラウザで http://<MacのIPアドレス>:3000 を開く

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- 設定(初期設定の結果もここに入る) ----------

const DEFAULT_CONFIG = {
  upThreshold: 150,     // 3つのセンサの合計がこれより小さいと「頭が乗っていない」
  upHoldMs: 3000,       // その状態が何ミリ秒続いたら「起き上がり」とするか
  noReplyMs: 60000,     // 返事がないまま何ミリ秒たったら LED を赤にするか
  calib: {},            // 初期設定で記録した値 { empty: {l,c,r}, supine: {...}, left: {...}, right: {...} }
};

function loadConfig() {
  try {
    return { ...DEFAULT_CONFIG, ...JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}
function saveConfig() {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));
}
let config = loadConfig();

// ---------- 今の状態 ----------

const live = {
  arduinoConnected: false,
  values: null,        // { l, c, r }
  state: null,         // 'SUPINE' | 'SIDE_L' | 'SIDE_R' | 'UP'
  updatedAt: null,
};

// 起き上がりへの対応状況
// none: ふだん / waiting: 起き上がった・返事待ち / coming: 「今行くよ」 / noreply: しばらく返事がない
const alert = { status: 'none', since: null, upAt: null };

// 初期設定の間は見守りを止める(頭を外しても家族に知らせない)
let setupMode = false;
let noReplyTimer = null;

// 初期設定で値を集めている最中の情報
let calibRun = null; // { step, samples: [], endsAt }

// ---------- 記録 ----------

function dateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function logSensor(v, state) {
  const file = path.join(DATA_DIR, `sensor-${dateKey()}.csv`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, 'time,left,center,right,sum,state\n');
  fs.appendFileSync(file, `${new Date().toISOString()},${v.l},${v.c},${v.r},${v.l + v.c + v.r},${state}\n`);
}

function logEvent(type, extra = {}) {
  const ev = { time: new Date().toISOString(), type, ...extra };
  fs.appendFileSync(EVENTS_FILE, JSON.stringify(ev) + '\n');
  return ev;
}

function readEvents() {
  if (!fs.existsSync(EVENTS_FILE)) return [];
  return fs.readFileSync(EVENTS_FILE, 'utf8')
    .split('\n').filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

// 「夜」は 18:00 から次の日の 18:00 までとする
function nightRange(offsetNights = 0) {
  const now = new Date();
  const start = new Date(now);
  start.setHours(18, 0, 0, 0);
  if (now < start) start.setDate(start.getDate() - 1);
  start.setDate(start.getDate() - offsetNights);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
}

function nightSummary(offsetNights = 0) {
  const { start, end } = nightRange(offsetNights);
  const events = readEvents().filter((e) => {
    const t = new Date(e.time);
    return t >= start && t < end;
  });
  const ups = [];
  for (const e of events) {
    if (e.type === 'up') ups.push({ time: e.time, replyAt: null, doneAt: null, noReply: false });
    const last = ups[ups.length - 1];
    if (!last) continue;
    if (e.type === 'coming' && !last.replyAt) last.replyAt = e.time;
    if (e.type === 'noreply') last.noReply = true;
    if (e.type === 'done' && !last.doneAt) last.doneAt = e.time;
  }
  return {
    start: start.toISOString(),
    end: end.toISOString(),
    turns: events.filter((e) => e.type === 'turn').length,
    ups,
  };
}

// ---------- WebSocket ----------

const uiClients = new Set();
let arduinoSocket = null;

function broadcast(msg) {
  const text = JSON.stringify(msg);
  for (const ws of uiClients) if (ws.readyState === 1) ws.send(text);
}

function snapshot() {
  return {
    type: 'snapshot',
    live,
    alert,
    config: { upThreshold: config.upThreshold, upHoldMs: config.upHoldMs, noReplyMs: config.noReplyMs, calib: config.calib },
    calibrating: calibRun ? { step: calibRun.step, endsAt: calibRun.endsAt } : null,
    setupMode,
  };
}

function sendToArduino(line) {
  if (arduinoSocket && arduinoSocket.readyState === 1) arduinoSocket.send(line);
}

function sendConfigToArduino() {
  sendToArduino(`CFG,${config.upThreshold},${config.upHoldMs}`);
}

function ledForAlert() {
  return { none: 'OFF', waiting: 'BLINK', coming: 'GREEN', noreply: 'RED' }[alert.status];
}

function setAlert(status) {
  alert.status = status;
  alert.since = new Date().toISOString();
  if (status === 'waiting') alert.upAt = alert.since;
  if (status === 'none') alert.upAt = null;

  clearTimeout(noReplyTimer);
  if (status === 'waiting') {
    noReplyTimer = setTimeout(() => {
      if (alert.status !== 'waiting') return;
      logEvent('noreply');
      setAlert('noreply');
    }, config.noReplyMs);
  }
  sendToArduino(`LED,${ledForAlert()}`);
  broadcast({ type: 'alert', alert });
}

// Arduino からの1行を処理する
//   V,<左>,<中央>,<右>,<状態>   … 0.2秒ごとの値
//   E,UP                       … 起き上がった
//   E,BACK                     … 頭が枕に戻った
//   E,TURN,<前の状態>,<後の状態> … 寝返り
//   HELLO                      … つながった
function handleArduinoLine(line) {
  const parts = line.trim().split(',');
  const kind = parts[0];

  if (kind === 'HELLO') {
    sendConfigToArduino();
    sendToArduino(`LED,${ledForAlert()}`);
    return;
  }

  if (kind === 'V' && parts.length >= 5) {
    const v = { l: Number(parts[1]), c: Number(parts[2]), r: Number(parts[3]) };
    if ([v.l, v.c, v.r].some(Number.isNaN)) return;
    live.values = v;
    live.state = parts[4];
    live.updatedAt = new Date().toISOString();
    logSensor(v, live.state);
    if (calibRun) calibRun.samples.push(v);
    broadcast({ type: 'live', live });
    return;
  }

  if (kind === 'E') {
    const what = parts[1];
    if (what === 'UP') {
      if (setupMode) {
        // Arduino は自分で黄色の点滅にするので、元の表示に戻す
        logEvent('up-setup');
        sendToArduino(`LED,${ledForAlert()}`);
        return;
      }
      logEvent('up');
      // すでに対応中なら上書きしない(家族が向かっている間にまた起き上がった など)
      if (alert.status === 'none') setAlert('waiting');
      broadcast({ type: 'event', event: 'up' });
    } else if (what === 'BACK') {
      logEvent('back');
      broadcast({ type: 'event', event: 'back' });
    } else if (what === 'TURN') {
      logEvent('turn', { from: parts[2], to: parts[3] });
      broadcast({ type: 'event', event: 'turn' });
    }
  }
}

// スマホからのメッセージを処理する
function handleUiMessage(msg) {
  switch (msg.type) {
    case 'coming': // 今行くよ
      if (alert.status === 'waiting' || alert.status === 'noreply') {
        logEvent('coming');
        setAlert('coming');
      }
      break;
    case 'done': // 対応完了
      if (alert.status !== 'none') {
        logEvent('done');
        setAlert('none');
      }
      break;
    case 'setup-mode':
      setupMode = !!msg.on;
      logEvent(setupMode ? 'setup-start' : 'setup-end');
      broadcast(snapshot());
      break;
    case 'calib':
      if (setupMode) startCalibration(msg.step);
      break;
    case 'settings':
      if (Number.isFinite(msg.upThreshold)) config.upThreshold = Math.round(msg.upThreshold);
      if (Number.isFinite(msg.upHoldMs)) config.upHoldMs = Math.round(msg.upHoldMs);
      if (Number.isFinite(msg.noReplyMs)) config.noReplyMs = Math.round(msg.noReplyMs);
      saveConfig();
      sendConfigToArduino();
      broadcast(snapshot());
      break;
    case 'test-up': // 動作確認用:起き上がったことにする
      handleArduinoLine('E,UP');
      break;
  }
}

// ---------- 初期設定(キャリブレーション) ----------

const CALIB_STEPS = ['empty', 'supine', 'left', 'right'];
const CALIB_MS = 5000;

function startCalibration(step) {
  if (!CALIB_STEPS.includes(step) || calibRun) return;
  calibRun = { step, samples: [], endsAt: Date.now() + CALIB_MS };
  broadcast(snapshot());
  setTimeout(finishCalibration, CALIB_MS);
}

function finishCalibration() {
  const run = calibRun;
  calibRun = null;
  if (!run || run.samples.length === 0) {
    broadcast({ type: 'calib-result', ok: false, step: run?.step, reason: 'センサの値が届いていません。Arduinoがつながっているか確認してください。' });
    broadcast(snapshot());
    return;
  }
  const avg = (k) => Math.round(run.samples.reduce((s, v) => s + v[k], 0) / run.samples.length);
  config.calib[run.step] = { l: avg('l'), c: avg('c'), r: avg('r'), at: new Date().toISOString() };

  // 「何も乗せない」と「あお向け」の両方があれば、起き上がりの基準を決める
  // 合計の値で、何も乗せないときから あお向けまでの 30% の位置を基準にする
  const { empty, supine } = config.calib;
  if (empty && supine) {
    const e = empty.l + empty.c + empty.r;
    const s = supine.l + supine.c + supine.r;
    if (s > e) config.upThreshold = Math.round(e + (s - e) * 0.3);
  }
  saveConfig();
  sendConfigToArduino();
  logEvent('calib', { step: run.step, value: config.calib[run.step] });
  broadcast({ type: 'calib-result', ok: true, step: run.step, value: config.calib[run.step], upThreshold: config.upThreshold });
  broadcast(snapshot());
}

// ---------- HTTP ----------

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/api/night') {
    const offset = Math.max(0, Math.min(30, Number(url.searchParams.get('offset') || 0)));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(nightSummary(offset)));
    return;
  }

  let file = path.normalize(path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, body) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(body);
  });
});

const wssArduino = new WebSocketServer({ noServer: true });
const wssUi = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/arduino') wssArduino.handleUpgrade(req, socket, head, (ws) => wssArduino.emit('connection', ws));
  else if (pathname === '/ui') wssUi.handleUpgrade(req, socket, head, (ws) => wssUi.emit('connection', ws));
  else socket.destroy();
});

wssArduino.on('connection', (ws) => {
  if (arduinoSocket) arduinoSocket.terminate();
  arduinoSocket = ws;
  live.arduinoConnected = true;
  console.log('[arduino] つながりました');
  broadcast(snapshot());
  sendConfigToArduino();
  sendToArduino(`LED,${ledForAlert()}`);

  ws.on('message', (data) => {
    for (const line of data.toString().split('\n')) if (line.trim()) handleArduinoLine(line);
  });
  ws.on('close', () => {
    if (arduinoSocket !== ws) return;
    arduinoSocket = null;
    live.arduinoConnected = false;
    console.log('[arduino] 切れました');
    broadcast(snapshot());
  });
});

wssUi.on('connection', (ws) => {
  uiClients.add(ws);
  ws.send(JSON.stringify(snapshot()));
  ws.on('message', (data) => {
    try { handleUiMessage(JSON.parse(data.toString())); } catch { /* 壊れたメッセージは無視 */ }
  });
  ws.on('close', () => uiClients.delete(ws));
});

// 届かなくなった接続を見つけて閉じる
setInterval(() => {
  for (const wss of [wssArduino, wssUi]) {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 10000);
for (const wss of [wssArduino, wssUi]) wss.on('connection', (ws) => { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); });

server.listen(PORT, () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`サーバーを起動しました(ポート ${PORT})`);
  console.log(`  このMac:   http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  スマホから: http://${ip}:${PORT}   (Arduinoの SERVER_IP は ${ip})`);
});
