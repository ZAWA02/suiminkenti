// 実物の Arduino がなくても試せる「にせ Arduino」
// Arduino のスケッチと同じ判定をして、同じ形式でサーバーへ送る
//
// 使い方: npm run fake  (サーバーを別のターミナルで起動しておく)
// 文字を打って Enter で寝かたを変える:
//   s = あお向け / l = 左向き / r = 右向き / u = 起き上がる(枕に何も乗っていない) / q = 終了

import readline from 'node:readline';
import WebSocket from 'ws';

const URL = process.env.SERVER || 'ws://localhost:3000/arduino';
const NAMES = ['SUPINE', 'SIDE_L', 'SIDE_R', 'UP'];
const POSES = {
  s: { l: 180, c: 520, r: 170, name: 'あお向け' },
  l: { l: 560, c: 240, r: 60, name: '左向き' },
  r: { l: 60, c: 240, r: 560, name: '右向き' },
  u: { l: 15, c: 20, r: 12, name: '起き上がり(何も乗っていない)' },
};

let pose = POSES.s;
let upThreshold = 150;
let upHoldMs = 3000;
let current = 'UP';
let candidate = 'UP';
let candidateSince = 0;
let lowSince = 0;
let led = 'OFF';
let ws = null;

const noise = () => Math.round((Math.random() - 0.5) * 30);
const clamp = (v) => Math.max(0, Math.min(1023, v));

function send(line) { if (ws && ws.readyState === 1) ws.send(line); }
function event(ev) { console.log(`  → 出来事: ${ev}`); send('E,' + ev); }

function posture(v) {
  if (v.c >= v.l && v.c >= v.r) return 'SUPINE';
  return v.l > v.r ? 'SIDE_L' : 'SIDE_R';
}

function judge(v) {
  const now = Date.now();
  if (v.l + v.c + v.r < upThreshold) {
    if (!lowSince) lowSince = now;
    if (current !== 'UP' && now - lowSince >= upHoldMs) {
      current = candidate = 'UP';
      setLed('BLINK');
      event('UP');
    }
    return;
  }
  lowSince = 0;
  const p = posture(v);
  if (current === 'UP') { current = candidate = p; event('BACK'); return; }
  if (p === current) { candidate = current; return; }
  if (p !== candidate) { candidate = p; candidateSince = now; }
  else if (now - candidateSince >= 1000) { event(`TURN,${current},${p}`); current = p; }
}

function setLed(m) {
  if (m === led) return;
  led = m;
  const text = { OFF: '消灯', BLINK: '黄色で点滅', GREEN: '緑で点灯', RED: '赤で点灯' }[m] || m;
  console.log(`  💡 LED: ${text}`);
}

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

setInterval(() => {
  const v = { l: clamp(pose.l + noise()), c: clamp(pose.c + noise()), r: clamp(pose.r + noise()) };
  judge(v);
  send(`V,${v.l},${v.c},${v.r},${current}`);
}, 200);

connect();
console.log('s=あお向け l=左向き r=右向き u=起き上がる q=終了  (打って Enter)');
console.log(`今: ${pose.name}`);

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const k = line.trim().toLowerCase();
  if (k === 'q') process.exit(0);
  if (POSES[k]) { pose = POSES[k]; console.log(`今: ${pose.name}`); }
});
