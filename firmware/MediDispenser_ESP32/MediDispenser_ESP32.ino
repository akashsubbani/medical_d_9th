/*
  MediDispense - 3-tube Bluetooth medicine dispenser
  ESP32 DevKit V1 firmware
  --------------------------------------------------
  A web page (Chrome on Android or a laptop) connects over Bluetooth Low
  Energy, sends the patient's details and asks for a tablet from one of the
  three tubes. Each tube has an MG996R servo that turns 180 degrees to drop
  one tablet, then returns. A 20x4 I2C LCD shows the patient's name, age and
  the tablet that was dispensed. Patient details, tablet names and stock
  counts are saved in the ESP32's flash, so they survive a power cut.

  Board package: "esp32 by Espressif Systems" 2.x, 3.x or 4.x
  Board:         "ESP32 Dev Module"
  Library:       "LiquidCrystal I2C" by Frank de Brabander (Library Manager)

  Wiring (see README.md for the full table):
    Servo 1 signal  -> GPIO 13      Servo power: separate battery pack
    Servo 2 signal  -> GPIO 14      through a 5-6 V regulator (3 A or more)
    Servo 3 signal  -> GPIO 27
    LCD SDA -> GPIO 21, LCD SCL -> GPIO 22, LCD VCC -> 5 V, GND -> GND
    IMPORTANT: join the servo battery GND to the ESP32 GND.

  Bluetooth: Nordic UART Service, device name "MediDispense".
  The page sends text lines ending in '\n' (it may split a line across
  several BLE writes). Fields are separated by '|'.

    PING                       -> PONG
    GET                        -> PAT|..., TUBE|1|..., TUBE|2|..., TUBE|3|..., READY
    P|name|age|gender|id|note  save + show patient          -> OK|P
    CLR                        clear patient                -> OK|CLR
    T|n|tablet name            rename tube n (1-3)          -> OK|T|n
    K|n|count                  set tablets left in tube n   -> OK|K|n|count
    D|n                        dispense one from tube n     -> DISP|n|name  then DONE|n|name|left
                                                               or EMPTY|n / BUSY / ERR|...
    D|n|F                      dispense even if count says 0
    O|n                        open: servo n to the drop angle (180)   -> OK|O|n
    C|n                        close: servo n to the rest angle (0)    -> OK|C|n
    TEST|n                     open + close once, no tablet counted    -> OK|TEST|n
    TEST|0                     test cycle on all three, one after another
    A|n|close|open             set servo n's close and open angles (0-180),
                               saved in flash                          -> ANG|n|close|open
    SV|n|angle                 move servo n to angle (calibration)
    HOME                       all servos back to the rest angle
    M|1                        one-way mode (default): each dispense turns once,
                               start->open, the next one open->start, no return
    M|0                        return mode: start->open->start for every tablet
                                                                       -> MODE|0 or MODE|1
*/

#include <Arduino.h>
#include <esp_arduino_version.h>
#include <Wire.h>
#include <LiquidCrystal_I2C.h>
#include <Preferences.h>
#if ESP_ARDUINO_VERSION_MAJOR >= 4
  #include <BLE.h>          // unified BLE API (board package 4.x)
  #define NEW_BLE_API 1
#else
  #include <BLEDevice.h>    // classic BLEDevice API (board package 2.x / 3.x)
  #include <BLEServer.h>
  #include <BLEUtils.h>
  #include <BLE2902.h>
  #define NEW_BLE_API 0
#endif

// ---------------- Pins ----------------
const int SERVO_PINS[3] = {13, 14, 27};
const int PIN_SDA = 21;
const int PIN_SCL = 22;
const int PIN_STATUS_LED = 2;   // on-board blue LED: on = phone connected

// ---------------- Servo tuning ----------------
// MG996R: about 500 us = 0 deg and 2500 us = 180 deg. If a servo stops
// short of 180 deg or buzzes at the ends, narrow this range a little.
const int SERVO_MIN_US = 500;
const int SERVO_MAX_US = 2500;
// Default angles. They can be changed from the web app (Servo settings) and
// are then saved in flash, so these are only used on a fresh board.
const int DEFAULT_REST = 0;     // closed: pocket under the tube (loading)
const int DEFAULT_DROP = 180;   // open: pocket over the exit hole
int REST_ANGLE[3] = {DEFAULT_REST, DEFAULT_REST, DEFAULT_REST};
int DROP_ANGLE[3] = {DEFAULT_DROP, DEFAULT_DROP, DEFAULT_DROP};

