// 家族のスマホで動く画面
'use strict';

const $ = (id) => document.getElementById(id);

const STATE_TEXT = { SUPINE: 'あお向け', SIDE_L: '横向き(左)', SIDE_R: '横向き(右)', UP: '起き上がり' };
const LED_VIEW = {
  none:    { cls: '',      text: '消灯(ふだん)' },
  waiting: { cls: 'blink', text: '黄色で点滅(返事待ち)' },
  coming:  { cls: 'green', text: '緑で点灯(今行くよ)' },
  noreply: { cls: 'red',   text: '赤で点灯(返事がない)' },
};

let ws = null;
let data = { live: {}, alert: { status: 'none' }, config: {}, calibrating: null };

// ---------- 接続 ----------

function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ui`);
  ws.onopen = () => renderConn();
  ws.onclose = () => { renderConn(); setTimeout(connect, 2000); };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'snapshot') { data = msg; renderAll(); }
    else if (msg.type === 'live') { data.live = msg.live; renderLive(); }
    else if (msg.type === 'alert') { data.alert = msg.alert; renderAlert(); }
    else if (msg.type === 'event') { if (!$('tab-night').classList.contains('hidden')) loadNight(); }
    else if (msg.type === 'calib-result') onCalibResult(msg);
  };
}
function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// ---------- 表示 ----------

function renderConn() {
  const el = $('conn');
  const serverOk = ws && ws.readyState === 1;
  const arduinoOk = data.live && data.live.arduinoConnected;
  el.className = 'conn ' + (serverOk && arduinoOk ? 'ok' : 'off');
  el.textContent = !serverOk ? 'サーバーと切断' : arduinoOk ? 'センサ接続中' : 'センサ未接続';
}

function renderAll() {
  renderConn();
  renderLive();
  renderAlert();
  renderSetup();
}

function renderLive() {
  renderConn();
  const live = data.live || {};
  const v = live.values;
  $('state').textContent = live.state ? STATE_TEXT[live.state] || live.state : '—';
  $('state').classList.toggle('up', live.state === 'UP');
  $('state-time').textContent = live.updatedAt ? `${fmtTime(live.updatedAt, true)} 更新` : 'まだ値が届いていません';
  for (const k of ['l', 'c', 'r']) {
    $('val-' + k).textContent = v ? v[k] : '—';
    $('bar-' + k).style.height = v ? `${Math.min(100, (v[k] / 1023) * 100)}%` : '0';
  }
  $('val-sum').textContent = v ? v.l + v.c + v.r : '—';
  $('val-th').textContent = data.config?.upThreshold ?? '—';
}

function renderAlert() {
  const a = data.alert || { status: 'none' };
  const view = LED_VIEW[a.status] || LED_VIEW.none;
  $('led').className = 'led ' + view.cls;
  $('led-text').textContent = view.text;

  const box = $('alert');
  if (a.status === 'none') {
    box.classList.add('hidden');
    stopAlarm();
    return;
  }
  box.classList.remove('hidden');
  box.classList.toggle('coming', a.status === 'coming');
  const upAt = a.upAt ? fmtTime(a.upAt) : '';
  if (a.status === 'coming') {
    $('alert-title').textContent = '向かっています';
    $('alert-sub').textContent = `枕元のLEDは緑です。着いたら「対応完了」を押してください。(${upAt} 起き上がり)`;
    $('btn-coming').classList.add('hidden');
    stopAlarm();
  } else {
    $('alert-title').textContent = a.status === 'noreply' ? '返事がありません' : '起き上がりました';
    $('alert-sub').textContent = a.status === 'noreply'
      ? `${upAt} に起き上がりました。枕元のLEDは赤です。`
      : `${upAt} に起き上がりました。枕元のLEDは黄色で点滅しています。`;
    $('btn-coming').classList.remove('hidden');
    startAlarm();
  }
}

function renderSetup() {
  const c = data.config || {};
  if (document.activeElement?.tagName !== 'INPUT') {
    $('set-th').value = c.upThreshold ?? '';
    $('set-hold').value = c.upHoldMs ? c.upHoldMs / 1000 : '';
    $('set-noreply').value = c.noReplyMs ? c.noReplyMs / 1000 : '';
  }
  const calib = c.calib || {};
  document.querySelectorAll('.steps li').forEach((li) => {
    const step = li.dataset.step;
    const rec = calib[step];
    li.classList.toggle('done', !!rec);
    li.querySelector('em').textContent = rec
      ? `記録済み 左${rec.l} 中央${rec.c} 右${rec.r}(${fmtDate(rec.at)})`
      : 'まだ記録していません';
    li.querySelector('button').disabled = !!data.calibrating || !data.setupMode;
  });
  $('btn-setup').textContent = data.setupMode ? '初期設定を終えて見守りを再開' : '初期設定を始める';
  $('setup-banner').classList.toggle('hidden', !data.setupMode);
  $('calib-status').textContent = data.calibrating
    ? `記録中です。そのまま5秒じっとしてください…`
    : '';
}

function onCalibResult(msg) {
  $('calib-status').textContent = msg.ok
    ? `記録しました。起き上がりの基準は ${msg.upThreshold} です。`
    : msg.reason;
}

// ---------- 音と振動 ----------

let audioCtx = null;
let alarmTimer = null;

function beep() {
  if (!audioCtx) return;
  const t = audioCtx.currentTime;
  for (const [i, f] of [880, 1175, 880].entries()) {
    const o = audioCtx.createOscillator();
    const g = audioCtx.createGain();
    o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t + i * 0.22);
    g.gain.exponentialRampToValueAtTime(0.4, t + i * 0.22 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.22 + 0.2);
    o.connect(g).connect(audioCtx.destination);
    o.start(t + i * 0.22);
    o.stop(t + i * 0.22 + 0.21);
  }
}

function startAlarm() {
  if (alarmTimer) return;
  const ring = () => {
    beep();
    if (navigator.vibrate) navigator.vibrate([400, 200, 400]); // Android のみ
  };
  ring();
  alarmTimer = setInterval(ring, 2500);
}
function stopAlarm() {
  clearInterval(alarmTimer);
  alarmTimer = null;
  if (navigator.vibrate) navigator.vibrate(0);
}

$('btn-enable-sound').onclick = () => {
  audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
  audioCtx.resume();
  beep();
  $('sound-banner').classList.add('hidden');
};

// ---------- 夜の記録 ----------

let nightOffset = 0;

async function loadNight() {
  const res = await fetch(`/api/night?offset=${nightOffset}`);
  const n = await res.json();
  const s = new Date(n.start);
  const e = new Date(new Date(n.end) - 1);
  $('night-date').textContent = `${s.getMonth() + 1}/${s.getDate()} 18時 〜 ${e.getMonth() + 1}/${e.getDate()} 18時`;
  $('night-next').disabled = nightOffset === 0;
  $('night-ups').textContent = `${n.ups.length}回`;
  $('night-turns').textContent = `${n.turns}回`;
  const list = $('night-list');
  list.innerHTML = '';
  if (n.ups.length === 0) list.innerHTML = '<li class="muted">起き上がりはありません</li>';
  for (const u of n.ups) {
    const li = document.createElement('li');
    const reply = u.replyAt ? `「今行くよ」まで ${Math.round((new Date(u.replyAt) - new Date(u.time)) / 1000)}秒` : '返事なし';
    li.innerHTML = `${fmtTime(u.time)} 起き上がり<small>${reply}${u.noReply ? '(LEDが赤になった)' : ''}</small>`;
    list.appendChild(li);
  }
}
$('night-prev').onclick = () => { nightOffset++; loadNight(); };
$('night-next').onclick = () => { nightOffset = Math.max(0, nightOffset - 1); loadNight(); };

// ---------- ボタン ----------

$('btn-coming').onclick = () => send({ type: 'coming' });
$('btn-done').onclick = () => send({ type: 'done' });
$('btn-setup').onclick = () => send({ type: 'setup-mode', on: !data.setupMode });
$('btn-setup-end').onclick = () => send({ type: 'setup-mode', on: false });
$('btn-test').onclick = () => send({ type: 'test-up' });
$('btn-save').onclick = () => {
  send({
    type: 'settings',
    upThreshold: Number($('set-th').value),
    upHoldMs: Number($('set-hold').value) * 1000,
    noReplyMs: Number($('set-noreply').value) * 1000,
  });
  $('btn-save').textContent = '保存しました';
  setTimeout(() => { $('btn-save').textContent = '保存してArduinoに送る'; }, 1500);
};
document.querySelectorAll('.steps li').forEach((li) => {
  li.querySelector('button').onclick = () => {
    send({ type: 'calib', step: li.dataset.step });
    $('calib-status').textContent = '記録中です。そのまま5秒じっとしてください…';
  };
});

document.querySelectorAll('.tabs button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== 'tab-' + b.dataset.tab));
    if (b.dataset.tab === 'night') loadNight();
  };
});

// ---------- その他 ----------

function fmtTime(iso, withSec = false) {
  const d = new Date(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}${withSec ? ':' + p(d.getSeconds()) : ''}`;
}
function fmtDate(iso) {
  const d = new Date(iso);
  return `${d.getMonth() + 1}/${d.getDate()} ${fmtTime(iso)}`;
}

connect();
