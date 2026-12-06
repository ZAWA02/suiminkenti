// =====================================================================
// 枕センサ見守りシステム:Mac で動かすサーバー
// =====================================================================
//
// このサーバーがすること
//   - Arduino と WebSocket(/arduino)でつながり、センサの値・状態・出来事を受け取る
//   - 家族のスマホのブラウザと WebSocket(/ui)でつながり、状態を送る・返事を受け取る
//   - 家族の返事に合わせて、Arduino に枕元のLEDの表示を指示する
//   - センサの値・出来事・初期設定を data/ フォルダに保存する
//
// 起動: npm start → スマホのブラウザで http://<MacのIPアドレス>:3000 を開く
//
// ファイルの中の並び
//   1. 設定            … 起き上がりの基準・返事を待つ時間など
//   2. 今の状態        … 最新の値、起き上がりへの対応状況
//   3. 記録            … CSV・出来事の保存と、夜ごとの集計
//   4. LED と返事      … 対応状況 → LED の対応表、返事の処理
//   5. Arduino から    … 受け取った1行の処理
//   6. スマホから      … ボタンが押されたときの処理
//   7. 初期設定        … 何も乗せない・あお向けの値を記録して基準を決める
//   8. HTTP と WebSocket の準備、起動
// =====================================================================

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const PUBLIC_DIR = path.join(__dirname, 'public');                       // スマホに見せる画面のファイル
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');  // 記録の保存先(テストのときは環境変数で変える)
const CONFIG_FILE = path.join(DATA_DIR, 'config.json');                 // 設定と初期設定の結果
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');                // 出来事(1行に1つ)

fs.mkdirSync(DATA_DIR, { recursive: true });

// =====================================================================
// 1. 設定
// =====================================================================

const DEFAULT_CONFIG = {
  upThreshold: 150,     // 3つの合計がこれより小さいと「頭が乗っていない」(初期設定で自動で決まる)
  upHoldMs: 3000,       // その状態が何ミリ秒続いたら「起き上がり」か
  noReplyMs: 180000,    // 起き上がってから返事がないまま何ミリ秒たったら LED を赤の点滅にするか(3分)
  calib: {},            // 初期設定で記録した値 { empty: {l,c,r}, supine: {...}, left: {...}, right: {...} }
};

// 保存してある設定を読む(なければ初期値)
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

// =====================================================================
// 2. 今の状態
// =====================================================================

// センサの最新の値と状態(Arduino から0.2秒ごとに届く)
const live = {
  arduinoConnected: false,
  values: null,        // { l, c, r }
  state: null,         // 'SUPINE'(あお向け) | 'SIDE_L'(左向き) | 'SIDE_R'(右向き) | 'UP'(起き上がり)
  updatedAt: null,
};

// 起き上がりへの対応状況
//   none     ふだん
//   waiting  起き上がった・返事待ち
//   coming   家族「今行く」
//   wait     家族「少し待ってて」
//   cannot   家族「今行けない」
//   noreply  返事がないまま noReplyMs たった
const alert = { status: 'none', since: null, upAt: null };
let noReplyTimer = null;   // 返事待ちの時間を計るタイマー

// 初期設定の間は見守りを止める(頭を外しても家族に知らせない)
let setupMode = false;

// 初期設定で値を集めている最中の情報 { step, samples: [], endsAt }
let calibRun = null;

// =====================================================================
// 3. 記録
// =====================================================================

// 日付を 2026-12-16 の形にする(ファイル名に使う)
function dateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// センサの値を日ごとの CSV に1行追加する(データ収集・判定基準の調整に使う)
function logSensor(v, state) {
  const file = path.join(DATA_DIR, `sensor-${dateKey()}.csv`);
  if (!fs.existsSync(file)) fs.writeFileSync(file, 'time,left,center,right,sum,state\n');
  fs.appendFileSync(file, `${new Date().toISOString()},${v.l},${v.c},${v.r},${v.l + v.c + v.r},${state}\n`);
}

