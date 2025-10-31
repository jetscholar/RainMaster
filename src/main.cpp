#include <Arduino.h>
#include <WiFi.h>
#include <WebServer.h>
#include <ArduinoJson.h>
#include <ArduinoOTA.h>
#include <EEPROM.h>
#include <esp_system.h>
#include "env.h"

// ---- Globals ----
WebServer server(HTTP_PORT);

struct Zone { uint8_t pin; bool on; uint32_t offAtMs; } zones[4];

bool rainDetected = false;
uint8_t soilPercent = 0;
uint32_t lastSoilMs = 0;

// Reconnect backoff
unsigned long lastCheck = 0;
const unsigned long checkInterval = 30000;
unsigned long reconnectBackoff = BACKOFF_INITIAL_MS;
unsigned long lastReconnectAttempt = 0;

// ---- Helpers (EEPROM/Reset) ----
static const uint8_t FLAG_SET = 0xAA;

const char* resetReasonText(esp_reset_reason_t r){
  switch(r){
    case ESP_RST_POWERON:   return "Power on";
    case ESP_RST_EXT:       return "External reset";
    case ESP_RST_SW:        return "Software/System restart";
    case ESP_RST_PANIC:     return "Exception/Panic";
    case ESP_RST_INT_WDT:   return "Interrupt WDT";
    case ESP_RST_TASK_WDT:  return "Task WDT";
    case ESP_RST_WDT:       return "Other WDT";
    case ESP_RST_DEEPSLEEP: return "Deepsleep";
    case ESP_RST_BROWNOUT:  return "Brownout";
    default:                return "Unknown";
  }
}

void eepromWriteByte(int addr, uint8_t v){ EEPROM.write(addr, v); }
uint8_t eepromReadByte(int addr) { return EEPROM.read(addr); }

// ---- Relay control ----
inline void deactivateAll(){
  digitalWrite(RELAY1, HIGH);
  digitalWrite(RELAY2, HIGH);
  digitalWrite(RELAY3, HIGH);
  digitalWrite(RELAY4, HIGH);
}

void setupRelays(){
  pinMode(RELAY1, OUTPUT); digitalWrite(RELAY1, HIGH);
  pinMode(RELAY2, OUTPUT); digitalWrite(RELAY2, HIGH);
  pinMode(RELAY3, OUTPUT); digitalWrite(RELAY3, HIGH);
  pinMode(RELAY4, OUTPUT); digitalWrite(RELAY4, HIGH);
  if (RELAY_ENABLE_PIN >= 0) {
    pinMode(RELAY_ENABLE_PIN, OUTPUT);
    digitalWrite(RELAY_ENABLE_PIN, HIGH); // power relays after boot
  }
}

bool anyZoneOn(){
  for (auto &z : zones) if (z.on) return true;
  return false;
}

void setAllOff(){
  for (auto &z : zones){ digitalWrite(z.pin, HIGH); z.on=false; z.offAtMs=0; }
}

// ---- Soil sensor ----
static int cmp_u16(const void* a, const void* b){ return (*(uint16_t*)a) - (*(uint16_t*)b); }

uint16_t readSoilMilliVoltsOnce(){
  return analogReadMilliVolts(PIN_SOIL);
}

uint8_t computeSoilPercent(uint16_t mv){
  long span = (long)SOIL_DRY_MV - (long)SOIL_WET_MV;
  if (span == 0) return 0;
  long num  = (long)SOIL_DRY_MV - (long)mv;
  long pct  = (num * 100L) / span;
  if (pct < 0) pct = 0; if (pct > 100) pct = 100;
  return (uint8_t)pct;
}

void refreshSoil(){
  uint16_t buf[SOIL_SAMPLES];
  for (int i=0;i<SOIL_SAMPLES;i++){ buf[i]=readSoilMilliVoltsOnce(); delay(5); }
  qsort(buf, SOIL_SAMPLES, sizeof(uint16_t), cmp_u16);
  uint16_t mv = buf[SOIL_SAMPLES/2];
  soilPercent = computeSoilPercent(mv);
}

// ---- Wi-Fi & OTA ----
void connectWiFi(){
  WiFi.mode(WIFI_STA);
  IPAddress ip, gw, mask, dns;
  ip.fromString(STATIC_IP); gw.fromString(GATEWAY_IP);
  mask.fromString(SUBNET_MASK); dns.fromString(DNS_IP);
  WiFi.config(ip, gw, mask, dns);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED){ delay(300); }
}

