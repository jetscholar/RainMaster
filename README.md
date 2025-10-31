# 🌿 RainMaster: Smart Garden Watering Controller

A 4-zone smart irrigation controller for 24 VAC sprinkler valves, designed to integrate seamlessly with the cisOne ecosystem.  
Built on the **ESP32-S3-WROOM-1** DevKit, RainMaster automates watering using **soil-moisture** and **rain** sensors with RESTful control, OTA updates, and API-key security.

---

## ⚙️ Features

- ✅ 4 independent sprinkler zones (24 VAC solenoids)
- 🌦️ Automatic rain & soil moisture lockout
- 🧠 Timed runs and manual zone control
- 🔒 API key authentication on all routes
- 🔄 OTA firmware updates
- 💾 EEPROM-based reboot logging and reconnect counter
- 🔌 Safe default state (all relays OFF)
- 📡 Static IP network configuration (172.16.2.202)
- 🧰 Designed for cisOne integration or standalone operation

---

## 🧩 Hardware Overview

| Component | Description |
|------------|-------------|
| **MCU** | ESP32-S3-WROOM-1 DevKitC-1 |
| **Valves** | 4× 24 VAC solenoid sprinkler valves |
| **Relay Board** | 4-channel, 5 V, opto-isolated (active LOW) |
| **Rain Sensor** | Digital leaf / tipping bucket, active LOW |
| **Soil Sensor** | Capacitive analog probe (3.3 V type) |
| **Power** | 5 V buck for logic, 24 VAC transformer for valves |
| **Protection** | 100 Ω + 0.1 µF RC snubber or MOV per valve |

---

## 🧱 Project Structure

```

RainMaster/
├─ platformio.ini
├─ include/
│  └─ env.h              # Network, pins, calibration
└─ src/
└─ main.cpp           # Core logic, OTA, HTTP routes

````

---

## ⚙️ PlatformIO Configuration

```ini
[platformio]
default_envs = esp32-s3-devkitc-1

[env:esp32-s3-devkitc-1]
platform = espressif32@6.5.0
board   = esp32-s3-devkitc-1
framework = arduino
monitor_speed = 115200
upload_speed  = 921600

build_flags =
  -DCORE_DEBUG_LEVEL=3
  -DCONFIG_ARDUINO_ISR_IRAM=1

lib_deps =
  bblanchon/ArduinoJson@^7
````

---

## 🌐 Network Configuration (in `env.h`)

```cpp
#define STATIC_IP      "172.16.2.202"
#define GATEWAY_IP     "172.16.2.1"
#define SUBNET_MASK    "255.255.255.0"
#define DNS_IP         "1.1.1.1"
#define WIFI_SSID      "SSID"
#define WIFI_PASS      "secure-password"
#define HOSTNAME       "garden-water"
#define API_KEY        "garden-key"
#define OTA_PASSWORD   "secure-OTA"
```

---

## 🖥️ API Endpoints

| Method   | Endpoint                      | Description                                                     |
| -------- | ----------------------------- | --------------------------------------------------------------- |
| **GET**  | `/health`                     | Simple health check                                             |
| **GET**  | `/status`                     | Returns zones, soil %, rain, uptime, and Wi-Fi RSSI             |
| **GET**  | `/soil`                       | Forces a soil sensor refresh                                    |
| **POST** | `/water/all_off`              | Turns all zones off                                             |
| **POST** | `/water/zone?zone=1&state=on` | Turns zone 1 on/off (header: `x-api-key`)                       |
| **POST** | `/water/run`                  | Timed run — body `{ "key":"garden-key","zone":1,"minutes":10 }` |
| **POST** | `/reset_log`                  | Clears reconnect failure counter                                |
| **POST** | `/reboot`                     | Restarts the controller                                         |

---

## 🔒 Authentication

All POST routes require the header or body key:

```
x-api-key: garden-key
```

or in JSON:

```json
{ "key": "garden-key" }
```

---

## 🧠 Soil & Rain Logic

* **Soil moisture:** Reads every 30 s (median-filtered)

  * 0 % = dry (`SOIL_DRY_MV` = 2500 mV)
  * 100 % = wet (`SOIL_WET_MV` = 1100 mV)
  * Block watering if ≥ `SOIL_WET_THRESHOLD` (55 %)
* **Rain sensor:** Active LOW; any rain signal blocks watering
* **Failsafe:** When rain or soil block triggers, zones remain off

---

## 🧾 EEPROM Logging

| Address | Purpose                      |
| ------- | ---------------------------- |
| 0       | Reboot flag                  |
| 1       | Reboot reason                |
| 2       | Reconnect failure count      |
| 10–13   | Last run minutes (zones 1–4) |

Reset the reconnect counter via `/reset_log`.

---

## 🔌 Wiring Overview

**24 VAC path:**

* Transformer one lead → COM rail (shared to each valve)
* Other lead → relay **COM** (daisy-chain across all relays)
* Each relay **NO** → valve hot lead

**Logic:**

* 5 V → relay VCC
* GND shared between ESP32 and relay board
* GPIO 4-7 → IN1-IN4
* Rain sensor → GPIO 8 (active LOW)
* Soil sensor → GPIO 1 (ADC1)

Add RC snubber or MOV across each valve for relay protection.

---

## 🔄 OTA Update

1. Ensure device is online at `172.16.2.202`
2. Run PlatformIO → **Upload Using OTA**
   or use `pio run -t upload --upload-port 172.16.2.202`
3. OTA password: **`jest*88BuV`**

---

## 🧪 Example Commands

```bash
# Check status
curl http://172.16.2.202:7005/status

# Start zone 1 manually
curl -X POST "http://172.16.2.202:7005/water/zone?zone=1&state=on" -H "x-api-key: garden-key"

# Timed run (zone 3, 12 min)
curl -X POST http://172.16.2.202:7005/water/run \
     -H "Content-Type: application/json" \
     -d '{"key":"garden-key","zone":3,"minutes":12}'

# Turn all zones off
curl -X POST http://172.16.2.202:7005/water/all_off -H "x-api-key: garden-key"
```

---

## 🧰 Maintenance

* **Reboot** via `/reboot`
* **Clear reconnect log** via `/reset_log`
* **All relays default OFF** at boot or Wi-Fi fail
* OTA & manual upload supported
* Safe for 24 VAC sprinkler systems

---

## 🏡 Built for cisOne

RainMaster complements the **cisOne** environment as the garden automation node — reporting soil and rain data and responding to agent-driven watering commands.
Built with ❤️ in Canberra, Australia 🇦🇺

---

