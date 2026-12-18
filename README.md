# Smart Automatic Cat Litter Box with AI-Based Waste Detection

A low-cost self-cleaning cat litter box that **sees** what happens in the tray.
A Wi-Fi camera watches the litter, AI on a PC spots the cat and any poop, a motor tilts the tray to clean it,
and every visit is saved to **PawLog**, a website where the owner can check visits and a simple poop health level from anywhere.

Workshop II (BAXU 3923) · Group 12 · Faculty of Artificial Intelligence and Cyber Security, UTeM · Semester 1 2026/2027

| | |
|---|---|
| 🎞️ **Project presentation** | https://terencezzzz.github.io/Automatic_Cat_Litter__Box/ |
| 🐾 **PawLog website** | https://pawlog-workshop-demo.shangkeytchong.chatgpt.site |

---

## The problem

- **Scooping by hand is tiring and unhygienic.** Waste left in the tray smells and can make the cat avoid the box.
- **Owners are not always home** to clean right after the cat uses the box, and they have no record of when or how often it was used.
- **Commercial self-cleaning boxes are expensive** and almost none of them look at the cat's poop, even though changes in stool are an early sign of illness.

## Our solution

| Module | What it does |
|---|---|
| **1. Waste detection** | An ESP32-CAM above the tray sends a photo to the PC every 2 s. A pre-trained **YOLO26n** model confirms a cat visit (cat seen for 6 s). After the cat leaves (10 s with no cat plus one more clear photo), our **custom-trained YOLO26n** model checks the litter for poop. |
| **2. Automatic cleaning** | The PC tells an **Arduino Uno** to run one cleaning cycle. Through an **IBT-2 (BTS7960)** driver, a DC geared motor tilts the tray, holds it so waste slides into the waste compartment, then returns it. The cycle stops if a cat appears again. |
| **3. Smart monitoring** | When poop is found, a vision AI on **Groq** (`qwen/qwen3.8-27b`) describes its colour and shape. The visit, photos and result are uploaded to **PawLog**, which shows a three-level check: 🟢 *Looks healthy*, 🟠 *Looks unusual*, 🔴 *Looks unhealthy*, plus visit history, 30-day trends per cat and a vet alert after repeated unusual results. |

## How it fits together

![System architecture](docs/readme/architecture.png)

```mermaid
flowchart LR
    A[ESP32-CAM<br/>photo every 2 s] --> B{Cat seen<br/>for 6 s?}
    B -- yes --> C{Cat gone<br/>for 10 s?}
    C -- yes --> D[Poop detection<br/>YOLO26n]
    C -- yes --> M[Arduino tilts<br/>the tray]
    D -- poop found --> G[Groq vision AI<br/>colour and shape]
    D -- no poop --> U
    G --> U[Upload visit to<br/>PawLog website]
    U --> O[Owner checks<br/>health level and trends]
```

## Results

**Poop detection model** (Roboflow test set)

| mAP@50 | Precision | Recall | F1 score |
|:---:|:---:|:---:|:---:|
| **78.7 %** | **86.1 %** | **77.5 %** | **81.6 %** |

**Prototype tests** (9 automatic visits on the real camera)

- Poop was detected in **9 of 9** visits.
- Model inference time: about **77 ms** per photo on the PC CPU.
- Waste check happens about **14.5 s** after the cat leaves.

The website was also tested with 30 days of demo data from a simulated cat named "Lucky", and it picked up the sick days with the correct health levels and vet alert.

> The AI health check is a guide only. It cannot replace a veterinarian.

## Hardware

| Part | Role |
|---|---|
| ESP32-CAM (AI Thinker) | Wi-Fi camera above the tray, `http://pawlog-cam.local/capture` |
| Windows PC / laptop | Runs both AI models, the visit logic, the local dashboard and the upload |
| Arduino Uno | Receives commands from the PC over USB (9600 baud) |
| IBT-2 (BTS7960) + DC geared motor | Tilts and returns the litter tray (separate motor supply with cut-off switch) |
| Litter tray, waste compartment, enclosure | The box itself (cardboard prototype) |

Wiring: [`src/firmware/WIRING_GUIDE.md`](src/firmware/WIRING_GUIDE.md)

## Software

- **Python 3**: Ultralytics YOLO, OpenCV, pyserial
- **Arduino IDE (C++)**: ESP32-CAM firmware and Uno sketches
- **Roboflow**: labelling litter photos and training the poop model
- **Groq API**: cloud vision AI that describes the poop photo
- **PawLog website**: HTML, CSS, JavaScript, a Worker API with a D1 database (visits, cats) and R2 storage (photos)

## Getting started

1. Create a `.venv` and install [`requirements.txt`](requirements.txt). Put both model files in `models/` as described in [`models/README.md`](models/README.md) (`yolo26n.pt` for cats, `weights.pt` for poop).
2. Copy `.env.example` to `.env` and set your Groq key.
3. Flash the camera ([`WIFI_SETUP.md`](src/firmware/camera/CameraWebServer/WIFI_SETUP.md)), connect the camera and the PC to the same Wi-Fi, and check that `http://pawlog-cam.local/capture` opens a photo.
4. Flash the Uno with the motor sketch in [`src/firmware/diagnostics/MotorTest`](src/firmware/diagnostics/MotorTest) and connect it to the PC by USB.
5. Start the camera, motor and local dashboard together:

   ```bat
   .\.venv\Scripts\python.exe -m src.webapp.preview --camera pawlog-cam.local --motor-test COM3
   ```

   Change `COM3` to your Uno's port. You can also double-click [`src/vision/start-camera-monitor.cmd`](src/vision/start-camera-monitor.cmd) to run the camera monitor only.

The PC must stay on while monitoring. Each visit is saved under `outputs/vision/auto-*/`. Uploads that fail are retried every 15 s, and a failed AI analysis is retried after five minutes.

For the full controller version with limit switches and an occupancy sensor, see the [PawLog controller guide](src/firmware/controller/PawLogController/README.md).

### Credentials

- The upload key is kept in the ignored file `outputs/vision/.pawlog-upload-key` and must match `PAWLOG_UPLOAD_KEY` on the website. Copy it privately to a new PC.
- The Groq key is read from `.env`.
- Never commit photos, keys or `.pt` model files.

## Repository layout

```
src/vision/     cat and poop detection, visit monitor, motor control, website upload
src/webapp/     local dashboard (preview.py), Groq client, website front end
src/firmware/   ESP32-CAM firmware, Arduino Uno controller and test sketches
deploy/pawlog/  hosted PawLog website (Worker API, D1 migrations, front end)
models/         where the .pt model files go (not in Git)
```

To build the hosted website, run `node build.mjs` in `deploy/pawlog`.

## Limitations and future work

- The prototype is cardboard and the motor cycle is timed. Next step: a plywood or acrylic body with HOME and TILT limit switches and an ultrasonic occupancy sensor.
- A Windows PC must stay on, and the AI check and website need internet. Next step: move the AI to a small edge device.
- Add a "waste compartment full" alert, recognise which cat used the box, and collect more real photos to retrain the model.

## Team

| Member |
|---|
| Muhammad Iman 'Imran bin Mohd Rusman |
| Terence Tay Zhe Zhi |
| Shahmi Izzudin bin Zulkarnain |
| Muhammad Arib bin Harom |

Supervisor: **Dr. Hairol Nizam bin Mohd Shah**

## License

Apache License 2.0, see [LICENSE](LICENSE).
