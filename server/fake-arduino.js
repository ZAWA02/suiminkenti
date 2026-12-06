// =====================================================================
// にせ Arduino:実物がなくてもサーバーと画面を試すためのもの
// =====================================================================
//
// Arduino のスケッチ(arduino/pillow_sensor/pillow_sensor.ino)と同じ判定をして、
// 同じ形式でサーバーへ送る。判定の決まりを変えたら、こちらも合わせて直すこと。
//
// 使い方: npm run fake (サーバーを別のターミナルで起動しておく)
// 文字を打って Enter で寝かたを変える
//   s = あお向け / l = 左向き / r = 右向き / u = 起き上がる(枕に何も乗っていない)
//   g = 起き上がる途中(頭が左に寄ってから離れる。寝返りと数えないかの確認用)
//   q = 終了
// =====================================================================

import readline from 'node:readline';
import WebSocket from 'ws';

const URL = process.env.SERVER || 'ws://localhost:3000/arduino';

// ---------- 寝かたごとの、センサの値の目安 ----------
const POSES = {
  s: { l: 180, c: 520, r: 170, name: 'あお向け' },
  l: { l: 560, c: 240, r: 60, name: '左向き' },
  r: { l: 60, c: 240, r: 560, name: '右向き' },
  u: { l: 15, c: 20, r: 12, name: '起き上がり(何も乗っていない)' },
  shift: { l: 420, c: 180, r: 20, name: '起き上がる途中(頭が左に寄った)' },
};

// ---------- 判定の基準(スケッチと同じ値) ----------
let upThreshold = 150;               // サーバーの CFG で上書き
let upHoldMs = 3000;                 // サーバーの CFG で上書き
const POSTURE_HOLD_MS = 1000;        // 向きが変わったとみなすまで
const TURN_CONFIRM_MS = 2000;        // 寝返りと確定するまで

// ---------- 状態(スケッチと同じ変数) ----------
let pose = POSES.s;
let current = 'UP';
let candidate = 'UP';
let candidateSince = 0;
let lowSince = 0;
let turnPending = false;
let turnFrom = 'UP';
let turnSince = 0;
let led = 'OFF';
let ws = null;

const noise = () => Math.round((Math.random() - 0.5) * 30);   // 実物らしく値をゆらす
const clamp = (v) => Math.max(0, Math.min(1023, v));

function send(line) { if (ws && ws.readyState === 1) ws.send(line); }
function event(ev) { console.log(`  → 出来事: ${ev}`); send('E,' + ev); }

// 3つの値から向きを決める
function posture(v) {
  if (v.c >= v.l && v.c >= v.r) return 'SUPINE';
  return v.l > v.r ? 'SIDE_L' : 'SIDE_R';
}

// 状態の判定(スケッチの judge() と同じ流れ)
function judge(v) {
  const now = Date.now();

  // 頭が乗っていない
  if (v.l + v.c + v.r < upThreshold) {
    turnPending = false;                    // 起き上がる途中の向きの変化は数えない
    if (!lowSince) lowSince = now;
    if (current !== 'UP' && now - lowSince >= upHoldMs) {
      current = candidate = 'UP';
      setLed('BLINK');                      // 本物と同じく、自分で黄色の点滅にする
      event('UP');
    }
    return;
  }

  // 頭が乗っている
  lowSince = 0;
  const p = posture(v);
  if (current === 'UP') { current = candidate = p; event('BACK'); return; }

  // 寝返りの確定待ち
  if (turnPending && now - turnSince >= TURN_CONFIRM_MS) {
    turnPending = false;
    if (turnFrom !== current) event(`TURN,${turnFrom},${current}`);
  }

  if (p === current) { candidate = current; return; }
  if (p !== candidate) { candidate = p; candidateSince = now; }
  else if (now - candidateSince >= POSTURE_HOLD_MS) {
    if (!turnPending) { turnPending = true; turnFrom = current; }
    turnSince = now;
    current = p;
  }
}

// LED の表示が変わったら画面に出す
function setLed(m) {
  if (m === led) return;
  led = m;
  const text = { OFF: '消灯', BLINK: '黄の点滅', YELLOW: '黄の点灯', GREEN: '緑の点灯', RED: '赤の点灯', RED_BLINK: '赤の点滅' }[m] || m;
  console.log(`  💡 LED: ${text}`);
}

// サーバーにつなぐ(切れたら3秒後につなぎ直す)
function connect() {
  ws = new WebSocket(URL);
  ws.on('open', () => { console.log(`サーバーにつながりました: ${URL}`); send('HELLO'); });
  ws.on('message', (data) => {
    const msg = data.toString().trim();
    if (msg.startsWith('CFG,')) {
      const [, th, hold] = msg.split(',');
      upThreshold = Number(th);
      upHoldMs = Number(hold);
      console.log(`  ⚙ 基準: 合計 ${upThreshold} 未満が ${upHoldMs / 1000}秒 で起き上がり`);
    } else if (msg.startsWith('LED,')) {
      setLed(msg.slice(4));
    }
  });
  ws.on('close', () => { console.log('サーバーと切れました。3秒後につなぎ直します'); setTimeout(connect, 3000); });
  ws.on('error', () => {});
}

// 0.2秒ごとに、値を作る → 判定する → 送る
setInterval(() => {
  const v = { l: clamp(pose.l + noise()), c: clamp(pose.c + noise()), r: clamp(pose.r + noise()) };
  judge(v);
  send(`V,${v.l},${v.c},${v.r},${current}`);
}, 200);

connect();
console.log('s=あお向け l=左向き r=右向き u=起き上がる g=起き上がる途中 q=終了  (打って Enter)');
console.log(`今: ${pose.name}`);

// キーボードからの入力
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const k = line.trim().toLowerCase();
  if (k === 'q') process.exit(0);
  if (k === 'g') {
    // 頭が左に寄って1.8秒 → 枕から離れる
    pose = POSES.shift; console.log(`今: ${pose.name}`);
    setTimeout(() => { pose = POSES.u; console.log(`今: ${pose.name}`); }, 1800);
    return;
  }
  if (POSES[k]) { pose = POSES[k]; console.log(`今: ${pose.name}`); }
});