// One-way mode: a dispense only turns the servo once (start -> open), and the
// next dispense turns it back (open -> start). Each turn drops one tablet.
// The side each servo is on is saved, so it carries on correctly after a
// power cut. Return mode (oneWay = false) goes out and back every time.
bool oneWay = true;
bool atOpen[3] = {false, false, false};
const int STEP_DEG = 3;          // sweep step; smaller = smoother, slower
const int STEP_MS = 8;           // delay per step  (180 deg in about 0.5 s)
const int HOLD_MS = 600;         // wait at the drop angle for the tablet to fall
const int SETTLE_MS = 300;       // wait after returning before the next job

// ---------------- Other settings ----------------
const char *BLE_NAME = "MediDispense";
const char *FW_VERSION = "1.4";   // the web app checks this to spot old firmware
const uint8_t LCD_COLS = 20, LCD_ROWS = 4;
const char *DEFAULT_TABLETS[3] = {"Paracetamol 500mg", "Cetirizine 10mg", "Vitamin C 500mg"};
const int DEFAULT_COUNT = 10;

// ---------------- BLE UART (Nordic UART Service UUIDs) ----------------
#define NUS_SERVICE "6E400001-B5A3-F393-E0A9-E50E24DCCA9E"
#define NUS_RX      "6E400002-B5A3-F393-E0A9-E50E24DCCA9E"  // page writes here
#define NUS_TX      "6E400003-B5A3-F393-E0A9-E50E24DCCA9E"  // board notifies here

#if NEW_BLE_API
BLEServer server;
BLECharacteristic txChar;
#else
BLEServer *server = nullptr;
BLECharacteristic *txChar = nullptr;
#endif
volatile bool phoneConnected = false;
bool wasConnected = false;

portMUX_TYPE rxMux = portMUX_INITIALIZER_UNLOCKED;
String rxBuffer;   // raw bytes from BLE, split into lines in loop()

// ---------------- State ----------------
LiquidCrystal_I2C *lcd = nullptr;
Preferences prefs;

struct Patient { String name, age, gender, id, note; } patient;
String tabletName[3];
int tabletCount[3];
int servoAngle[3];
int lastTube = -1;            // index of last dispensed tube, -1 = none
uint32_t lastDispenseAt = 0;

// ---------------- Custom LCD characters ----------------
byte CH_CROSS[8] = {0b00000, 0b01110, 0b01110, 0b11111, 0b11111, 0b01110, 0b01110, 0b00000};
byte CH_BT[8]    = {0b00110, 0b10101, 0b01110, 0b00100, 0b01110, 0b10101, 0b00110, 0b00000};
byte CH_PILL[8]  = {0b00000, 0b01110, 0b11011, 0b10001, 0b11111, 0b11111, 0b01110, 0b00000};

// ---------------- Helpers ----------------
void notify(const String &msg) {
  Serial.println("-> " + msg);
  if (!phoneConnected) return;
#if NEW_BLE_API
  txChar.setValue((const uint8_t *)msg.c_str(), msg.length());
  txChar.notify();
#else
  if (!txChar) return;
  txChar->setValue((uint8_t *)msg.c_str(), msg.length());
  txChar->notify();
#endif
  delay(8);  // give the BLE stack a moment between back-to-back notifications
}

// Keep only printable ASCII the LCD can draw, and cut to a length.
String clean(const String &s, unsigned maxLen) {
  String out;
  for (unsigned i = 0; i < s.length() && out.length() < maxLen; i++) {
    char c = s[i];
    if (c >= 32 && c <= 126 && c != '|') out += c;
  }
  out.trim();
  return out;
}

String fit(const String &s) {   // pad / cut to exactly one LCD row
  String out = s.substring(0, LCD_COLS);
  while (out.length() < LCD_COLS) out += ' ';
  return out;
}

int splitFields(const String &line, String *fields, int maxFields) {
  int n = 0, start = 0;
  while (n < maxFields) {
    int bar = line.indexOf('|', start);
    if (bar < 0 || n == maxFields - 1) { fields[n++] = line.substring(start); break; }
    fields[n++] = line.substring(start, bar);
    start = bar + 1;
  }
  return n;
}

// ---------------- Servos (LEDC PWM, no extra library) ----------------
const int PWM_FREQ = 50, PWM_BITS = 14;

uint32_t dutyForAngle(int angle) {
  angle = constrain(angle, 0, 180);
  int us = map(angle, 0, 180, SERVO_MIN_US, SERVO_MAX_US);
  return (uint32_t)us * ((1UL << PWM_BITS) - 1) / 20000UL;   // 20 ms period
}

