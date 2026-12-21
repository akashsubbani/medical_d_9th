# MediDispense: 3-tube Bluetooth medicine dispenser

An ESP32 DevKit V1 drives three MG996R servos. Each servo sits under a 3D-printed tube of stacked tablets and turns 180 degrees to drop one tablet. A web page connects to the ESP32 over Bluetooth Low Energy, sends the patient's details, and asks for a tablet from tube 1, 2 or 3. A 20x4 I2C LCD on the dispenser shows the patient's name, age and the tablet that was given. Every patient and every dose is saved in the web app's history, online if a database is connected.

| Part | What it does |
|---|---|
| `index.html`, `styles.css`, `js/` | **Frontend**: the web app (no build step) |
| `api/` | **Backend**: Vercel serverless functions that save patients and dosage history in a Redis database |
| `firmware/MediDispenser_ESP32/` | **ESP32 code**: Bluetooth, servos, LCD, saved settings |
| `tests/` | `npm test` runs 19 protocol and API tests; `node tests/dev_server.js` runs the whole site locally |

> Prototype for learning and demos, not a certified medical device.

---

## 1. Wiring

| From | To | Notes |
|---|---|---|
| Servo 1 signal (orange) | GPIO 13 | Tube 1 |
| Servo 2 signal (orange) | GPIO 14 | Tube 2 |
| Servo 3 signal (orange) | GPIO 27 | Tube 3 |
| All servo red wires | Servo regulator OUT + (5 to 6 V) | Use a buck converter rated **3 A or more** (e.g. XL4015 / LM2596 5 A module) |
| All servo brown wires | Servo regulator OUT - | |
| LCD SDA | GPIO 21 | I2C backpack (PCF8574) on the LCD |
| LCD SCL | GPIO 22 | |
| LCD VCC | ESP32 VIN (5 V) | Or the ESP regulator's 5 V output |
| LCD GND | ESP32 GND | |
| ESP battery regulator OUT + | ESP32 VIN | 5 V (or 3.3 V into the 3V3 pin, not both) |
| **Servo GND** | **ESP32 GND** | **Must be joined**, or the servos will jitter or not move |

Tips:
- Put a 470 to 1000 uF capacitor across the servo supply, close to the servos. MG996R pulls big current spikes.
- The firmware only moves one servo at a time and sweeps instead of jumping, to keep the current down.
- The LCD address (0x27 or 0x3F) is found automatically. If the screen is lit but blank, turn the blue contrast screw on the backpack.

### How a dispense moves

By default each dispense turns the servo **once** and it stays there: the first tablet moves it from the start angle to the open angle (for example 0 to 180), the next tablet moves it back (180 to 0), and so on. Each turn drops one tablet. This suits a slider or disc with a pocket that is filled at one end and empties at the other. The ESP32 remembers which side each servo is on, even after a power cut.

If your mechanism needs to go out and come back for every tablet, choose **Turn and return to start every time** in **Servo test > How a dispense moves**.

### The dispensing mechanism
Under each tube, mount a disc (or slider arm) on the servo horn with **one tablet-sized pocket**. At 0 degrees the pocket sits under the tube and a tablet falls in. The servo turns to 180 degrees, the pocket lines up with an exit hole and the tablet drops out. In the default one-way mode it stays there, and the next dispense turns it back, so a design with a pocket or exit at both ends gives one tablet per turn. Make the pocket about 0.5 mm bigger than the tablet and about one tablet thick, so only one fits.

If your mechanism needs different angles, set them in the web app under **Servo test > How far each servo turns**: a **Rotation** (how many degrees it turns to drop a tablet, 10 to 180, with 45/90/120/180 shortcuts) and a **Start angle** (where it rests, usually 0) for each servo. They are saved on the ESP32 and used for every dispense. The defaults (0 and 180) are `DEFAULT_REST` and `DEFAULT_DROP` at the top of the sketch. Use **Servo test** in the web app first: Open, Close and Test cycle buttons for each servo (plus "Test all three"), and a slider for any angle. Tests never count a tablet or add to the history. From the Serial Monitor you can type `O|1`, `C|1` or `TEST|0`.

## 2. Flash the ESP32

1. Arduino IDE 2: **File > Preferences > Additional boards manager URLs**, add
   `https://espressif.github.io/arduino-esp32/package_esp32_index.json`