void checkConnectivity(){
  if (WiFi.status() == WL_CONNECTED) return;
  if (millis() - lastReconnectAttempt < reconnectBackoff) return;
  lastReconnectAttempt = millis();

  Serial.printf("WiFi down. Reconnecting (backoff: %lu ms)\n", reconnectBackoff);
  WiFi.disconnect(true, true);
  WiFi.begin(WIFI_SSID, WIFI_PASS);

  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < 10000) { delay(500); Serial.print("."); }
  Serial.println();

  if (WiFi.status() == WL_CONNECTED){
    Serial.println("WiFi reconnected ✅");
    reconnectBackoff = BACKOFF_INITIAL_MS;
  } else {
    Serial.println("Reconnect failed.");
    uint8_t prev = eepromReadByte(EE_RECONNECT_FAIL_ADDR);
    eepromWriteByte(EE_RECONNECT_FAIL_ADDR, prev+1);
    EEPROM.commit();
    deactivateAll(); // safe state
    reconnectBackoff = min<unsigned long>(reconnectBackoff*2UL, BACKOFF_MAX_MS);
  }
}

// ---- Auth ----
bool keyOKFromHeader(){
  if (!server.hasHeader("x-api-key")) return false;
  return server.header("x-api-key") == API_KEY;
}
bool keyOKFromBody(const JsonDocument& doc){
  return doc.containsKey("key") && doc["key"].as<String>() == API_KEY;
}
bool authOK(const JsonDocument* doc=nullptr){
  if (keyOKFromHeader()) return true;
  if (doc) return keyOKFromBody(*doc);
  return false;
}

// ---- Routes ----
void handleHealth(){ server.send(200, "text/plain", "OK"); }

void handleStatus(){
  DynamicJsonDocument d(256);
  JsonArray zs = d.createNestedArray("zones");
  for (int i=0;i<4;i++){ JsonObject o = zs.createNestedObject(); o["id"]=i+1; o["on"]=zones[i].on; }
  d["rain"]       = (digitalRead(PIN_RAIN)==LOW);
  d["soilPercent"]= soilPercent;
  d["wifiRSSI"]   = WiFi.RSSI();
  d["uptime"]     = (uint32_t)(millis()/1000);

  // reboot info
  if (eepromReadByte(EE_REBOOT_FLAG_ADDR)==FLAG_SET){
    d["reboot_reason"] = (const char*)resetReasonText((esp_reset_reason_t)eepromReadByte(EE_REBOOT_REASON_ADDR));
  } else {
    d["reboot_reason"] = "N/A";
  }
  d["reconnect_failures"] = eepromReadByte(EE_RECONNECT_FAIL_ADDR);

  String out; serializeJson(d,out);
  server.send(200, "application/json", out);
}

void handleHelp(){
  server.send(200, "application/json",
    R"({"routes":["/health","/status","/help","/soil","/water/zone?zone=&state=","/water/run","/water/all_off","/reset_log","/reboot"]})");
}

void handleSoil(){
  refreshSoil();
  DynamicJsonDocument d(64);
  d["soilPercent"]=soilPercent;
  String out; serializeJson(d,out);
  server.send(200,"application/json", out);
}

void handleAllOff(){
  if (!keyOKFromHeader()) { server.send(401); return; }
  setAllOff();
  server.send(200,"application/json","{\"ok\":true}");
}

void handleZoneToggle(){
  // POST /water/zone?zone=1&state=on|off
  if (!keyOKFromHeader()) { server.send(401); return; }
  if (!server.hasArg("zone") || !server.hasArg("state")) { server.send(400); return; }

  int z = server.arg("zone").toInt();
  String st = server.arg("state");
  if (z<1 || z>4) { server.send(400); return; }
  int i = z-1;

  if (st=="on"){
    // lockouts
    bool rain = (digitalRead(PIN_RAIN)==LOW);
    refreshSoil();
    if (rain){ server.send(409,"application/json","{\"blocked\":\"rain\"}"); return; }
    if (soilPercent >= SOIL_WET_THRESHOLD){ server.send(409,"application/json","{\"blocked\":\"soil_wet\"}"); return; }

    if (anyZoneOn()) setAllOff();
    digitalWrite(zones[i].pin, LOW); zones[i].on=true; zones[i].offAtMs=0;
    server.send(200,"application/json","{\"ok\":true}");
  } else if (st=="off"){
    digitalWrite(zones[i].pin, HIGH); zones[i].on=false; zones[i].offAtMs=0;
    server.send(200,"application/json","{\"ok\":true}");
  } else {
    server.send(400);
  }
}

void handleRun(){
  // POST /water/run  body: {"key":"...","zone":1,"minutes":10}
  if (!server.hasArg("plain")) { server.send(400, "application/json", "{\"error\":\"No body\"}"); return; }
  DynamicJsonDocument doc(256);
  if (deserializeJson(doc, server.arg("plain"))) { server.send(400, "application/json", "{\"error\":\"Bad JSON\"}"); return; }
  if (!authOK(&doc)) { server.send(403, "application/json", "{\"error\":\"Invalid key\"}"); return; }

  int z = doc["zone"] | 0;
  int m = doc["minutes"] | 0;
  if (z<1 || z>4 || m<=0 || m>MAX_ZONE_MIN){ server.send(400, "application/json", "{\"error\":\"Bad params\"}"); return; }

  bool rain = (digitalRead(PIN_RAIN)==LOW);
  refreshSoil();
  if (rain){ server.send(409,"application/json","{\"blocked\":\"rain\"}"); return; }
  if (soilPercent >= SOIL_WET_THRESHOLD){ server.send(409,"application/json","{\"blocked\":\"soil_wet\"}"); return; }

  setAllOff();
  int i=z-1;
  digitalWrite(zones[i].pin, LOW); zones[i].on=true; zones[i].offAtMs = millis() + (uint32_t)m*60UL*1000UL;

  // store last run minutes
  int addr = (i==0)?EE_LAST_RUN_Z1_ADDR:(i==1)?EE_LAST_RUN_Z2_ADDR:(i==2)?EE_LAST_RUN_Z3_ADDR:EE_LAST_RUN_Z4_ADDR;
  eepromWriteByte(addr, (uint8_t)min(m,255));
  EEPROM.commit();

  String msg = String("{\"ok\":true,\"minutes\":")+m+"}";
  server.send(200,"application/json", msg);
}

