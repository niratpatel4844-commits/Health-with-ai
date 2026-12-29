# Medical Report Voice Explainer

A web app with an interactive 3D avatar that extracts medical report PDFs locally, streams plain-language doctor-style explanations from Kimi AI, and speaks them aloud in **English**, **Hindi (`हिन्दी`)**, or **Chinese (`中文`)** with real-time lip sync.

## Features

- **Local PDF Extraction ([extract_pdf.py](extract_pdf.py))**: Uses fast `PyMuPDF` for digital PDFs and automatically falls back to `Docling` for scanned/image-based pages. PDFs longer than 3 readable pages start the first 3 pages immediately and process remaining pages in background batches.
- **Per-Upload Archive (`uploads/`)**: Saves each uploaded PDF (`original.pdf`), page-wise text (`pages/page_*.txt`), split-wise text (`split_*.txt`), and `full_extracted.txt` in its own dedicated subfolder under `uploads/` (excluded from Git in `.gitignore` and blocked from HTTP static serving).
- **WebSocket Streaming + Parallel Voice ([server.mjs](server.mjs), [tts_worker.py](tts_worker.py), [doctor3d.js](doctor3d.js))**: Streams Kimi sentences over WebSocket (`/ws`) and runs a warm pool of 3 persistent `edge-tts` Python workers immediately from Sentence 1 onward, with HTTP `/api/analyze` + `/api/tts` fallback, Web Audio lip sync, and browser `SpeechSynthesis` / eSpeak NG fallback in [voice.js](voice.js).
- **Multilingual Reset & Privacy**: Switching languages stops any in-flight extraction/audio and resets the upload screen. Server static serving blocks `.env` and backend source files from HTTP access.

## Prerequisites

- **Node.js** `v20+` (uses built-in Node modules only — no `npm install` needed)
- **Python** `3.10+` with `pymupdf`, `docling`, and `edge-tts`
- A Kimi API key (`KIMI_API_KEY`)

## How to Run After Cloning

### 1. Clone and enter the project folder

```bash
git clone <your-github-repo-url>
cd health-with-ai
```

### 2. Install Python dependencies

Create and activate a virtual environment (recommended), then install the Python packages:

**Windows (PowerShell):**

```powershell
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install pymupdf docling edge-tts
```

**macOS / Linux:**

```bash
python3 -m venv .venv
source .venv/bin/activate
pip install pymupdf docling edge-tts
```

> **Note:** On first use of scanned PDFs, `Docling` may download its OCR/layout models automatically.

### 3. Configure `.env`

Create your local `.env` from `.env.example` (never commit `.env` to Git):

**Windows (PowerShell):**

```powershell
Copy-Item .env.example .env
```

**macOS / Linux:**

```bash
cp .env.example .env
```

Edit `.env` and add your API key (and set `HOST=0.0.0.0` if you want to access the app over your local network IP):

```env
PDF_EXTRACTOR=auto

KIMI_API_KEY=your-kimi-api-key-here
KIMI_API_URL=https://zchat.frand.in/v1/chat/completions
KIMI_MODEL=kimi-linear-48b
KIMI_MAX_TOKENS=1200

TTS_VOICE_EN=en-US-AvaMultilingualNeural
TTS_VOICE_HI=hi-IN-MadhurNeural
TTS_VOICE_ZH=zh-CN-XiaoxiaoNeural
TTS_RATE=+0%

PORT=8080
HOST=127.0.0.1
```

*(Optional: If Python is not on your default `PATH` or you run without activating the venv, set `PYTHON_BIN=/path/to/python` before starting.)*

### 4. Start the server

Run from inside `health-with-ai` (with your Python venv activated if you used one):

```bash
npm start
```

Open the URL printed in your terminal:

- Local machine: `http://127.0.0.1:8080`
- Local network IP (when `HOST=0.0.0.0`): `http://<your-lan-ip>:8080` (ensure firewall allows inbound TCP port `8080` on Private networks if opening from another device)

## Project Structure

- `server.mjs` — Node.js HTTP server, API streaming proxy, PDF orchestration, static security filter, and `tts_worker.py` pool
- `extract_pdf.py` — NDJSON per-page PDF extractor (`pymupdf` + `docling` fallback)
- `tts_worker.py` — Persistent `edge-tts` audio synthesis worker
- `index.html` — Main UI, upload/progress controls, language selector, and audio queue
- `api.js` — Client fetch/NDJSON stream reader and Web Audio analyzer
- `strings.js` — Supported explanation languages (`en`, `hi`, `zh`) and UI strings
- `doctor3d.js`, `doctor3d.json`, `images/` — Three.js 3D avatar and textures
- `background.js` — Animated neural network canvas background
- `voice.js`, `voice/` — Fallback device `SpeechSynthesis` and eSpeak NG WebAssembly voice
- `fonts/`, `lib/` — Bundled Figtree/Anek Devanagari fonts and Three.js (`0.180.0`)
- `uploads/` — Auto-created local folder storing each uploaded PDF in its own subfolder (`original.pdf`, `split_*.txt`, `pages/page_*.txt`, `full_extracted.txt`); ignored in `.gitignore`
- `.env.example` — Template for environment configuration

## Licences & Third-Party Assets

- `voice/` (eSpeak NG WebAssembly fallback): **GNU GPL 3** (`voice/LICENSE-espeak-ng.txt`). If you do not want GPL code in your distribution, remove the `voice/` folder; primary `edge-tts` audio and text fallback continue working.
- `fonts/` (Figtree, Anek Devanagari): **SIL Open Font License**.
- `lib/` (Three.js `0.180.0`): **MIT License**.