void servoAttach(int i) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcAttach(SERVO_PINS[i], PWM_FREQ, PWM_BITS);
#else
  ledcSetup(i, PWM_FREQ, PWM_BITS);
  ledcAttachPin(SERVO_PINS[i], i);
#endif
}

void servoWrite(int i, int angle) {
#if ESP_ARDUINO_VERSION_MAJOR >= 3
  ledcWrite(SERVO_PINS[i], dutyForAngle(angle));
#else
  ledcWrite(i, dutyForAngle(angle));
#endif
  servoAngle[i] = angle;
}

// Sweep slowly instead of jumping: smaller current spikes, gentler on tablets.
void servoSweep(int i, int target) {
  target = constrain(target, 0, 180);
  int a = servoAngle[i];
  while (a != target) {
    if (a < target) a = min(a + STEP_DEG, target);
    else a = max(a - STEP_DEG, target);
    servoWrite(i, a);
    delay(STEP_MS);
  }
}

// ---------------- Storage ----------------
void loadSettings() {
  prefs.begin("medi", true);
  patient.name = prefs.getString("pname", "");
  patient.age = prefs.getString("page", "");
  patient.gender = prefs.getString("pgen", "");
  patient.id = prefs.getString("pid", "");
  patient.note = prefs.getString("pnote", "");
  for (int i = 0; i < 3; i++) {
    tabletName[i] = prefs.getString(("tn" + String(i)).c_str(), DEFAULT_TABLETS[i]);
    tabletCount[i] = prefs.getInt(("tc" + String(i)).c_str(), DEFAULT_COUNT);
    REST_ANGLE[i] = constrain(prefs.getInt(("ar" + String(i)).c_str(), DEFAULT_REST), 0, 180);
    DROP_ANGLE[i] = constrain(prefs.getInt(("ad" + String(i)).c_str(), DEFAULT_DROP), 0, 180);
    atOpen[i] = prefs.getBool(("po" + String(i)).c_str(), false);
  }
  oneWay = prefs.getBool("oneway", true);
  prefs.end();
}

void savePatient() {
  prefs.begin("medi", false);
  prefs.putString("pname", patient.name);
  prefs.putString("page", patient.age);
  prefs.putString("pgen", patient.gender);
  prefs.putString("pid", patient.id);
  prefs.putString("pnote", patient.note);
  prefs.end();
}

void saveAngles(int i) {
  prefs.begin("medi", false);
  prefs.putInt(("ar" + String(i)).c_str(), REST_ANGLE[i]);
  prefs.putInt(("ad" + String(i)).c_str(), DROP_ANGLE[i]);
  prefs.end();
}

void savePosition(int i) {
  prefs.begin("medi", false);
  prefs.putBool(("po" + String(i)).c_str(), atOpen[i]);
  prefs.end();
}

int currentSideAngle(int i) { return atOpen[i] ? DROP_ANGLE[i] : REST_ANGLE[i]; }

void saveTube(int i) {
  prefs.begin("medi", false);
  prefs.putString(("tn" + String(i)).c_str(), tabletName[i]);
  prefs.putInt(("tc" + String(i)).c_str(), tabletCount[i]);
  prefs.end();
}

// ---------------- LCD ----------------
uint8_t findLcdAddress() {
  const uint8_t candidates[] = {0x27, 0x3F, 0x20, 0x26, 0x38};
  for (uint8_t a : candidates) {
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) return a;
  }
  for (uint8_t a = 0x08; a < 0x78; a++) {   // anything else on the bus
    Wire.beginTransmission(a);
    if (Wire.endTransmission() == 0) return a;
  }
  return 0x27;
}

void lcdRow(uint8_t row, const String &text) {
  if (!lcd) return;
  lcd->setCursor(0, row);
  lcd->print(fit(text));
}

