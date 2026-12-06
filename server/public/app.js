// =====================================================================
// 家族のスマホで動く画面の動き
// =====================================================================
//
// ファイルの中の並び
//   1. 表示用の文字      … 状態・LED・返事を日本語にする対応表
//   2. サーバーとの接続  … WebSocket でつなぎ、届いたメッセージで画面を更新する
//   3. 画面の表示        … 接続・いまの状態・知らせ・初期設定
//   4. 音と振動          … 起き上がったときに鳴らす
//   5. 夜の記録          … /api/night から読んで表示する
//   6. ボタン            … 返事・対応完了・初期設定・タブ切り替え
// =====================================================================
'use strict';

const $ = (id) => document.getElementById(id);

// =====================================================================
// 1. 表示用の文字
// =====================================================================

// Arduino から届く状態 → 画面に出す文字
const STATE_TEXT = { SUPINE: 'あお向け', SIDE_L: '左向き', SIDE_R: '右向き', UP: '起き上がり' };

// 対応状況 → 枕元の LED の表示(サーバーの LED_FOR_STATUS と同じ対応)
const LED_VIEW = {
  none:    { cls: '',          text: '消灯(ふだん)' },
  waiting: { cls: 'blink',     text: '黄色で点滅(返事待ち)' },
  coming:  { cls: 'green',     text: '緑で点灯(今行く)' },
  wait:    { cls: 'yellow',    text: '黄色で点灯(少し待ってて)' },
  cannot:  { cls: 'red',       text: '赤で点灯(今行けない)' },
  noreply: { cls: 'red-blink', text: '赤で点滅(返事がない)' },
};

// 返事の名前
const REPLY_TEXT = { coming: '今行く', wait: '少し待ってて', cannot: '今行けない' };

// =====================================================================
// 2. サーバーとの接続
// =====================================================================

let ws = null;
// サーバーから届いた最新の状態(snapshot で丸ごと、live / alert で一部が更新される)
let data = { live: {}, alert: { status: 'none' }, config: {}, calibrating: null, setupMode: false };

