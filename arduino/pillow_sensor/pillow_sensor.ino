// 枕センサを用いた在宅向け起き上がり見守りシステム:Arduino UNO R4 WiFi 側
//
// - 感圧センサ3つ(左・中央・右)の値を読み、状態(あお向け・横向き・起き上がり)を判定する
// - 0.2秒ごとに値と状態を Mac のサーバーへ WebSocket で送る
// - 起き上がり・寝返り・枕に戻ったことを知らせる
// - サーバーからの指示で枕元のLED(赤・黄・緑)を切り替える
//
// 必要なライブラリ(ライブラリマネージャで入れる): ArduinoHttpClient
// WiFiS3 は UNO R4 WiFi のボードパッケージに入っている
//
// 使う前に arduino_secrets.h.example を arduino_secrets.h という名前でコピーし、
// Wi-Fi の名前・パスワードと Mac の IP アドレスを書く

#include <WiFiS3.h>
#include <ArduinoHttpClient.h>
#include "arduino_secrets.h"

// ---------- ピン ----------
const int PIN_L = A0;   // 感圧センサ 左
const int PIN_C = A1;   // 感圧センサ 中央
const int PIN_R = A2;   // 感圧センサ 右
const int PIN_RED = 7;
const int PIN_YELLOW = 6;
const int PIN_GREEN = 5;

// LED を 5V 側につないでいるので、ピンを LOW にすると点灯する
const bool LED_ACTIVE_LOW = true;
// センサを逆向き(5V 側に抵抗)につないだときは true にする(押すほど値が大きくなるようにする)
const bool SENSOR_INVERT = false;

// ---------- 判定の基準(サーバーから CFG で上書きされる) ----------
int upThreshold = 150;              // 合計がこれより小さいと「頭が乗っていない」
unsigned long upHoldMs = 3000;      // その状態がこれだけ続いたら「起き上がり」
const unsigned long POSTURE_HOLD_MS = 1000;  // 向きが変わったと判断するまでの時間(ちらつき防止)
const unsigned long SEND_INTERVAL_MS = 200;

// ---------- 通信 ----------
const int SERVER_PORT = 3000;
WiFiClient wifi;
WebSocketClient ws(wifi, SERVER_IP, SERVER_PORT);
unsigned long lastConnectTry = 0;

// ---------- 状態 ----------
enum State { SUPINE, SIDE_L, SIDE_R, UP };
const char* STATE_NAMES[] = { "SUPINE", "SIDE_L", "SIDE_R", "UP" };

State current = UP;             // 電源を入れた直後は「乗っていない」から始める
State candidate = UP;           // 向きが変わりそうなときの候補
unsigned long candidateSince = 0;
unsigned long lowSince = 0;     // 合計が基準を下回り始めた時刻(0 なら下回っていない)

enum LedMode { LED_OFF, LED_BLINK, LED_GREEN, LED_RED };
LedMode ledMode = LED_OFF;

int valL = 0, valC = 0, valR = 0;
unsigned long lastSend = 0;

// ---------- LED ----------
void writeLed(int pin, bool on) {
  digitalWrite(pin, (on != LED_ACTIVE_LOW) ? HIGH : LOW);
}

void updateLeds() {
  bool blinkOn = (millis() / 500) % 2 == 0;
  writeLed(PIN_RED, ledMode == LED_RED);
  writeLed(PIN_YELLOW, ledMode == LED_BLINK && blinkOn);
  writeLed(PIN_GREEN, ledMode == LED_GREEN);
}

// ---------- センサ ----------
int readSensor(int pin) {
  long sum = 0;
  for (int i = 0; i < 4; i++) sum += analogRead(pin);
  int v = sum / 4;
  return SENSOR_INVERT ? 1023 - v : v;
}

State postureFromValues() {
  if (valC >= valL && valC >= valR) return SUPINE;
  return valL > valR ? SIDE_L : SIDE_R;
}

// ---------- 送信 ----------
void sendLine(const String& line) {
  if (!ws.connected()) return;
  ws.beginMessage(TYPE_TEXT);
  ws.print(line);
  ws.endMessage();
}

void sendEvent(const String& ev) {
  Serial.print("EVENT ");
  Serial.println(ev);
  sendLine("E," + ev);
}

// ---------- 状態の判定 ----------
void judge() {
  unsigned long now = millis();
  int sum = valL + valC + valR;

  if (sum < upThreshold) {
    // 頭が乗っていない。一定時間続いたら起き上がり
    if (lowSince == 0) lowSince = now;
    if (current != UP && now - lowSince >= upHoldMs) {
      current = UP;
      candidate = UP;
      ledMode = LED_BLINK;   // サーバーとつながっていなくても、本人には黄色の点滅で知らせる
      sendEvent("UP");
    }
    return;
  }

  // 頭が乗っている
  lowSince = 0;
  State p = postureFromValues();

  if (current == UP) {
    current = p;
    candidate = p;
    sendEvent("BACK");
    return;
  }

  if (p == current) {
    candidate = current;
    return;
  }
  if (p != candidate) {
    candidate = p;
    candidateSince = now;
  } else if (now - candidateSince >= POSTURE_HOLD_MS) {
    sendEvent(String("TURN,") + STATE_NAMES[current] + "," + STATE_NAMES[p]);
    current = p;
  }
}

// ---------- 受信 ----------
//   CFG,<起き上がりの基準>,<何ミリ秒続いたら起き上がりか>
//   LED,OFF | BLINK | GREEN | RED
void handleMessage(String msg) {
  msg.trim();
  Serial.print("RECV ");
  Serial.println(msg);

  if (msg.startsWith("CFG,")) {
    int a = msg.indexOf(',');
    int b = msg.indexOf(',', a + 1);
    if (b > a) {
      upThreshold = msg.substring(a + 1, b).toInt();
      upHoldMs = msg.substring(b + 1).toInt();
    }
  } else if (msg.startsWith("LED,")) {
    String m = msg.substring(4);
    if (m == "OFF") ledMode = LED_OFF;
    else if (m == "BLINK") ledMode = LED_BLINK;
    else if (m == "GREEN") ledMode = LED_GREEN;
    else if (m == "RED") ledMode = LED_RED;
  }
}

// ---------- 接続 ----------
void ensureConnected() {
  unsigned long now = millis();
  if (ws.connected()) return;
  if (now - lastConnectTry < 3000 && lastConnectTry != 0) return;
  lastConnectTry = now;

  if (WiFi.status() != WL_CONNECTED) {
    Serial.print("Connecting to WiFi: ");
    Serial.println(SECRET_SSID);
    WiFi.begin(SECRET_SSID, SECRET_PASS);
    if (WiFi.status() != WL_CONNECTED) return;
    Serial.print("WiFi OK, IP: ");
    Serial.println(WiFi.localIP());
  }

  Serial.print("Connecting to server: ");
  Serial.println(SERVER_IP);
  if (ws.begin("/arduino") == 0) {
    Serial.println("Server OK");
    sendLine("HELLO");
  } else {
    Serial.println("Server NG (is the Mac server running?)");
  }
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_RED, OUTPUT);
  pinMode(PIN_YELLOW, OUTPUT);
  pinMode(PIN_GREEN, OUTPUT);
  updateLeds();
}

void loop() {
  ensureConnected();

  // サーバーからのメッセージ
  if (ws.connected()) {
    int size = ws.parseMessage();
    if (size > 0) handleMessage(ws.readString());
  }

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

  updateLeds();
}