void drawScreen(const String &line2 = "", const String &line3 = "") {
  if (!lcd) return;
  if (patient.name.length() == 0) {
    lcdRow(0, "   MediDispense");
    lcd->setCursor(1, 0); lcd->write(byte(0));
    lcdRow(1, "No patient set");
    lcdRow(2, line2.length() ? line2 : String("Open the web app and"));
    lcdRow(3, line3.length() ? line3 : (phoneConnected ? String("enter patient info") : String("connect Bluetooth")));
  } else {
    lcdRow(0, patient.name.substring(0, 18));
    String r1 = "Age:" + (patient.age.length() ? patient.age : String("-"));
    if (patient.gender.length()) r1 += " " + patient.gender.substring(0, 1);
    if (patient.id.length()) r1 += " ID:" + patient.id;
    lcdRow(1, r1);
    if (line2.length() || line3.length()) {
      lcdRow(2, line2);
      lcdRow(3, line3);
    } else if (lastTube >= 0) {
      lcdRow(2, "Dispensed: Tube " + String(lastTube + 1));
      lcdRow(3, tabletName[lastTube]);
      lcd->setCursor(LCD_COLS - 1, 3); lcd->write(byte(2));
    } else {
      lcdRow(2, "Ready to dispense");
      lcdRow(3, phoneConnected ? String("App connected") : String("Waiting for app"));
    }
  }
  lcd->setCursor(LCD_COLS - 1, 0);
  if (phoneConnected) lcd->write(byte(1)); else lcd->print(' ');
}

// ---------------- Commands ----------------
bool busy = false;

void sendTube(int i) {
  notify("TUBE|" + String(i + 1) + "|" + tabletName[i] + "|" + String(tabletCount[i]));
}

void sendAngles(int i) {
  notify("ANG|" + String(i + 1) + "|" + String(REST_ANGLE[i]) + "|" + String(DROP_ANGLE[i]));
}

void sendAll() {
  notify("VER|" + String(FW_VERSION));
  notify("PAT|" + patient.name + "|" + patient.age + "|" + patient.gender + "|" +
         patient.id + "|" + patient.note);
  for (int i = 0; i < 3; i++) sendTube(i);
  for (int i = 0; i < 3; i++) sendAngles(i);
  notify("MODE|" + String(oneWay ? 1 : 0));
  notify("READY");
}

int tubeIndex(const String &s) {
  int n = s.toInt();
  return (n >= 1 && n <= 3) ? n - 1 : -1;
}

void dispense(int i, bool force) {
  if (busy) { notify("BUSY"); return; }
  if (tabletCount[i] <= 0 && !force) { notify("EMPTY|" + String(i + 1)); return; }
  busy = true;
  notify("DISP|" + String(i + 1) + "|" + tabletName[i]);
  drawScreen("Dispensing Tube " + String(i + 1), tabletName[i]);

  if (oneWay) {
    // Turn once to the other side and stay there.
    atOpen[i] = !atOpen[i];
    servoSweep(i, currentSideAngle(i));
    savePosition(i);
    delay(SETTLE_MS);
  } else {
    servoSweep(i, DROP_ANGLE[i]);
    delay(HOLD_MS);
    servoSweep(i, REST_ANGLE[i]);
    atOpen[i] = false;
    delay(SETTLE_MS);
  }

  if (tabletCount[i] > 0) tabletCount[i]--;
  saveTube(i);
  lastTube = i;
  lastDispenseAt = millis();
  drawScreen();
  notify("DONE|" + String(i + 1) + "|" + tabletName[i] + "|" + String(tabletCount[i]));
  busy = false;
}