// 出来事(起き上がり・寝返り・返事など)を1行追加する
function logEvent(type, extra = {}) {
  const ev = { time: new Date().toISOString(), type, ...extra };
  fs.appendFileSync(EVENTS_FILE, JSON.stringify(ev) + '\n');
  return ev;
}

// 保存してある出来事をすべて読む
function readEvents() {
  if (!fs.existsSync(EVENTS_FILE)) return [];
  return fs.readFileSync(EVENTS_FILE, 'utf8')
    .split('\n').filter(Boolean)
    .map((line) => { try { return JSON.parse(line); } catch { return null; } })
    .filter(Boolean);
}

// 「夜」の範囲(18:00 から次の日の 18:00)。offsetNights = 1 で前の夜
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

// ひと晩の記録をまとめる(寝返りの回数と、起き上がりごとの返事)
function nightSummary(offsetNights = 0) {
  const { start, end } = nightRange(offsetNights);
  const events = readEvents().filter((e) => {
    const t = new Date(e.time);
    return t >= start && t < end;
  });
  const ups = [];
  for (const e of events) {
    if (e.type === 'up') ups.push({ time: e.time, replies: [], doneAt: null, noReply: false });
    const last = ups[ups.length - 1];
    if (!last) continue;
    if (e.type === 'reply') last.replies.push({ time: e.time, value: e.value });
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

// =====================================================================
// 4. LED と返事
// =====================================================================

// 対応状況 → 枕元の LED の表示
const LED_FOR_STATUS = {
  none: 'OFF',          // 消灯
  waiting: 'BLINK',     // 黄の点滅
  coming: 'GREEN',      // 緑の点灯
  wait: 'YELLOW',       // 黄の点灯
  cannot: 'RED',        // 赤の点灯
  noreply: 'RED_BLINK', // 赤の点滅
};

// スマホから送られる返事の種類
const REPLIES = ['coming', 'wait', 'cannot'];

// 対応状況を変え、Arduino(LED)とスマホに知らせる
function setAlert(status) {
  alert.status = status;
  alert.since = new Date().toISOString();
  if (status === 'waiting') alert.upAt = alert.since;
  if (status === 'none') alert.upAt = null;

  // 返事待ちになったら、noReplyMs 後に「返事がない」にするタイマーを動かす
  clearTimeout(noReplyTimer);
  if (status === 'waiting') {
    noReplyTimer = setTimeout(() => {
      if (alert.status !== 'waiting') return;
      logEvent('noreply');
      setAlert('noreply');
    }, config.noReplyMs);
  }
  sendToArduino(`LED,${LED_FOR_STATUS[alert.status]}`);
  broadcast({ type: 'alert', alert });
}

// =====================================================================
// 5. Arduino から
// =====================================================================

let arduinoSocket = null;   // 今つながっている Arduino(1台だけ)

// Arduino へ1行送る
function sendToArduino(line) {
  if (arduinoSocket && arduinoSocket.readyState === 1) arduinoSocket.send(line);
}

// 起き上がりの基準を Arduino へ送る
function sendConfigToArduino() {
  sendToArduino(`CFG,${config.upThreshold},${config.upHoldMs}`);
}

// Arduino から届いた1行を処理する(形式は Arduino のスケッチの先頭を参照)
function handleArduinoLine(line) {
  const parts = line.trim().split(',');
  const kind = parts[0];

  // HELLO:つながった直後。基準と今の LED の表示を送り返す
  if (kind === 'HELLO') {
    sendConfigToArduino();
    sendToArduino(`LED,${LED_FOR_STATUS[alert.status]}`);
    return;
  }

  // V:0.2秒ごとの値と状態 → 記録して、スマホに送る
  if (kind === 'V' && parts.length >= 5) {
    const v = { l: Number(parts[1]), c: Number(parts[2]), r: Number(parts[3]) };
    if ([v.l, v.c, v.r].some(Number.isNaN)) return;
    live.values = v;
    live.state = parts[4];
    live.updatedAt = new Date().toISOString();
    logSensor(v, live.state);
    if (calibRun) calibRun.samples.push(v);   // 初期設定の最中なら値を集める
    broadcast({ type: 'live', live });
    return;
  }

  // E:出来事
  if (kind === 'E') {
    const what = parts[1];

    if (what === 'UP') {
      // 初期設定中は知らせない。Arduino は自分で黄色の点滅にするので、元の表示に戻す
      if (setupMode) {
        logEvent('up-setup');
        sendToArduino(`LED,${LED_FOR_STATUS[alert.status]}`);
        return;
      }
      logEvent('up');
      // すでに対応中なら上書きしない(家族が向かっている間にまた起き上がった など)
      if (alert.status === 'none') setAlert('waiting');
      else sendToArduino(`LED,${LED_FOR_STATUS[alert.status]}`);   // Arduino が点滅にしたのを戻す
      broadcast({ type: 'event', event: 'up' });
    } else if (what === 'BACK') {
      logEvent('back');
      broadcast({ type: 'event', event: 'back' });
    } else if (what === 'TURN') {
      if (setupMode) return;   // 初期設定中の向きの変化は数えない
      logEvent('turn', { from: parts[2], to: parts[3] });
      broadcast({ type: 'event', event: 'turn' });
    }
  }
}

// =====================================================================
// 6. スマホから
// =====================================================================

function handleUiMessage(msg) {
  switch (msg.type) {
    // 返事(今行く・少し待ってて・今行けない)。「対応完了」を押すまで何度でも変えられる
    case 'reply':
      if (REPLIES.includes(msg.value) && alert.status !== 'none') {
        logEvent('reply', { value: msg.value });
        setAlert(msg.value);
      }
      break;

    // 対応完了 → LED を消して、ふだんに戻す
    case 'done':
      if (alert.status !== 'none') {
        logEvent('done');
        setAlert('none');
      }
      break;

    // 初期設定を始める・終える
    case 'setup-mode':
      setupMode = !!msg.on;
      logEvent(setupMode ? 'setup-start' : 'setup-end');
      broadcast(snapshot());
      break;

    // 初期設定の1段階を記録する(初期設定中のみ)
    case 'calib':
      if (setupMode) startCalibration(msg.step);
      break;

    // 細かい設定を保存して、Arduino に送る
    case 'settings':
      if (Number.isFinite(msg.upThreshold)) config.upThreshold = Math.round(msg.upThreshold);
      if (Number.isFinite(msg.upHoldMs)) config.upHoldMs = Math.round(msg.upHoldMs);
      if (Number.isFinite(msg.noReplyMs)) config.noReplyMs = Math.round(msg.noReplyMs);
      saveConfig();
      sendConfigToArduino();
      broadcast(snapshot());
      break;

    // 動作確認用:起き上がったことにする
    case 'test-up':
      handleArduinoLine('E,UP');
      break;
  }
}

// =====================================================================
// 7. 初期設定(キャリブレーション)
// =====================================================================

const CALIB_STEPS = ['empty', 'supine', 'left', 'right'];   // 何も乗せない・あお向け・左向き・右向き
const CALIB_MS = 5000;                                       // 何ミリ秒の値を平均するか

// 記録を始める(CALIB_MS の間、届いた値を集める)
function startCalibration(step) {
  if (!CALIB_STEPS.includes(step) || calibRun) return;
  calibRun = { step, samples: [], endsAt: Date.now() + CALIB_MS };
  broadcast(snapshot());
  setTimeout(finishCalibration, CALIB_MS);
}

// 集めた値を平均して保存し、起き上がりの基準を決め直す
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

  // 「何も乗せない」と「あお向け」の両方がそろったら、起き上がりの基準を決める
  //   基準 = 何も乗せない合計 + (あお向けの合計 − 何も乗せない合計) × 0.3
  // あお向けの方が小さいとき(記録の失敗)は基準を変えない
  const { empty, supine } = config.calib;
  let warning = null;
  if (empty && supine) {
    const e = empty.l + empty.c + empty.r;
    const s = supine.l + supine.c + supine.r;
    if (s > e) config.upThreshold = Math.round(e + (s - e) * 0.3);
    else warning = 'あお向けの値が、何も乗せないときより小さいです。やり直してください。';
  }
  saveConfig();
  sendConfigToArduino();
  logEvent('calib', { step: run.step, value: config.calib[run.step] });
  broadcast({ type: 'calib-result', ok: !warning, step: run.step, value: config.calib[run.step], upThreshold: config.upThreshold, reason: warning });
  broadcast(snapshot());
}

// =====================================================================
// 8. HTTP と WebSocket
// =====================================================================

const uiClients = new Set();   // つながっているスマホ(何台でもよい)

// すべてのスマホへ送る
function broadcast(msg) {
  const text = JSON.stringify(msg);
  for (const ws of uiClients) if (ws.readyState === 1) ws.send(text);
}

// スマホがつながったときなどに送る、今の状態一式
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

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };

