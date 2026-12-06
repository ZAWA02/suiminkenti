// =====================================================================
// 枕センサを用いた在宅向け起き上がり見守りシステム:Arduino UNO R4 WiFi 側
// =====================================================================
//
// このスケッチがすること
//   1. 感圧センサ3つ(左・中央・右)の値を0.2秒ごとに読む
//   2. 値から「あお向け・左向き・右向き・起き上がり」を判定する
//   3. 値と状態を Wi-Fi で Mac のサーバーへ送る(WebSocket)
//   4. 寝返り・起き上がり・枕に戻ったことをサーバーに知らせる
//   5. サーバーからの指示で枕元のLED(赤・黄・緑)を光らせる
//
// 起き上がりの判定と黄色の点滅は Arduino だけで行う。
// → Mac が止まっても、Wi-Fi が切れても、本人には「黄色の点滅」で伝わる。
//
// 準備
//   - ライブラリマネージャで「ArduinoHttpClient」を入れる
//     (WiFiS3 は UNO R4 WiFi のボードパッケージに入っている)
//   - arduino_secrets.h.example を arduino_secrets.h という名前でコピーし、
//     Wi-Fi の名前・パスワードと Mac の IP アドレスを書く
//
// サーバーとのやり取り(1行ずつの文字列)
//   Arduino → Mac
//     HELLO                         つながった直後に1回
//     V,<左>,<中央>,<右>,<状態>     0.2秒ごとの値と状態(SUPINE / SIDE_L / SIDE_R / UP)
//     E,UP                          起き上がった
//     E,BACK                        頭が枕に戻った
//     E,TURN,<前の状態>,<後の状態>  寝返りした
//   Mac → Arduino
//     CFG,<基準>,<ミリ秒>           起き上がりの基準(合計の値)と、何ミリ秒続いたら起き上がりか
//     LED,<表示>                    OFF / BLINK / YELLOW / GREEN / RED / RED_BLINK
// =====================================================================

#include <WiFiS3.h>
#include <ArduinoHttpClient.h>
#include "arduino_secrets.h"   // SECRET_SSID, SECRET_PASS, SERVER_IP

// ---------------------------------------------------------------------
// ピンの割り当て
// ---------------------------------------------------------------------
const int PIN_L = A0;       // 感圧センサ 左
const int PIN_C = A1;       // 感圧センサ 中央
const int PIN_R = A2;       // 感圧センサ 右
const int PIN_RED = 7;      // LED 赤
const int PIN_YELLOW = 6;   // LED 黄
const int PIN_GREEN = 5;    // LED 緑

// LED のつなぎ方
//   false: ピン → 220Ω → LED → GND(HIGH で点灯)…仕様書の配線
//   true : 5V → LED → 220Ω → ピン(LOW で点灯)
const bool LED_ACTIVE_LOW = false;

// センサのつなぎ方
//   false: 5V → センサ → ピン、ピン → 10kΩ → GND(押すほど値が大きい)…仕様書の配線
//   true : 5V → 10kΩ → ピン、ピン → センサ → GND(押すほど値が小さいので反転する)
const bool SENSOR_INVERT = false;

// ---------------------------------------------------------------------
// 判定の基準
// ---------------------------------------------------------------------
int upThreshold = 150;                        // 3つの合計がこれより小さいと「頭が乗っていない」(サーバーの CFG で上書き)
unsigned long upHoldMs = 3000;                // 頭が乗っていない状態が何ミリ秒続いたら「起き上がり」か(CFG で上書き)
const unsigned long POSTURE_HOLD_MS = 1000;   // 向きが変わってから、何ミリ秒続いたら新しい向きとみなすか(小さなゆれを無視)
const unsigned long TURN_CONFIRM_MS = 2000;   // 新しい向きになってから、さらに何ミリ秒寝ていたら「寝返り」と数えるか
                                              // (起き上がる途中で頭が片側に寄ったのを、寝返りと数えないため)
const unsigned long SEND_INTERVAL_MS = 200;   // 値を読んで送る間隔

// ---------------------------------------------------------------------
// 通信
// ---------------------------------------------------------------------
const int SERVER_PORT = 3000;
WiFiClient wifi;
WebSocketClient ws(wifi, SERVER_IP, SERVER_PORT);
unsigned long lastConnectTry = 0;   // 最後につなぎにいった時刻(3秒おきに再接続する)

// ---------------------------------------------------------------------
// 状態
// ---------------------------------------------------------------------
enum State { SUPINE, SIDE_L, SIDE_R, UP };
const char* STATE_NAMES[] = { "SUPINE", "SIDE_L", "SIDE_R", "UP" };