void handleLine(String line) {
  line.trim();
  if (line.length() == 0) return;
  Serial.println("<- " + line);
  String f[6];
  int n = splitFields(line, f, 6);
  String cmd = f[0];
  cmd.toUpperCase();

  if (cmd == "PING") notify("PONG");
  else if (cmd == "GET") sendAll();
  else if (cmd == "P") {
    patient.name = clean(n > 1 ? f[1] : "", 18);
    patient.age = clean(n > 2 ? f[2] : "", 3);
    patient.gender = clean(n > 3 ? f[3] : "", 10);
    patient.id = clean(n > 4 ? f[4] : "", 8);
    patient.note = clean(n > 5 ? f[5] : "", 60);
    savePatient();
    lastTube = -1;
    drawScreen();
    notify("OK|P");
  }
  else if (cmd == "CLR") {
    patient = Patient();
    savePatient();
    lastTube = -1;
    drawScreen();
    notify("OK|CLR");
  }
  else if (cmd == "T" && n >= 3) {
    int i = tubeIndex(f[1]);
    String name = clean(f[2], 19);
    if (i < 0 || name.length() == 0) { notify("ERR|T"); return; }
    tabletName[i] = name;
    saveTube(i);
    drawScreen();
    notify("OK|T|" + String(i + 1));
    sendTube(i);
  }
  else if (cmd == "K" && n >= 3) {
    int i = tubeIndex(f[1]);
    if (i < 0) { notify("ERR|K"); return; }
    tabletCount[i] = constrain(f[2].toInt(), 0, 999);
    saveTube(i);
    notify("OK|K|" + String(i + 1) + "|" + String(tabletCount[i]));
    sendTube(i);
  }
  else if (cmd == "D" && n >= 2) {
    int i = tubeIndex(f[1]);
    if (i < 0) { notify("ERR|D"); return; }
    String flag = n > 2 ? f[2] : "";
    flag.toUpperCase();
    dispense(i, flag == "F");
  }
  else if (cmd == "A" && n >= 4) {
    int i = tubeIndex(f[1]);
    if (i < 0 || busy) { notify("ERR|A"); return; }
    REST_ANGLE[i] = constrain(f[2].toInt(), 0, 180);
    DROP_ANGLE[i] = constrain(f[3].toInt(), 0, 180);
    Serial.printf("Servo %d: start %d, open %d (turns %d deg)\n", i + 1, REST_ANGLE[i], DROP_ANGLE[i], abs(DROP_ANGLE[i] - REST_ANGLE[i]));
    saveAngles(i);
    servoSweep(i, oneWay ? currentSideAngle(i) : REST_ANGLE[i]);   // apply the new angles
    sendAngles(i);
  }
  else if (cmd == "SV" && n >= 3) {
    int i = tubeIndex(f[1]);
    if (i < 0 || busy) { notify("ERR|SV"); return; }
    servoSweep(i, f[2].toInt());
    notify("OK|SV|" + String(i + 1) + "|" + String(servoAngle[i]));
  }
  else if ((cmd == "O" || cmd == "C") && n >= 2) {
    int i = tubeIndex(f[1]);
    if (i < 0 || busy) { notify("ERR|" + cmd); return; }
    busy = true;
    drawScreen("Servo test", "Tube " + String(i + 1) + (cmd == "O" ? " open" : " closed"));
    servoSweep(i, cmd == "O" ? DROP_ANGLE[i] : REST_ANGLE[i]);
    atOpen[i] = (cmd == "O");
    savePosition(i);
    busy = false;
    notify("OK|" + cmd + "|" + String(i + 1));
  }
  else if (cmd == "TEST" && n >= 2) {
    int t = f[1].toInt();
    if (t < 0 || t > 3 || busy) { notify("ERR|TEST"); return; }
    busy = true;
    for (int i = (t == 0 ? 0 : t - 1); i < (t == 0 ? 3 : t); i++) {
      drawScreen("Servo test", "Tube " + String(i + 1) + " open/close");
      // Swing to the other side and back to where it was.
      servoSweep(i, atOpen[i] ? REST_ANGLE[i] : DROP_ANGLE[i]);
      delay(HOLD_MS);
      servoSweep(i, currentSideAngle(i));
      delay(SETTLE_MS);
      notify("OK|TEST|" + String(i + 1));
    }
    busy = false;
    drawScreen();
  }
  else if (cmd == "HOME") {
    for (int i = 0; i < 3; i++) { servoSweep(i, REST_ANGLE[i]); atOpen[i] = false; savePosition(i); }
    notify("OK|HOME");
  }
  else if (cmd == "M" && n >= 2) {
    oneWay = f[1].toInt() != 0;
    prefs.begin("medi", false);
    prefs.putBool("oneway", oneWay);
    prefs.end();
    if (!oneWay) {   // return mode always rests at the start angle
      for (int i = 0; i < 3; i++) { servoSweep(i, REST_ANGLE[i]); atOpen[i] = false; savePosition(i); }
    }
    notify("MODE|" + String(oneWay ? 1 : 0));
  }
  else notify("ERR|UNKNOWN|" + cmd);
}

// ---------------- BLE setup ----------------
void queueIncoming(const String &v) {
  portENTER_CRITICAL(&rxMux);
  if (rxBuffer.length() < 2048) rxBuffer += v;
  portEXIT_CRITICAL(&rxMux);
}

#if NEW_BLE_API
static const BLEUUID SVC_UUID(NUS_SERVICE);
static const BLEUUID RX_UUID(NUS_RX);
static const BLEUUID TX_UUID(NUS_TX);