2. **Boards Manager**: install **esp32 by Espressif Systems** (2.x, 3.x and 4.x all work. Tested compile: 3.3.13 and 4.0.0).
3. **Library Manager**: install **LiquidCrystal I2C** by Frank de Brabander.
4. Open `firmware/MediDispenser_ESP32/MediDispenser_ESP32.ino`, pick **ESP32 Dev Module** and your COM port, click **Upload**.
5. Open the Serial Monitor at 115200 baud. You can type the same commands the app sends, e.g. `D|1` to dispense from tube 1 or `SV|2|90` to move servo 2 to 90 degrees.

Patient details, tablet names and tablet counts are stored in the ESP32's flash and survive a power cut.

## 3. Put it on GitHub

Create a new repository (private is fine) and upload **everything in this folder**, keeping the folders. In the browser: **Add file > Upload files**, drag all files and folders in, **Commit changes**.

## 4. Deploy on Vercel

1. Sign in at vercel.com with GitHub. **Add New > Project**, pick the repository, **Import**.
2. Framework Preset: **Other**. No build command. Click **Deploy**. You get `https://<name>.vercel.app`.
3. **Turn on online history** (optional but recommended):
   - In the Vercel project: **Storage > Create Database > Upstash for Redis** (free plan is enough) and connect it to the project. Vercel adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` for you.
   - **Settings > Environment Variables**: add `APP_PIN` with a PIN of your choice, so strangers who find the link can't read patient records.
   - **Deployments > Redeploy** so the new settings take effect.

Without a database the app still works fully and keeps history in that browser only. The chip next to "Dosage history" shows where history is being saved: *Saved online* or *Saved on this device*. Anything recorded offline is uploaded the next time the app reaches the database.

## 5. Use it

1. Open the Vercel link in **Chrome on Android** or **Chrome / Edge on a laptop** (Bluetooth works only over https, which Vercel gives you). iPhone Safari has no Web Bluetooth: use the free **Bluefy** browser.
2. Tap **Connect** and pick **MediDispense**.
3. Fill in the patient details and tap **Send to dispenser**. The LCD shows the name and age.
4. Tap **Dispense from tube 1/2/3**. The LCD shows which tablet was given, the count goes down, and the dose is added to the history.
5. Rename tablets by tapping their names, set counts with - / + after refilling. **Download CSV** exports the history (all patients or one).

Patient IDs are created automatically (P-0001, P-0002, ...). Name and age are required; doctor and notes are optional.

Default tablets: tube 1 Paracetamol 500mg, tube 2 Cetirizine 10mg, tube 3 Vitamin C 500mg.

## Bluetooth protocol

Nordic UART Service. The app writes text lines ending in `\n`, split into 20-byte pieces. Fields are separated by `|`.

| App sends | Board replies |
|---|---|
| `GET` | `PAT\|name\|age\|gender\|id\|note`, `TUBE\|n\|tablet\|count` x3, `READY` |
| `P\|name\|age\|gender\|id\|note` | `OK\|P` (LCD shows the patient) |
| `CLR` | `OK\|CLR` |
| `T\|n\|tablet name` | `OK\|T\|n` then `TUBE\|...` |
| `K\|n\|count` | `OK\|K\|n\|count` then `TUBE\|...` |
| `D\|n` (or `D\|n\|F` to ignore an empty count) | `DISP\|n\|tablet`, then `DONE\|n\|tablet\|left`; or `EMPTY\|n`, `BUSY` |
| `A\|n\|close\|open` | `ANG\|n\|close\|open` (saved in flash; also sent after `GET`) |
| `M\|1` one-way, `M\|0` turn-and-return | `MODE\|1` / `MODE\|0` (saved in flash) |
| `O\|n` open, `C\|n` close, `TEST\|n` (0 = all three) | `OK\|O\|n`, `OK\|C\|n`, `OK\|TEST\|n` (no tablet counted) |
| `SV\|n\|angle`, `HOME`, `PING` | `OK\|SV\|n\|angle`, `OK\|HOME`, `PONG` |

## Backend API

| Route | Method | Does |
|---|---|---|
| `/api/health` | GET | database connected? PIN needed? |
| `/api/patients` | GET / POST / DELETE `?key=` | list, save or remove a patient |
| `/api/doses` | GET `?patient=key` / POST / DELETE | dosage history (newest first), add doses, clear |

Send the PIN in an `x-app-pin` header when `APP_PIN` is set.

## Test locally

```
npm test                       # 19 protocol + API tests
node tests/dev_server.js 8080  # site + API with an in-memory database at http://localhost:8080
```