State current = UP;               // 今の状態。電源を入れた直後は「乗っていない」から始める(起動時に通知しないため)
State candidate = UP;             // 向きが変わりそうなときの、新しい向きの候補
unsigned long candidateSince = 0; // 候補になった時刻
unsigned long lowSince = 0;       // 合計が基準を下回り始めた時刻(0 なら下回っていない)

bool turnPending = false;         // 向きは変わったが、まだ寝返りと確定していない
State turnFrom = UP;              // 確定待ちの寝返りの、元の向き
unsigned long turnSince = 0;      // 確定待ちが始まった時刻

int valL = 0, valC = 0, valR = 0; // 最新のセンサの値(0〜1023)
unsigned long lastSend = 0;

// ---------------------------------------------------------------------
// 枕元のLED
// ---------------------------------------------------------------------
enum LedMode { LED_OFF, LED_BLINK, LED_YELLOW, LED_GREEN, LED_RED, LED_RED_BLINK };
LedMode ledMode = LED_OFF;
//   LED_OFF       消灯              ふだん
//   LED_BLINK     黄の点滅          起き上がった・家族の返事待ち
//   LED_YELLOW    黄の点灯          家族「少し待ってて」
//   LED_GREEN     緑の点灯          家族「今行く」
//   LED_RED       赤の点灯          家族「今行けない」
//   LED_RED_BLINK 赤の点滅          しばらく返事がない

// LED を1つ点けたり消したりする(つなぎ方の違いをここで吸収する)
void writeLed(int pin, bool on) {
  digitalWrite(pin, (on != LED_ACTIVE_LOW) ? HIGH : LOW);
}

// 今の ledMode に合わせて3つのLEDを光らせる(loop から毎回呼ぶ。点滅は0.5秒ごと)
void updateLeds() {
  bool blinkOn = (millis() / 500) % 2 == 0;
  writeLed(PIN_RED,    ledMode == LED_RED || (ledMode == LED_RED_BLINK && blinkOn));
  writeLed(PIN_YELLOW, ledMode == LED_YELLOW || (ledMode == LED_BLINK && blinkOn));
  writeLed(PIN_GREEN,  ledMode == LED_GREEN);
}

// 起動時に赤→黄→緑の順に光らせて、配線を確かめる
void ledTest() {
  int pins[] = { PIN_RED, PIN_YELLOW, PIN_GREEN };
  for (int i = 0; i < 3; i++) {
    writeLed(pins[i], true);
    delay(300);
    writeLed(pins[i], false);
  }
}

// ---------------------------------------------------------------------
// センサ
// ---------------------------------------------------------------------

// 1つのセンサを4回読んで平均する(値のばらつきを減らす)
int readSensor(int pin) {
  long sum = 0;
  for (int i = 0; i < 4; i++) sum += analogRead(pin);
  int v = sum / 4;
  return SENSOR_INVERT ? 1023 - v : v;
}

// 3つの値から向きを決める(中央が一番大きければあお向け、それ以外は大きい方の横向き)
// 戻り値を State ではなく int にしているのは、Arduino が自動で作る関数宣言が
// enum State より前に置かれてコンパイルエラーになることがあるため
int postureFromValues() {
  if (valC >= valL && valC >= valR) return SUPINE;
  return valL > valR ? SIDE_L : SIDE_R;
}

// ---------------------------------------------------------------------
// サーバーへの送信
// ---------------------------------------------------------------------

// 1行をサーバーへ送る(つながっていなければ何もしない)
void sendLine(const String& line) {
  if (!ws.connected()) return;
  ws.beginMessage(TYPE_TEXT);
  ws.print(line);
  ws.endMessage();
}

// 出来事(起き上がり・寝返りなど)を送る。シリアルモニタにも出す
void sendEvent(const String& ev) {
  Serial.print("EVENT ");
  Serial.println(ev);
  sendLine("E," + ev);
}