// WebSocket でつなぐ。切れたら2秒後につなぎ直す
function connect() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ui`);
  ws.onopen = () => renderConn();
  ws.onclose = () => { renderConn(); setTimeout(connect, 2000); };
  ws.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    if (msg.type === 'snapshot') { data = msg; renderAll(); }                 // 状態一式
    else if (msg.type === 'live') { data.live = msg.live; renderLive(); }      // 0.2秒ごとの値
    else if (msg.type === 'alert') { data.alert = msg.alert; renderAlert(); }  // 対応状況が変わった
    else if (msg.type === 'event') { if (!$('tab-night').classList.contains('hidden')) loadNight(); } // 出来事 → 記録を読み直す
    else if (msg.type === 'calib-result') onCalibResult(msg);                  // 初期設定の結果
  };
}

// サーバーへ送る
function send(obj) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj)); }

// =====================================================================
// 3. 画面の表示
// =====================================================================

// 上のバー:サーバー・センサとつながっているか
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

// いまの状態と、枕にかかっている力の棒グラフ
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

// 枕元の LED と、起き上がったときの知らせ
function renderAlert() {
  const a = data.alert || { status: 'none' };
  const view = LED_VIEW[a.status] || LED_VIEW.none;
  $('led').className = 'led ' + view.cls;
  $('led-text').textContent = view.text;

  // ふだん:知らせを閉じる
  const box = $('alert');
  if (a.status === 'none') {
    box.classList.add('hidden');
    stopAlarm();
    return;
  }

  // 起き上がり中:知らせを出す(背景の色は対応状況で変える)
  box.classList.remove('hidden');
  box.className = 'alert status-' + a.status;
  const upAt = a.upAt ? fmtTime(a.upAt) : '';
  const replied = REPLY_TEXT[a.status];

  if (replied) {
    // 返事済み:音を止め、どの返事をしたかを出す
    $('alert-title').textContent = `「${replied}」と返事しました`;
    $('alert-sub').textContent = `${upAt} に起き上がり。枕元のLEDは${view.text.replace(/\(.*\)/, '')}です。着いたら「対応完了」を押してください。`;
    stopAlarm();
  } else {
    // 返事待ち・返事がない:音を鳴らし続ける
    $('alert-title').textContent = a.status === 'noreply' ? '返事がありません' : '起き上がりました';
    $('alert-sub').textContent = `${upAt} に起き上がりました。枕元のLEDは${view.text.replace(/\(.*\)/, '')}です。返事を選んでください。`;
    startAlarm();
  }
  // 選んだ返事のボタンを目立たせる
  document.querySelectorAll('.reply-btn').forEach((b) => b.classList.toggle('selected', b.dataset.reply === a.status));
}

// 初期設定タブ:記録済みの値・ボタンの有効/無効・細かい設定の値
function renderSetup() {
  const c = data.config || {};
  if (document.activeElement?.tagName !== 'INPUT') {   // 入力中は上書きしない
    $('set-th').value = c.upThreshold ?? '';
    $('set-hold').value = c.upHoldMs ? c.upHoldMs / 1000 : '';
    $('set-noreply').value = c.noReplyMs ? c.noReplyMs / 1000 : '';
  }
  const calib = c.calib || {};
  document.querySelectorAll('.steps li').forEach((li) => {
    const rec = calib[li.dataset.step];
    li.classList.toggle('done', !!rec);
    li.querySelector('em').textContent = rec
      ? `記録済み 左${rec.l} 中央${rec.c} 右${rec.r}(${fmtDate(rec.at)})`
      : 'まだ記録していません';
    // 記録ボタンは「初期設定を始める」を押した後だけ使える
    li.querySelector('button').disabled = !!data.calibrating || !data.setupMode;
  });
  $('btn-setup').textContent = data.setupMode ? '初期設定を終えて見守りを再開' : '初期設定を始める';
  $('setup-banner').classList.toggle('hidden', !data.setupMode);
  $('calib-status').textContent = data.calibrating ? '記録中です。そのまま5秒じっとしてください…' : '';
}

// 初期設定の1段階が終わったとき
function onCalibResult(msg) {
  $('calib-status').textContent = msg.ok
    ? `記録しました。起き上がりの基準は ${msg.upThreshold} です。`
    : msg.reason;
}

// =====================================================================
// 4. 音と振動
// =====================================================================

let audioCtx = null;   // 「知らせを有効にする」を押すまで null(音を鳴らせない)
let alarmTimer = null;

// ピポピと3回鳴らす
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

// 2.5秒ごとに音と振動(振動は Android のブラウザのみ)。返事をするまで続く
function startAlarm() {
  if (alarmTimer) return;
  const ring = () => {
    beep();
    if (navigator.vibrate) navigator.vibrate([400, 200, 400]);
  };
  ring();
  alarmTimer = setInterval(ring, 2500);
}
function stopAlarm() {
  clearInterval(alarmTimer);
  alarmTimer = null;
  if (navigator.vibrate) navigator.vibrate(0);
}

// 「知らせを有効にする」:ここで音を鳴らせるようにする
$('btn-enable-sound').onclick = () => {
  audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
  audioCtx.resume();
  beep();
  $('sound-banner').classList.add('hidden');
};

// =====================================================================
// 5. 夜の記録
// =====================================================================

let nightOffset = 0;   // 0 = 今夜、1 = 前の夜 …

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
    // 最初の返事までの秒数と、返事の流れ(例: 少し待ってて → 今行く)
    const first = u.replies[0];
    const detail = first
      ? `最初の返事まで ${Math.round((new Date(first.time) - new Date(u.time)) / 1000)}秒:` + u.replies.map((r) => REPLY_TEXT[r.value]).join(' → ')
      : '返事なし';
    const li = document.createElement('li');
    li.innerHTML = `${fmtTime(u.time)} 起き上がり<small>${detail}${u.noReply ? '(LEDが赤の点滅になった)' : ''}</small>`;
    list.appendChild(li);
  }
}
$('night-prev').onclick = () => { nightOffset++; loadNight(); };
$('night-next').onclick = () => { nightOffset = Math.max(0, nightOffset - 1); loadNight(); };

// =====================================================================
// 6. ボタン
// =====================================================================

// 返事3つ
document.querySelectorAll('.reply-btn').forEach((b) => {
  b.onclick = () => send({ type: 'reply', value: b.dataset.reply });
});
// 対応完了
$('btn-done').onclick = () => send({ type: 'done' });
// 動作確認
$('btn-test').onclick = () => send({ type: 'test-up' });

// 初期設定を始める/終える
$('btn-setup').onclick = () => send({ type: 'setup-mode', on: !data.setupMode });
$('btn-setup-end').onclick = () => send({ type: 'setup-mode', on: false });

// 初期設定の各段階の「記録」
document.querySelectorAll('.steps li').forEach((li) => {
  li.querySelector('button').onclick = () => {
    send({ type: 'calib', step: li.dataset.step });
    $('calib-status').textContent = '記録中です。そのまま5秒じっとしてください…';
  };
});

// 細かい設定の保存(画面は秒、サーバーはミリ秒)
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

// 下のタブの切り替え
document.querySelectorAll('.tabs button').forEach((b) => {
  b.onclick = () => {
    document.querySelectorAll('.tabs button').forEach((x) => x.classList.toggle('active', x === b));
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('hidden', t.id !== 'tab-' + b.dataset.tab));
    if (b.dataset.tab === 'night') loadNight();
  };
});

// ---------- 時刻の表示 ----------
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