void setupBle() {
  BLE.begin(BLE_NAME);
  server = BLE.createServer();
  server.onConnect([](BLEServer &, const BLEConnInfo &) { phoneConnected = true; });
  server.onDisconnect([](BLEServer &, const BLEConnInfo &, uint8_t) { phoneConnected = false; });
  server.advertiseOnDisconnect(true);
  BLEService svc = server.createService(SVC_UUID);
  txChar = svc.createCharacteristic(TX_UUID, BLEProperty::Notify, BLEPermission::None);
  BLECharacteristic rx = svc.createCharacteristic(
      RX_UUID, BLEProperty::Write | BLEProperty::WriteNR, BLEPermission::WriteOpen);
  rx.onWrite([](BLECharacteristic &c, const BLEConnInfo &) { queueIncoming(c.getStringValue()); });
  server.start();
  BLE.getAdvertising().addServiceUUID(SVC_UUID);
  BLE.startAdvertising();
}
void restartAdvertising() { BLE.startAdvertising(); }

#else
class ServerCallbacks : public BLEServerCallbacks {
  void onConnect(BLEServer *) override { phoneConnected = true; }
  void onDisconnect(BLEServer *) override { phoneConnected = false; }
};

class RxCallbacks : public BLECharacteristicCallbacks {
  void onWrite(BLECharacteristic *c) override {
    queueIncoming(String(c->getValue().c_str()));  // std::string on 2.x, String on 3.x
  }
};

void setupBle() {
  BLEDevice::init(BLE_NAME);
  server = BLEDevice::createServer();
  server->setCallbacks(new ServerCallbacks());
  BLEService *svc = server->createService(NUS_SERVICE);
  txChar = svc->createCharacteristic(NUS_TX, BLECharacteristic::PROPERTY_NOTIFY);
  txChar->addDescriptor(new BLE2902());
  BLECharacteristic *rx = svc->createCharacteristic(
      NUS_RX, BLECharacteristic::PROPERTY_WRITE | BLECharacteristic::PROPERTY_WRITE_NR);
  rx->setCallbacks(new RxCallbacks());
  svc->start();
  BLEAdvertising *adv = BLEDevice::getAdvertising();
  adv->addServiceUUID(NUS_SERVICE);
  adv->setScanResponse(true);
  BLEDevice::startAdvertising();
}
void restartAdvertising() { BLEDevice::startAdvertising(); }
#endif

// ---------------- Arduino entry points ----------------
String serialLine;

void setup() {
  Serial.begin(115200);
  pinMode(PIN_STATUS_LED, OUTPUT);
  digitalWrite(PIN_STATUS_LED, LOW);

  loadSettings();

  for (int i = 0; i < 3; i++) {
    servoAttach(i);
    servoWrite(i, oneWay ? currentSideAngle(i) : REST_ANGLE[i]);   // stay where it was before power off
    delay(250);   // start the servos one at a time to spare the regulator
  }

  Wire.begin(PIN_SDA, PIN_SCL);
  uint8_t addr = findLcdAddress();
  Serial.printf("LCD at I2C address 0x%02X\n", addr);
  lcd = new LiquidCrystal_I2C(addr, LCD_COLS, LCD_ROWS);
  lcd->init();
  lcd->backlight();
  lcd->createChar(0, CH_CROSS);
  lcd->createChar(1, CH_BT);
  lcd->createChar(2, CH_PILL);
  lcd->clear();
  drawScreen();

  setupBle();
  Serial.println("MediDispense ready. Advertising as " + String(BLE_NAME));
  Serial.println("Type commands here too, e.g. D|1  or  SV|2|90");
}

void loop() {
  // Connection changes: LED, LCD icon, re-advertise after a disconnect.
  if (phoneConnected != wasConnected) {
    wasConnected = phoneConnected;
    digitalWrite(PIN_STATUS_LED, phoneConnected ? HIGH : LOW);
    if (!phoneConnected) { delay(300); restartAdvertising(); }
    if (!busy) drawScreen();
  }

  // Take complete lines out of the BLE buffer.
  String pending;
  portENTER_CRITICAL(&rxMux);
  int nl = rxBuffer.lastIndexOf('\n');
  if (nl >= 0) {
    pending = rxBuffer.substring(0, nl + 1);
    rxBuffer.remove(0, nl + 1);
  }
  portEXIT_CRITICAL(&rxMux);
  int start = 0;
  while (start < (int)pending.length()) {
    int end = pending.indexOf('\n', start);
    if (end < 0) end = pending.length();
    handleLine(pending.substring(start, end));
    start = end + 1;
  }

  // The same commands from the Serial Monitor, for bench testing.
  while (Serial.available()) {
    char c = Serial.read();
    if (c == '\n' || c == '\r') { handleLine(serialLine); serialLine = ""; }
    else if (serialLine.length() < 200) serialLine += c;
  }

  delay(5);
}