void handleResetLog(){
  if (!server.hasArg("plain")) { server.send(400, "application/json", "{\"error\":\"No body\"}"); return; }
  DynamicJsonDocument doc(64);
  if (deserializeJson(doc, server.arg("plain"))) { server.send(400, "application/json", "{\"error\":\"Bad JSON\"}"); return; }
  if (!authOK(&doc)) { server.send(403, "application/json", "{\"error\":\"Invalid key\"}"); return; }

  eepromWriteByte(EE_RECONNECT_FAIL_ADDR, 0);
  EEPROM.commit();
  server.send(200, "application/json", "{\"status\":\"reconnect log cleared\"}");
}

void handleReboot(){
  if (!keyOKFromHeader()) { server.send(401); return; }
  server.send(200, "application/json", "{\"status\":\"rebooting\"}");
  delay(50);
  ESP.restart();
}

// ---- Setup & Loop ----
void setup(){
  Serial.begin(115200);
  delay(100);

  if (RELAY_ENABLE_PIN >= 0){
    pinMode(RELAY_ENABLE_PIN, OUTPUT);
    digitalWrite(RELAY_ENABLE_PIN, LOW);
    delay(800);
    digitalWrite(RELAY_ENABLE_PIN, HIGH);
  }

  EEPROM.begin(EEPROM_SIZE);

  // record reset reason
  eepromWriteByte(EE_REBOOT_FLAG_ADDR, FLAG_SET);
  eepromWriteByte(EE_REBOOT_REASON_ADDR, (uint8_t)esp_reset_reason());
  EEPROM.commit();

  connectWiFi();
  Serial.printf("WiFi %s, IP: %s\n", WiFi.status()==WL_CONNECTED?"up":"down", WiFi.localIP().toString().c_str());

  // Pins
  setupRelays();
  pinMode(PIN_RAIN, INPUT_PULLUP);
  analogReadResolution(12);

  // Zones map
  zones[0] = {RELAY1,false,0};
  zones[1] = {RELAY2,false,0};
  zones[2] = {RELAY3,false,0};
  zones[3] = {RELAY4,false,0};

  // First soil read
  refreshSoil(); lastSoilMs = millis();

  // HTTP routes
  server.on("/health", HTTP_GET, handleHealth);
  server.on("/status", HTTP_GET, handleStatus);
  server.on("/help",   HTTP_GET, handleHelp);
  server.on("/soil",   HTTP_GET, handleSoil);
  server.on("/water/all_off", HTTP_POST, handleAllOff);
  server.on("/water/zone",    HTTP_POST, handleZoneToggle); // ?zone=&state=
  server.on("/water/run",     HTTP_POST, handleRun);
  server.on("/reset_log",     HTTP_POST, handleResetLog);
  server.on("/reboot",        HTTP_POST, handleReboot);
  server.begin();
  Serial.println("HTTP server started");

  // OTA
  ArduinoOTA.setHostname(HOSTNAME);
  ArduinoOTA.setPassword(OTA_PASSWORD);
  ArduinoOTA.onStart([](){ Serial.println("OTA Start"); });
  ArduinoOTA.onEnd([](){ Serial.println("\nOTA End"); });
  ArduinoOTA.onProgress([](unsigned int p, unsigned int t){ Serial.printf("OTA %u%%\r", (p/(t/100))); });
  ArduinoOTA.onError([](ota_error_t e){
    Serial.printf("OTA Error[%u]\n", e);
  });
  ArduinoOTA.begin();
}

void loop(){
  server.handleClient();
  ArduinoOTA.handle();

  // periodic Wi-Fi check
  if (millis() - lastCheck > checkInterval){
    lastCheck = millis();
    checkConnectivity();
  }

  // periodic soil refresh
  uint32_t now = millis();
  if (now - lastSoilMs >= SOIL_READ_PERIOD_MS){ refreshSoil(); lastSoilMs = now; }

  // timed auto-off
  for (auto &z : zones){
    if (z.on && z.offAtMs && now >= z.offAtMs){
      digitalWrite(z.pin, HIGH); z.on=false; z.offAtMs=0;
    }
  }
}