// ---------------------------------------------------------------------
// 状態の判定(0.2秒ごとに呼ぶ)
// ---------------------------------------------------------------------
void judge() {
  unsigned long now = millis();
  int sum = valL + valC + valR;

  // ---- 頭が乗っていない(合計が基準より小さい) ----
  if (sum < upThreshold) {
    turnPending = false;              // 起き上がる途中の向きの変化は、寝返りに数えない
    if (lowSince == 0) lowSince = now;
    // 基準より小さい状態が upHoldMs 続いたら「起き上がり」
    if (current != UP && now - lowSince >= upHoldMs) {
      current = UP;
      candidate = UP;
      ledMode = LED_BLINK;            // サーバーとつながっていなくても、本人には黄色の点滅で知らせる
      sendEvent("UP");
    }
    return;
  }

  // ---- 頭が乗っている ----
  lowSince = 0;
  State p = (State)postureFromValues();

  // 起き上がりから戻ってきた
  if (current == UP) {
    current = p;
    candidate = p;
    sendEvent("BACK");
    return;
  }

  // 寝返りの確定待ちなら、TURN_CONFIRM_MS 寝続けたところで確定する
  if (turnPending && now - turnSince >= TURN_CONFIRM_MS) {
    turnPending = false;
    if (turnFrom != current) {        // 元の向きに戻っていたら数えない
      sendEvent(String("TURN,") + STATE_NAMES[turnFrom] + "," + STATE_NAMES[current]);
    }
  }

  // 向きが変わっていなければ何もしない
  if (p == current) {
    candidate = current;
    return;
  }

  // 向きが変わった:POSTURE_HOLD_MS 同じ向きが続いたら、新しい向きにする
  if (p != candidate) {
    candidate = p;
    candidateSince = now;
  } else if (now - candidateSince >= POSTURE_HOLD_MS) {
    if (!turnPending) {               // 確定待ちでなければ、元の向きを覚えて確定待ちにする
      turnPending = true;
      turnFrom = current;
    }
    turnSince = now;                  // 向きが変わるたびに確定待ちをやり直す
    current = p;
  }
}

// ---------------------------------------------------------------------
// サーバーからの受信
// ---------------------------------------------------------------------
void handleMessage(String msg) {
  msg.trim();
  Serial.print("RECV ");
  Serial.println(msg);

  // CFG,<基準>,<ミリ秒> … 起き上がりの基準を変える
  if (msg.startsWith("CFG,")) {
    int a = msg.indexOf(',');
    int b = msg.indexOf(',', a + 1);
    if (b > a) {
      upThreshold = msg.substring(a + 1, b).toInt();
      upHoldMs = msg.substring(b + 1).toInt();
    }
    return;
  }

  // LED,<表示> … 枕元のLEDを変える
  if (msg.startsWith("LED,")) {
    String m = msg.substring(4);
    if      (m == "OFF")       ledMode = LED_OFF;
    else if (m == "BLINK")     ledMode = LED_BLINK;
    else if (m == "YELLOW")    ledMode = LED_YELLOW;
    else if (m == "GREEN")     ledMode = LED_GREEN;
    else if (m == "RED")       ledMode = LED_RED;
    else if (m == "RED_BLINK") ledMode = LED_RED_BLINK;
  }
}

// ---------------------------------------------------------------------
// Wi-Fi とサーバーへの接続(切れていたら3秒おきにつなぎ直す)
// ---------------------------------------------------------------------
void ensureConnected() {
  unsigned long now = millis();
  if (ws.connected()) return;
  if (lastConnectTry != 0 && now - lastConnectTry < 3000) return;
  lastConnectTry = now;

  // Wi-Fi(2.4GHz のみ。UNO R4 WiFi は 5GHz につながらない)
  if (WiFi.status() != WL_CONNECTED) {
    Serial.print("Connecting to WiFi: ");
    Serial.println(SECRET_SSID);
    WiFi.begin(SECRET_SSID, SECRET_PASS);
    if (WiFi.status() != WL_CONNECTED) return;
    Serial.print("WiFi OK, IP: ");
    Serial.println(WiFi.localIP());
  }

  // Mac のサーバー
  Serial.print("Connecting to server: ");
  Serial.println(SERVER_IP);
  if (ws.begin("/arduino") == 0) {
    Serial.println("Server OK");
    sendLine("HELLO");               // サーバーは HELLO を受けると CFG と LED を送り返す
  } else {
    Serial.println("Server NG (is the Mac server running?)");
  }
}

// ---------------------------------------------------------------------
// setup / loop
// ---------------------------------------------------------------------
void setup() {
  Serial.begin(115200);
  pinMode(PIN_RED, OUTPUT);
  pinMode(PIN_YELLOW, OUTPUT);
  pinMode(PIN_GREEN, OUTPUT);
  ledTest();
  updateLeds();
}

void loop() {
  // 1. 切れていたらつなぎ直す
  ensureConnected();

  // 2. サーバーからのメッセージを読む
  if (ws.connected()) {
    int size = ws.parseMessage();
    if (size > 0) handleMessage(ws.readString());
  }

  // 3. 0.2秒ごとに、値を読む → 判定する → 送る
  unsigned long now = millis();
  if (now - lastSend >= SEND_INTERVAL_MS) {
    lastSend = now;
    valL = readSensor(PIN_L);
    valC = readSensor(PIN_C);
    valR = readSensor(PIN_R);
    judge();

    String line = String("V,") + valL + "," + valC + "," + valR + "," + STATE_NAMES[current];
    Serial.println(line);
    sendLine(line);
  }

  // 4. LED を光らせる(点滅のため毎回呼ぶ)
  updateLeds();
}