// HTTP:画面のファイルと、夜の記録の API
const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  // GET /api/night?offset=0 … ひと晩の記録(0 は今夜、1 は前の夜)
  if (url.pathname === '/api/night') {
    const offset = Math.max(0, Math.min(30, Number(url.searchParams.get('offset') || 0)));
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(nightSummary(offset)));
    return;
  }

  // それ以外は public/ のファイルを返す(public/ の外は読ませない)
  const file = path.normalize(path.join(PUBLIC_DIR, url.pathname === '/' ? 'index.html' : url.pathname));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, body) => {
    if (err) { res.writeHead(404); res.end('Not found'); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(body);
  });
});

// WebSocket:/arduino は Arduino 用、/ui はスマホ用
const wssArduino = new WebSocketServer({ noServer: true });
const wssUi = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  if (pathname === '/arduino') wssArduino.handleUpgrade(req, socket, head, (ws) => wssArduino.emit('connection', ws));
  else if (pathname === '/ui') wssUi.handleUpgrade(req, socket, head, (ws) => wssUi.emit('connection', ws));
  else socket.destroy();
});

// Arduino がつながった
wssArduino.on('connection', (ws) => {
  if (arduinoSocket) arduinoSocket.terminate();   // 古い接続は切る
  arduinoSocket = ws;
  live.arduinoConnected = true;
  console.log('[arduino] つながりました');
  broadcast(snapshot());
  sendConfigToArduino();
  sendToArduino(`LED,${LED_FOR_STATUS[alert.status]}`);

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

// スマホがつながった
wssUi.on('connection', (ws) => {
  uiClients.add(ws);
  ws.send(JSON.stringify(snapshot()));
  ws.on('message', (data) => {
    try { handleUiMessage(JSON.parse(data.toString())); } catch { /* 壊れたメッセージは無視 */ }
  });
  ws.on('close', () => uiClients.delete(ws));
});

// 10秒ごとに ping を送り、返事のない接続(電源が切れた Arduino など)を閉じる
for (const wss of [wssArduino, wssUi]) {
  wss.on('connection', (ws) => { ws.isAlive = true; ws.on('pong', () => { ws.isAlive = true; }); });
}
setInterval(() => {
  for (const wss of [wssArduino, wssUi]) {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 10000);

// 起動して、スマホで開く URL と Arduino に書く IP アドレスを表示する
server.listen(PORT, () => {
  const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
  console.log(`サーバーを起動しました(ポート ${PORT})`);
  console.log(`  このMac:   http://localhost:${PORT}`);
  for (const ip of ips) console.log(`  スマホから: http://${ip}:${PORT}   (Arduinoの SERVER_IP は ${ip})`);
});
