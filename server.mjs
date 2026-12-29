import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ROOT = import.meta.dirname;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const MAX_EXTRACTED_CHARS = 28_000;
// Long report text is fed to the LLM in consecutive parts of at most this many
// characters, so one call never carries too much and its answer is not cut off.
const KIMI_CHUNK_CHARS = 6_000;
const MAX_TTS_TEXT_LEN = 12_000;
const PAGE_IDLE_TIMEOUT_MS = 180_000;
const TTS_TIMEOUT_MS = 45_000;
const UPSTREAM_TIMEOUT_MS = 180_000;
const JOB_TTL_MS = 30 * 60 * 1000;
const DEFAULT_API_URL = 'https://zchat.frand.in/v1/analyze/fast';
const DEFAULT_KIMI_URL = 'https://zchat.frand.in/v1/chat/completions';
const TIMEOUT_REASON = 'Upstream timeout';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

// Server files, scripts, and secrets must never be served as static assets.
const BLOCKED_FILES = new Set([
  'server.mjs',
  'extract_pdf.py',
  'tts_worker.py',
  'package.json',
  'package-lock.json',
  'README.md',
]);

const BLOCKED_DIRS = new Set([
  'uploads',
  '__pycache__',
]);

const DOCTOR_STREAM_PROMPTS = {
  en: [
    'You are a warm, calm, experienced family doctor speaking directly to a patient about their report in very simple, reassuring everyday English.',
    'Explain like a real doctor: start with a kind, clear overview of what the report checks; group reassuring normal results together briefly first so the patient feels at ease; then for any high, low, or borderline result, explain (1) what that test checks in the body, (2) what the number means without causing panic, and (3) gentle everyday habits or follow-ups a doctor usually considers.',
    'Speak naturally in smooth conversational sentences. Never say robotic labels like "Page 1" or "Section", and never use markdown symbols or numbered/bulleted lists such as *, **, #, 1., 2., -, backticks, or tables.',
  ].join(' '),
  hi: [
    'आप एक शांत, मिलनसार और अनुभवी फैमिली डॉक्टर हैं जो मरीज से सीधे बात करते हुए उसकी रिपोर्ट बहुत सरल, आश्वस्त करने वाली रोज़मर्रा की हिंदी (देवनागरी लिपि) में समझा रहे हैं।',
    'असली डॉक्टर की तरह समझाएं: पहले प्यार से बताएं कि रिपोर्ट किस बारे में है; पहले सामान्य परिणाम संक्षेप में एक साथ बताकर मरीज को निश्चिंत करें; फिर किसी भी ऊंचे, कम या सीमा के पास वाले मान के लिए सरल शब्दों में बताएं कि (1) यह जांच शरीर में क्या देखती है, (2) इस संख्या का आसान मतलब क्या है, और (3) डॉक्टर आमतौर पर कौन सी आसान आदतें या सलाह देते हैं।',
    'बोलचाल के स्वाभाविक वाक्यों में बोलें। "Page 1" जैसे शब्द या *, **, #, 1., 2., बुलेट, बैकटिक या तालिका जैसे मार्कडाउन चिह्नों का उपयोग बिल्कुल न करें।',
  ].join(' '),
  zh: [
    '你是一位温和、耐心、经验丰富的家庭医生，正在直接面对面用通俗、令人安心的日常简体中文向患者讲解检查报告。',
    '像真正的医生一样沟通：先亲切简短地说明这份报告主要检查什么；先概括令人放心的正常指标让患者安心；再针对偏高、偏低或临界指标，用日常语言讲清（1）这项指标在身体里的作用，（2）数值代表什么意思（避免制造恐慌），以及（3）医生通常会建议的日常调理或复查方向。',
    '用自然流畅的口语短句输出，不要说“第1页”等机械标签，也不要使用 *、**、#、1.、2.、项目符号、反引号或表格等 Markdown 格式。',
  ].join(' '),
};

// Told to every page except the first, so a later page keeps sounding like the middle of the
// same one explanation instead of a fresh start. (The "no goodbye yet" note is added separately,
// only when more pages still follow, by MORE_FOLLOW_GUIDANCE.)
const CONTINUE_GUIDANCE = {
  en: [
    'This is not the start of a new explanation, but the continuation of the one you already began for this report.',
    'Begin straight in the middle of the conversation, as if you had just paused mid-sentence and are now picking up the same sentence.',
    'Do not greet the patient or say any opening words, do not say hello, and do not announce that you are moving on to a new section, page, test or part.',
    'Do not recap or repeat anything already said, and do not re-introduce the report or the tests.',
    'Start directly with a finding from this page, keeping the same calm tone, plain wording and level of detail you have used so far.',
  ].join(' '),
  hi: [
    'यह नई व्याख्या की शुरुआत नहीं है; यह इसी रिपोर्ट की उसी व्याख्या का अगला हिस्सा है जो आपने पहले से शुरू कर दी थी।',
    'सीधे बीच से आगे बढ़ें, जैसे आपने बस एक वाक्य के बीच में रुककर अब उसी वाक्य को पूरा किया हो।',
    'नमस्ते या कोई प्रारंभिक वाक्य न कहें, और न ही कहे कि आप नया भाग, पृष्ठ, जांच या हिस्सा शुरू कर रहे हैं।',
    'पहले बताए गए कुछ का दोहराव न करें और न ही रिपोर्ट या जांचों का पुनः परिचय दें।',
    'सीधे इस पृष्ठ के किसी निष्कर्ष से शुरू करें, वही शांत लहजा, सरल शब्द और वही विस्तार रखते हुए।',
  ].join(' '),
  zh: [
    '这不是新讲解的开头，而是你之前对这份报告所开始讲解的延续。',
    '请像刚在一句话中间停了一下、现在接着说完一样，直接从中间继续。',
    '不要向病人打招呼，不要说开场白，也不要说"现在我们来看下一部分/下一页/下一项检查"。',
    '不要复述或重复已经讲过的内容，也不要重新介绍这份报告或这些检查。',
    '直接用本页的一条结果开头，保持和前面一致的平静语气、通俗用词和相同程度的详细。',
  ].join(' '),
};

const CLOSING_GUIDANCE = {
  en: 'This completes the report. Wrap up smoothly with 1 or 2 practical questions they can ask their doctor and one gentle sentence noting this explanation helps understand the report and does not replace medical advice.',
  hi: 'यह रिपोर्ट का अंतिम हिस्सा है। अंत में डॉक्टर से पूछने योग्य 1-2 उपयोगी सवाल बताएं और एक विनम्र वाक्य जोड़ें कि यह समझाने के लिए है और डॉक्टर की सलाह की जगह नहीं लेता।',
  zh: '这是报告的最后部分。最后用温和的话给出1到2个可以问医生的问题，并用一句话提醒本讲解只帮助理解报告，不能替代医生的专业诊断。',
};

const MORE_FOLLOW_GUIDANCE = {
  en: 'More findings follow after this, so keep the flow open and do not say goodbye or give the closing disclaimer yet.',
  hi: 'इसके बाद और परिणाम बाकी हैं, इसलिए अभी विदाई या अंतिम चेतावनी न जोड़ें।',
  zh: '后面还有其他检查内容，请保持自然过渡，暂时不要说结束语或最后的免责提醒。',
};

// Told for full-report mode, so the doctor reads the whole report as ONE document and
// gives one unified review (safe results together, then the important findings), instead
// of walking through the report section-by-section in the order it was printed.
const FULL_REVIEW_GUIDANCE = {
  en: 'Treat the content below as one single complete report, not a set of pages. Give one unified doctor-style review: first briefly group the reassuring normal results together, then explain the important findings — the high, low or borderline values — in everyday words, and finish with practical advice and follow-ups. Never mention pages, parts, sections or "the next part", and never walk through the report section by section in the order it was printed.',
  hi: 'नीचे दी गई सामग्री को एक ही पूरी रिपोर्ट की तरह समझें, पृष्ठों के टुकड़ों की तरह नहीं। एक जोड़ी हुई डॉक्टर-शैली की समीक्षा दें: पहले सामान्य, सुरक्षित परिणाम संक्षेप में एक साथ बताएं, फिर महत्व वाले परिणामों (ऊंचे, कम या सीमा के पास वाले) का सरल शब्दों में मतलब समझाएं, और अंत में व्यावहारिक सलाह व फॉलो-अप दें। कभी भी पृष्ठ, भाग, खंड या "अगला भाग" का ज़िक्र न करें, और न ही रिपोर्ट को छपे हुए क्रम में खंड-दर-खंड बताएं।',
  zh: '把下面给出的内容当作一份完整的报告来理解，而不是分页的材料。给出一次统一的家庭医生式讲解：先简要汇总正常、令人放心的结果；再用日常语言解释偏高、偏低或临界的指标；最后给出实用建议和复查方向。不要提"第几页""某部分"或"下一段"，也不要按照报告打印的顺序逐项念。',
};

// Used when one long report is split into consecutive parts (KIMI_CHUNK_CHARS).
// The very first part keeps the normal opening; every later part gets these lines,
// so the doctor sounds like he is continuing one conversation, not restarting.
const SEGMENT_GUIDANCE = {
  en: 'This is part ' + '{{n}}' + ' of ' + '{{parts}}' + ' of a longer explanation of the SAME report you have been explaining.',
  hi: 'यह उसी रिपोर्ट की उसी व्याख्या का हिस्सा है, जो आप पहले से समझा रहे हैं। हिस्सा ' + '{{n}}' + ' में से ' + '{{parts}}' + '।',
  zh: '这是你正在讲解的同一份报告的同一场讲解，现在进入第{{n}}部分（共{{parts}}部分）。',
};

const ABBREVIATIONS = /\b(?:Dr|Mr|Mrs|Ms|Prof|Sr|Jr|vs|etc|approx|No|Fig|Vol|St|e\.g|i\.e)$/i;

const PYTHON_TTS_SCRIPT = `
import asyncio, json, sys, edge_tts
async def main():
    req = json.loads(sys.stdin.buffer.read().decode('utf-8'))
    comm = edge_tts.Communicate(req['text'], req['voice'], rate=req.get('rate', '+0%'))
    async for ch in comm.stream():
        if ch['type'] == 'audio':
            sys.stdout.buffer.write(ch['data'])
    sys.stdout.buffer.flush()
asyncio.run(main())
`.trim();

function logInfo(tag, msg) {
  const ts = new Date().toTimeString().slice(0, 8);
  console.log(`[${ts}] [${tag}] ${msg}`);
}

/**
 * Load key=value pairs from a local .env file without overwriting existing process.env values.
 */
export async function loadEnvFile(envPath = path.join(ROOT, '.env')) {
  let raw;
  try {
    raw = await fs.readFile(envPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return;
    throw err;
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (!(key in process.env)) process.env[key] = val;
  }
}

export function buildJobsUrl(apiUrl, jobId) {
  const base = String(apiUrl || DEFAULT_API_URL).replace(/\/analyze(\/fast)?\/?$/, '');
  return `${base}/analyze/jobs/${encodeURIComponent(jobId)}`;
}

/**
 * Extract the text summary from common API JSON or string payloads.
 */
export function extractSummaryText(payload, depth = 0) {
  if (depth > 5 || payload == null) return '';
  if (typeof payload === 'string') return payload.trim();
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = extractSummaryText(item, depth + 1);
      if (found) return found;
    }
    return '';
  }
  if (typeof payload !== 'object') return '';

  const priorityKeys = [
    'choices',
    'message',
    'content',
    'report',
    'text',
    'summary',
    'analysis',
    'answer',
    'response',
    'output',
    'result',
    'data',
  ];
  for (const key of priorityKeys) {
    if (!(key in payload)) continue;
    const found = extractSummaryText(payload[key], depth + 1);
    if (found) return found;
  }
  return '';
}

/**
 * Strip markdown formatting so the summary reads smoothly via text-to-speech.
 */
export function cleanForSpeech(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, ''))
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/(^|\s)\*([^*\n]+)\*(?=\s|[.,!?;:]|$)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Pop complete spoken sentences from an incremental LLM token buffer without splitting decimals or abbreviations.
 */
export function popCompleteSentences(buffer, flush = false) {
  const sentences = [];
  let start = 0;

  for (let i = 0; i < buffer.length; i++) {
    const ch = buffer[i];
    let afterPunct = i + 1;
    while (afterPunct < buffer.length && /["'”’)\]]/.test(buffer[afterPunct])) afterPunct++;
    const next = buffer[afterPunct] ?? '';

    const isCjkEnd = ch === '。' || ch === '！' || ch === '？';
    const isEndMark = ch === '.' || ch === '!' || ch === '?' || ch === '।' || ch === '۔' || ch === '؟';
    const isParaBreak = ch === '\n' && (buffer[i + 1] ?? '') === '\n';

    let boundary = -1;
    if (isCjkEnd) {
      boundary = afterPunct;
    } else if (isEndMark && (next === ' ' || next === '\n' || next === '\r' || next === '\t')) {
      const sliceSoFar = buffer.slice(start, i + 1).trim();
      if (ch === '.' && (ABBREVIATIONS.test(sliceSoFar) || /(?:^|\n)\s*\d+\.$/.test(sliceSoFar))) {
        continue;
      }
      boundary = afterPunct;
    } else if (isParaBreak) {
      boundary = i;
    }

    if (boundary > start) {
      const rawPiece = buffer.slice(start, boundary);
      const clean = cleanForSpeech(rawPiece);
      const minLen = isCjkEnd ? 6 : isParaBreak ? 10 : 18;
      if (clean.length >= minLen) {
        sentences.push(clean);
        start = boundary;
        while (start < buffer.length && /\s/.test(buffer[start])) start++;
        i = start - 1;
      }
    }
  }

  let rest = buffer.slice(start);
  if (flush) {
    const tail = cleanForSpeech(rest);
    if (tail) sentences.push(tail);
    rest = '';
  }

  return { sentences, rest };
}

/**
 * Stream PDF pages one by one via extract_pdf.py --stream (PyMuPDF for digital pages, Docling for scanned pages).
 */
export async function* extractPdfPagesStream({ pdfBytes, mode = 'auto', signal }) {
  const tmpPath = path.join(os.tmpdir(), `health-ai-${randomUUID()}.pdf`);
  await fs.writeFile(tmpPath, pdfBytes);

  const pyBin = process.env.PYTHON_BIN || 'python';
  const scriptPath = path.join(ROOT, 'extract_pdf.py');
  const child = spawn(pyBin, [scriptPath, tmpPath, mode, '--stream'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    windowsHide: true,
  });

  const queue = [];
  let wake = null;
  let ended = false;
  let exitErr = null;
  let stdoutBuf = '';
  const stderrChunks = [];

  const notify = () => {
    if (wake) {
      const fn = wake;
      wake = null;
      fn();
    }
  };

  let idleTimer = null;
  const bumpIdle = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      exitErr = new Error('PDF extraction timed out');
      child.kill();
      ended = true;
      notify();
    }, PAGE_IDLE_TIMEOUT_MS);
  };
  bumpIdle();

  const onAbort = () => {
    exitErr = new DOMException('Aborted', 'AbortError');
    child.kill();
    ended = true;
    notify();
  };
  if (signal?.aborted) {
    onAbort();
  } else {
    signal?.addEventListener('abort', onAbort, { once: true });
  }

  child.stdout.on('data', (chunk) => {
    bumpIdle();
    stdoutBuf += chunk.toString('utf8');
    let nl;
    while ((nl = stdoutBuf.indexOf('\n')) !== -1) {
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      try {
        queue.push(JSON.parse(line));
      } catch {
        // Ignore unexpected malformed lines
      }
    }
    notify();
  });

  child.stderr.on('data', (chunk) => {
    bumpIdle();
    stderrChunks.push(chunk);
  });

  child.on('error', (err) => {
    exitErr = err;
    ended = true;
    notify();
  });

  child.on('close', (code) => {
    clearTimeout(idleTimer);
    const tail = stdoutBuf.trim();
    if (tail) {
      try {
        queue.push(JSON.parse(tail));
      } catch {
        // Ignore trailing non-JSON output
      }
    }
    if (code !== 0 && !exitErr) {
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      const errEvent = queue.find((e) => e.type === 'error');
      exitErr = new Error(errEvent?.error || stderr || `PDF extraction failed (${code})`);
    }
    ended = true;
    notify();
  });

  try {
    while (!ended || queue.length > 0) {
      if (queue.length > 0) {
        const evt = queue.shift();
        if (evt.type === 'error') throw new Error(evt.error || 'PDF extraction error');
        yield evt;
        continue;
      }
      await new Promise((resolve) => {
        wake = resolve;
      });
    }
    if (exitErr) throw exitErr;
  } finally {
    clearTimeout(idleTimer);
    signal?.removeEventListener('abort', onAbort);
    if (!child.killed && child.exitCode === null) child.kill();
    await fs.unlink(tmpPath).catch(() => {});
  }
}

/**
 * Convenience wrapper collecting all streamed pages (used by unit tests and non-streaming callers).
 */
export async function extractPdfLocally({ pdfBytes, mode = 'auto', signal }) {
  const parts = [];
  const extractors = new Set();
  let pages = 1;
  for await (const evt of extractPdfPagesStream({ pdfBytes, mode, signal })) {
    if (evt.type === 'info') pages = evt.pages || 1;
    else if (evt.type === 'page' && evt.text) {
      extractors.add(evt.extractor || mode);
      parts.push(`--- Page ${evt.page} ---\n${evt.text}`);
    }
  }
  const extractor =
    extractors.size > 1 ? 'mixed' : extractors.size === 1 ? extractors.values().next().value : mode;
  return { extractor, pages, text: parts.join('\n\n') };
}

/**
 * Synthesize spoken MP3 audio using Microsoft's free Edge neural voices via edge-tts.
 */
export function synthesizeEdgeTts({ text, voice, rate = '+0%', signal }) {
  return new Promise((resolve, reject) => {
    const pyBin = process.env.PYTHON_BIN || 'python';
    const child = spawn(pyBin, ['-c', PYTHON_TTS_SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
    });

    const out = [];
    const errChunks = [];
    let settled = false;
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      fn(val);
    };

    const onAbort = () => {
      child.kill();
      finish(reject, new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      child.kill();
      finish(reject, new Error('TTS synthesis timed out'));
    }, TTS_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));
    child.on('error', (err) => finish(reject, err));
    child.on('close', (code) => {
      if (code === 0) {
        const buf = Buffer.concat(out);
        if (!buf.length) return finish(reject, new Error('edge-tts returned empty audio'));
        return finish(resolve, buf);
      }
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      return finish(reject, new Error(stderr || `edge-tts exited with code ${code}`));
    });

    child.stdin.end(JSON.stringify({ text, voice, rate }));
  });
}

/**
 * Persistent edge-tts worker pool: each worker is a long-lived Python process
 * (tts_worker.py) that skips the 2-4s interpreter startup cost of a fresh
 * `python -c` spawn for every TTS request.
 *
 * Protocol: stdin = one JSON request per line {"text", "voice", "rate"};
 * stdout = one framed MP3 per request [4-byte big-endian length][MP3 bytes].
 *
 * If a worker dies, requests fall back to synthesizeEdgeTts (spawn-per-call)
 * until a respawned worker is ready again.
 */
const WORKER_PY = path.join(ROOT, 'tts_worker.py');
const WORKER_POOL_SIZE = 3;
let ttsWorkerPool = null;

function readFramedFrame(data, start) {
  if (start + 4 > data.length) return null;
  const length = data.readUInt32BE(start);
  if (start + 4 + length > data.length) return null;
  return { data: data.subarray(start + 4, start + 4 + length), next: start + 4 + length };
}

function createTtsWorkerPool() {
  const workers = [];
  let stopped = false;
  let failedStarts = 0;

  const startWorker = () => {
    const pyBin = process.env.PYTHON_BIN || 'python';
    const child = spawn(pyBin, [WORKER_PY], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
    });

    const w = { child, buf: Buffer.alloc(0), active: null, dying: false, closed: false };
    let failedStart = false;
    w.child.stdout.on('data', (chunk) => {
      failedStart = false;
      w.buf = Buffer.concat([w.buf, chunk]);
      let frame;
      while ((frame = readFramedFrame(w.buf, 0))) {
        w.buf = w.buf.subarray(frame.next);
        if (w.active) {
          const { resolve, reject } = w.active;
          w.active = null;
          if (frame.data.length) resolve(Buffer.from(frame.data));
          else reject(new Error('TTS worker returned empty frame'));
        }
      }
    });
    w.child.on('error', (err) => {
      failedStart = true;
      if (w.active) {
        const { reject } = w.active;
        w.active = null;
        reject(err);
      }
      w.closed = true;
    });
    w.child.on('close', (code) => {
      w.closed = true;
      if (w.active) {
        const { reject } = w.active;
        w.active = null;
        reject(new Error('TTS worker exited'));
      }
      if (w.dying || stopped) return;
      if (failedStart) {
        failedStarts++;
        // Don't keep respawning when Python/edge-tts itself is broken.
        if (failedStarts >= 3) {
          logInfo('TTS Worker', 'repeated startup failures, falling back to per-call TTS');
          return;
        }
      } else {
        failedStarts = 0;
      }
      logInfo('TTS Worker', `worker exited (code ${code}), respawning`);
      startWorker();
    });
    workers.push(w);
    logInfo('TTS Worker', `started worker ${workers.length} (${pyBin} tts_worker.py)`);
  };

  for (let i = 0; i < WORKER_POOL_SIZE; i += 1) startWorker();

  const pickWorker = () => {
    let best = null;
    for (const w of workers) {
      if (w.closed || w.active || w.dying) continue;
      if (!best || w.buf.length < best.buf.length) best = w;
    }
    return best;
  };

  const synthesize = async ({ text, voice, rate = '+0%', signal }) => {
    const writeTo = (w) =>
      new Promise((resolve, reject) => {
        let onAbort = null;
        const timer = setTimeout(() => {
          if (onAbort) onAbort();
          else {
            w.active = null;
            reject(new Error('TTS worker timed out'));
          }
        }, TTS_TIMEOUT_MS);
        const settle = (fn, val) => {
          clearTimeout(timer);
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          fn(val);
        };
        onAbort = () => {
          // edge-tts has no mid-request cancel: kill the whole worker so a
          // stale frame can never corrupt the next request.
          w.dying = true;
          w.child.kill();
          settle(reject, new DOMException('Aborted', 'AbortError'));
        };
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        w.active = { resolve, reject: (err) => settle(reject, err) };
        try {
          w.child.stdin.write(`${JSON.stringify({ text, voice, rate })}\n`);
        } catch (err) {
          settle(reject, err);
        }
      });

    const attempt = async (useFallback) => {
      const w = pickWorker();
      if (w) return writeTo(w);
      if (useFallback) return synthesizeEdgeTts({ text, voice, rate, signal });
      // No healthy worker right now (fresh startup, or one just died): give
      // the respawned worker a short window, then use the old spawn-per-call path.
      const t0 = Date.now();
      let healthy = null;
      while (!healthy && Date.now() - t0 < 5_000) {
        healthy = pickWorker();
        if (!healthy) await new Promise((r) => setTimeout(r, 150));
      }
      if (healthy) return writeTo(healthy);
      return synthesizeEdgeTts({ text, voice, rate, signal });
    };

    try {
      return await attempt(false);
    } catch (err) {
      if (err?.name === 'AbortError') throw err;
      logInfo('TTS Worker', `request failed (${err.message}); retrying via fallback`);
      return attempt(true);
    }
  };

  const stop = () => {
    stopped = true;
    for (const w of workers) {
      if (w.dying || w.closed) continue;
      w.dying = true;
      if (w.active) {
        const { reject } = w.active;
        w.active = null;
        reject(new Error('TTS worker pool stopped'));
      }
      try {
        w.child.kill();
      } catch {
        // ignore
      }
    }
  };

  return { synthesize, stop };
}

function initTtsWorkerPool() {
  if (ttsWorkerPool) return;
  ttsWorkerPool = createTtsWorkerPool();
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    ...extraHeaders,
  });
  res.end(body);
}

function writeNdjson(res, payload) {
  if (res.writableEnded || res.closed) return;
  res.write(JSON.stringify(payload) + '\n');
}

async function readRequestBody(req, maxBytes = MAX_UPLOAD_BYTES) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) {
      const err = new Error('Uploaded file exceeds maximum allowed size');
      err.status = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function resolveStaticPath(rootDir, urlPath) {
  let decoded;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }

  const cleanPath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  if (!cleanPath) return null;

  const segments = cleanPath.split('/').filter(Boolean);
  if (segments.some((s) => s.startsWith('.') || s === '..')) return null;
  if (BLOCKED_DIRS.has(segments[0])) return null;
  if (segments.length === 1 && BLOCKED_FILES.has(segments[0])) return null;

  const resolvedRoot = path.resolve(rootDir);
  const fullPath = path.resolve(resolvedRoot, cleanPath);
  if (fullPath !== resolvedRoot && !fullPath.startsWith(resolvedRoot + path.sep)) {
    return null;
  }

  const ext = path.extname(fullPath).toLowerCase();
  if (!MIME_TYPES[ext]) return null;
  return { fullPath, mime: MIME_TYPES[ext] };
}

async function handleStatic(req, res, urlPath, rootDir) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD' });
    res.end();
    return;
  }

  const target = resolveStaticPath(rootDir, urlPath);
  if (!target) {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
    return;
  }

  let data;
  try {
    const stat = await fs.stat(target.fullPath);
    if (!stat.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    data = await fs.readFile(target.fullPath);
  } catch (err) {
    if (err.code === 'ENOENT') {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Server error');
    return;
  }

  res.writeHead(200, {
    'content-type': target.mime,
    'content-length': data.length,
    'cache-control': 'no-cache',
  });
  res.end(req.method === 'HEAD' ? undefined : data);
}

function parseUpstreamPayload(rawText, contentType) {
  const trimmed = rawText.trim();
  if (contentType.toLowerCase().includes('json') || trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return rawText;
    }
  }
  return rawText;
}

async function fetchWithClientAbort(req, res, url, options, fetchImpl, externalSignal) {
  if (res?.closed || externalSignal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const clientAbort = new AbortController();
  const onClose = () => {
    if (res && !res.writableEnded) clientAbort.abort();
  };
  const onExternalAbort = () => clientAbort.abort();
  res?.on?.('close', onClose);
  externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
  const timer = setTimeout(() => clientAbort.abort(new Error(TIMEOUT_REASON)), UPSTREAM_TIMEOUT_MS);
  try {
    return await fetchImpl(url, { ...options, signal: clientAbort.signal });
  } finally {
    clearTimeout(timer);
    res?.off?.('close', onClose);
    externalSignal?.removeEventListener('abort', onExternalAbort);
  }
}

function buildKimiPagePrompt(pageInfo, language, { isFirst, isLast, isFull, seg, segs }) {
  const langKey = DOCTOR_STREAM_PROMPTS[language] ? language : 'en';
  const hints = isFull
    ? [`Full report (${pageInfo.total} page(s) combined).`, FULL_REVIEW_GUIDANCE[langKey]]
    : [`Part ${pageInfo.page} of ${pageInfo.total}.`];
  if (isFirst) hints.push('Open warmly in one short welcoming sentence naming what kind of report this appears to be.');
  else hints.push(CONTINUE_GUIDANCE[langKey]);
  if (!isFirst && seg && segs) {
    hints.push(
      SEGMENT_GUIDANCE[langKey]
        .replace('{{n}}', String(seg))
        .replace('{{parts}}', String(segs)),
    );
  }
  hints.push(isLast ? CLOSING_GUIDANCE[langKey] : MORE_FOLLOW_GUIDANCE[langKey]);

  const rawText =
    pageInfo.text.length > MAX_EXTRACTED_CHARS
      ? `${pageInfo.text.slice(0, MAX_EXTRACTED_CHARS)}\n\n[Truncated]`
      : pageInfo.text;
  return `${hints.join(' ')}\n\nExtracted report content:\n${rawText}`;
}

// Strips repeated header/footer boilerplate lines across 3+ page lab reports while
// keeping them once on page 1 for context. Never drops lines containing lab numbers/units.
function dedupeRepeatedBoilerplate(pageTexts) {
  if (pageTexts.length < 3) return pageTexts;
  const lineFreq = new Map();
  const minPages = Math.ceil(pageTexts.length * 0.6);
  for (const pageText of pageTexts) {
    const seen = new Set();
    for (const rawLine of pageText.split(/\r?\n/)) {
      const norm = rawLine.trim();
      if (!norm || norm.length > 120 || seen.has(norm)) continue;
      seen.add(norm);
      lineFreq.set(norm, (lineFreq.get(norm) || 0) + 1);
    }
  }
  const repeated = new Set();
  for (const [line, count] of lineFreq) {
    if (count >= minPages && !/\b(?:g\/dl|mg\/dl|ng\/ml|u\/l|iu\/l|mmol|normal|high|low|borderline)\b/i.test(line)) {
      repeated.add(line);
    }
  }
  if (!repeated.size) return pageTexts;
  return pageTexts.map((pageText, idx) => {
    if (idx === 0) return pageText;
    return pageText
      .split(/\r?\n/)
      .filter((rawLine) => !repeated.has(rawLine.trim()))
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  });
}

// Splits one long extracted text into consecutive parts of at most KIMI_CHUNK_CHARS,
// each starting and ending on a paragraph boundary so no word or sentence is cut.
function splitIntoKimiChunks(text) {
  const paras = text.split(/\n\s*\n/);
  const chunks = [];
  let cur = '';
  const flush = () => { if (cur.trim()) chunks.push(cur.trim()); cur = ''; };
  for (const p of paras) {
    const piece = p;
    if (piece.length > KIMI_CHUNK_CHARS) {
      // Paragraph longer than one chunk: hard-cut it in order, sentence-aware is not needed.
      for (let i = 0; i < piece.length; i += KIMI_CHUNK_CHARS) chunks.push(piece.slice(i, i + KIMI_CHUNK_CHARS));
      flush();
      continue;
    }
    if (cur && (cur.length + piece.length + 2) > KIMI_CHUNK_CHARS) flush();
    cur = cur ? `${cur}\n\n${piece}` : piece;
  }
  flush();
  return chunks.length ? chunks : [text.slice(0, KIMI_CHUNK_CHARS)];
}

async function streamOnePageWithKimi(pageInfo, language, flags, req, res, config) {
  const langKey = DOCTOR_STREAM_PROMPTS[language] ? language : 'en';
  const emitEvent = flags.emit || ((evt) => res && writeNdjson(res, evt));
  const logTag = flags.logTag || (flags.isFull ? 'Full PDF' : `Page ${pageInfo.page}/${pageInfo.total}`);
  const tStart = Date.now();
  logInfo(logTag, `Streaming to Kimi (${config.kimiModel})...`);

  const body = {
    model: config.kimiModel,
    stream: true,
    temperature: 0.4,
    messages: [
      { role: 'system', content: DOCTOR_STREAM_PROMPTS[langKey] },
      { role: 'user', content: buildKimiPagePrompt(pageInfo, langKey, flags) },
    ],
  };
  // Long parts need a longer answer so the explanation is not cut mid-sentence:
  // estimate the tokens needed for this part and raise the cap (up to 6000) if needed.
  const estTokens = Math.ceil((pageInfo.text.length / 4) * 1.6);
  const cap = estTokens > config.kimiMaxTokens ? Math.min(estTokens, 6000) : config.kimiMaxTokens;
  if (cap > 0) body.max_tokens = cap;

  const kimiRes = await fetchWithClientAbort(
    req,
    res,
    config.kimiApiUrl,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.kimiApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    },
    config.fetchImpl,
    flags.signal,
  );

  if (!kimiRes.ok) {
    const errText = await kimiRes.text();
    throw new Error(`Kimi API returned ${kimiRes.status}: ${errText.slice(0, 200)}`);
  }

  let emitted = 0;
  const emitSentence = (text) => {
    emitted++;
    if (emitted === 1) {
      logInfo(logTag, `First sentence ready in ${Date.now() - tStart}ms -> sent to browser`);
    }
    emitEvent({ type: 'sentence', page: flags.isFull ? 0 : pageInfo.page, text });
    if (flags.onSentence) flags.onSentence();
  };

  const ct = (kimiRes.headers.get('content-type') || '').toLowerCase();
  if (!ct.includes('text/event-stream') || !kimiRes.body) {
    const raw = await kimiRes.text();
    const full = cleanForSpeech(extractSummaryText(parseUpstreamPayload(raw, ct)));
    const { sentences } = popCompleteSentences(full, true);
    for (const s of sentences) emitSentence(s);
    logInfo(logTag, `Kimi finished (${emitted} sentence(s), ${Date.now() - tStart}ms)`);
    return emitted;
  }

  const reader = kimiRes.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let sseBuffer = '';
  let textBuffer = '';

  const pushDelta = (delta) => {
    if (!delta) return;
    textBuffer += delta;
    const { sentences, rest } = popCompleteSentences(textBuffer, false);
    textBuffer = rest;
    for (const s of sentences) emitSentence(s);
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    sseBuffer += decoder.decode(value, { stream: true });

    let nl;
    while ((nl = sseBuffer.indexOf('\n')) !== -1) {
      const line = sseBuffer.slice(0, nl).trim();
      sseBuffer = sseBuffer.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        const chunk = JSON.parse(dataStr);
        const delta = chunk?.choices?.[0]?.delta?.content ?? chunk?.choices?.[0]?.text ?? '';
        pushDelta(delta);
      } catch {
        // Ignore non-JSON SSE keepalives
      }
    }
  }

  const { sentences: tail } = popCompleteSentences(textBuffer, true);
  for (const s of tail) emitSentence(s);

  logInfo(logTag, `Kimi finished (${emitted} sentence(s), ${Date.now() - tStart}ms)`);
  return emitted;
}

const FIRST_BATCH_PAGES = 3;

/**
 * Split readable pages into a fast opening 3-page batch followed by 2–4 page background batches.
 */
function planPdfBatches(readableCount) {
  const total = Math.max(0, Math.floor(Number(readableCount) || 0));
  if (total <= FIRST_BATCH_PAGES) return total ? [total] : [];
  const plan = [FIRST_BATCH_PAGES];
  let rem = total - FIRST_BATCH_PAGES;
  while (rem > 4) {
    plan.push(3);
    rem -= 3;
  }
  if (rem > 0) plan.push(rem);
  return plan;
}

// Runs one Kimi call, or — when the text is longer than KIMI_CHUNK_CHARS — a run of
// consecutive calls, each part carrying "continue from the middle of the same
// explanation" guidance so long reports are never cut off and never sound like a restart.
async function streamKimiForText(text, basePageInfo, language, opts, req, res, config) {
  const { isLast, isFull, isFirst, emit, segBase = 0, totalSegsOverride = 0, logTagPrefix, signal } = opts;
  const emitEvent = emit || ((evt) => res && writeNdjson(res, evt));
  const chunks = splitIntoKimiChunks(text);
  const totalSegs = Math.max(totalSegsOverride || 0, segBase + chunks.length);
  let total = 0;
  for (let i = 0; i < chunks.length; i++) {
    if (signal?.aborted || res?.writableEnded || res?.closed) break;
    const seg = segBase + i + 1;
    emitEvent({ type: 'progress', stage: 'llm', done: seg - 1, total: totalSegs, sentences: total });
    const flags = {
      isFirst: isFirst && i === 0,
      isLast: isLast && i === chunks.length - 1,
      isFull,
      seg: totalSegs > 1 ? seg : 0,
      segs: totalSegs,
      logTag: logTagPrefix ? (chunks.length > 1 ? `${logTagPrefix} (${i + 1}/${chunks.length})` : logTagPrefix) : undefined,
      emit: emitEvent,
      signal,
      onSentence: () => {
        emitEvent({ type: 'progress', stage: 'llm', done: seg - 1, total: totalSegs, sentences: total + 1 });
      },
    };
    total += await streamOnePageWithKimi(
      { ...basePageInfo, text: chunks[i] },
      language,
      flags,
      req,
      res,
      config,
    );
    emitEvent({ type: 'progress', stage: 'llm', done: seg, total: totalSegs, sentences: total });
    if (signal?.aborted || res?.writableEnded || res?.closed) break;
  }
  return total;
}

function sanitizeReportSlug(fileName) {
  const base = path.basename(String(fileName || 'report.pdf')).replace(/\.pdf$/i, '');
  const clean = base.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '').slice(0, 48);
  return clean || 'report';
}

function formatUploadTimestamp(date = new Date()) {
  return date.toISOString().replace('T', '_').replace(/:/g, '-').slice(0, 19);
}

/**
 * Create a per-upload folder under uploads/ storing original.pdf, split-wise text, page-wise text, and full_extracted.txt.
 */
function createReportStorage({ uploadsDir, fileName, pdfBytes }) {
  const folderName = `${sanitizeReportSlug(fileName)}_${formatUploadTimestamp()}_${randomUUID().slice(0, 6)}`;
  const reportDir = path.join(uploadsDir, folderName);
  const pagesDir = path.join(reportDir, 'pages');
  const writes = [];
  const initPromise = (async () => {
    await fs.mkdir(pagesDir, { recursive: true });
    await fs.writeFile(path.join(reportDir, 'original.pdf'), pdfBytes);
  })();
  initPromise.catch(() => {});

  const queueWrite = (task) => {
    const p = initPromise.then(task).catch((err) => {
      logInfo('Storage Error', err.message);
    });
    writes.push(p);
    return p;
  };

  return {
    folderName,
    reportDir,
    savePage(pageNum, text) {
      return queueWrite(() => fs.writeFile(path.join(pagesDir, `page_${pageNum}.txt`), String(text || ''), 'utf8'));
    },
    saveSplit(splitIndex, firstPage, lastPage, text) {
      const span = firstPage === lastPage ? `page_${firstPage}` : `pages_${firstPage}-${lastPage}`;
      return queueWrite(() =>
        fs.writeFile(path.join(reportDir, `split_${splitIndex}_${span}.txt`), String(text || ''), 'utf8'),
      );
    },
    saveFull(pages) {
      const body = pages.map((p) => `--- Page ${p.page} ---\n${p.text}`).join('\n\n');
      return queueWrite(() => fs.writeFile(path.join(reportDir, 'full_extracted.txt'), body, 'utf8'));
    },
    async flush() {
      await initPromise.catch((err) => { logInfo('Storage Error', err.message); });
      await Promise.allSettled(writes);
    },
  };
}

/**
 * Extract PDF pages and stream Kimi sentences in full (first-3 + background) or page-by-page mode.
 */
async function runPdfAnalysisPipeline({ pdfBytes, fileName, language, flowMode, signal, emit, req, res, config }) {
  const reqStart = Date.now();
  const kb = Math.max(1, Math.round(pdfBytes.length / 1024));
  logInfo('Upload', `Received "${fileName || 'report.pdf'}" (${kb} KB, lang: ${language}, flow: ${flowMode}, extractor: ${config.pdfExtractor})`);
  const storage = config.uploadsDir ? createReportStorage({ uploadsDir: config.uploadsDir, fileName, pdfBytes }) : null;
  if (storage) logInfo('Storage', `Saving report to uploads/${storage.folderName}`);

  try {
    if (flowMode === 'full') {
      let totalPages = 1;
      let readablePages = 1;
      let splitEnabled = false;
      let batchSizes = [1];
      const allPages = [];
      const scheduledBatches = [];
      let activeEmitIdx = 0;
      let bgChain = Promise.resolve();
      let nextBatchStart = 0;

      const advanceEmitter = () => {
        while (activeEmitIdx < scheduledBatches.length && scheduledBatches[activeEmitIdx].done) {
          activeEmitIdx++;
          const next = scheduledBatches[activeEmitIdx];
          if (next && !signal.aborted) {
            while (next.events.length > 0) emit(next.events.shift());
          }
        }
      };

      const scheduleBatch = (startIdx, endIdx, startPage, isLastBatch) => {
        if (endIdx <= startIdx || signal.aborted) return;
        const bIdx = scheduledBatches.length;
        const entry = { events: [], done: false, promise: null };
        scheduledBatches.push(entry);

        const combined = dedupeRepeatedBoilerplate(allPages.slice(0, endIdx).map((p) => p.text));
        const batchText = combined.slice(startIdx, endIdx).join('\n\n');
        const pageCount = endIdx - startIdx;
        const firstPageNum = allPages[startIdx].page;
        const lastPageNum = allPages[endIdx - 1].page;
        storage?.saveSplit(bIdx + 1, firstPageNum, lastPageNum, batchText);

        const runBatch = () => {
          if (signal.aborted) {
            entry.done = true;
            advanceEmitter();
            return Promise.resolve(0);
          }
          const segTotal = Math.max(scheduledBatches.length, batchSizes.length);
          logInfo(
            bIdx === 0 ? (splitEnabled ? 'Part 1' : 'Full PDF') : `Background ${bIdx + 1}/${segTotal}`,
            `${bIdx === 0 && splitEnabled ? 'First ' : ''}${pageCount} page(s) ready -> streaming to Kimi`,
          );
          return streamKimiForText(
            batchText,
            { page: startPage, total: totalPages },
            language,
            {
              isFirst: bIdx === 0,
              isLast: isLastBatch,
              isFull: !splitEnabled,
              segBase: bIdx,
              totalSegsOverride: splitEnabled ? segTotal : 0,
              logTagPrefix: splitEnabled ? `Batch ${bIdx + 1}/${segTotal}` : 'Full PDF',
              signal,
              emit: (evt) => {
                if (bIdx === activeEmitIdx) emit(evt);
                else entry.events.push(evt);
              },
            },
            req,
            res,
            config,
          ).finally(() => {
            entry.done = true;
            advanceEmitter();
          });
        };

        if (bIdx === 0) {
          entry.promise = runBatch();
          entry.promise.catch(() => {});
        } else {
          bgChain = bgChain.then(runBatch, runBatch);
          entry.promise = bgChain;
          entry.promise.catch(() => {});
        }
      };

      for await (const evt of config.extractPdfStreamImpl({
        pdfBytes,
        mode: config.pdfExtractor,
        signal,
      })) {
        if (evt.type === 'info') {
          totalPages = Number(evt.pages || 1);
          readablePages = Number(evt.readable_pages || totalPages);
          splitEnabled = readablePages > FIRST_BATCH_PAGES;
          batchSizes = planPdfBatches(readablePages);
          logInfo(
            'PDF',
            `Detected ${totalPages} page(s) (digital: ${evt.digital_pages ?? totalPages}, scanned: ${evt.scanned_pages ?? 0})${splitEnabled ? ` -> first ${FIRST_BATCH_PAGES} page(s) immediate + ${batchSizes.slice(1).join('+')} background` : ''}`,
          );
          emit({
            type: 'meta',
            mode: 'full',
            pages: totalPages,
            batches: batchSizes.length,
            digital: evt.digital_pages ?? totalPages,
            scanned: evt.scanned_pages ?? 0,
          });
        } else if (evt.type === 'page' && evt.text) {
          logInfo(
            `Page ${evt.page}/${evt.total}`,
            `Extracted via ${evt.extractor} in ${evt.ms}ms (${evt.text.length} chars)`,
          );
          emit({ type: 'progress', stage: 'extract', done: evt.page, total: evt.total });
          allPages.push({ page: evt.page, text: evt.text });
          storage?.savePage(evt.page, evt.text);

          const bIdx = scheduledBatches.length;
          const targetSize = batchSizes[bIdx] ?? FIRST_BATCH_PAGES;
          const haveEnough = allPages.length - nextBatchStart >= targetSize;
          if (haveEnough && bIdx < batchSizes.length - 1) {
            const endIdx = nextBatchStart + targetSize;
            scheduleBatch(nextBatchStart, endIdx, allPages[nextBatchStart].page, false);
            nextBatchStart = endIdx;
          }
        }
      }

      if (!allPages.length) throw new Error('No readable text found in PDF');
      storage?.saveFull(allPages);

      if (allPages.length > nextBatchStart) {
        if (nextBatchStart === 0) splitEnabled = false;
        scheduleBatch(nextBatchStart, allPages.length, allPages[nextBatchStart].page, true);
        nextBatchStart = allPages.length;
      }

      let totalSentences = 0;
      for (const batch of scheduledBatches) {
        totalSentences += await batch.promise;
      }
      advanceEmitter();
      if (signal.aborted) return 0;
      if (totalSentences === 0) throw new Error('Could not generate an explanation for this PDF');
      logInfo('Done', `Full PDF completed (${totalPages} page(s), ${totalSentences} sentence(s) in ${Date.now() - reqStart}ms)`);
      return totalSentences;
    }

    // Producer: extracts Page 1 first, then continues extracting Pages 2..N in the background.
    const pageQueue = [];
    const collectedPages = [];
    let readableTotal = 0;
    let extractDone = false;
    let extractError = null;
    let wakeConsumer = null;
    const wake = () => {
      if (wakeConsumer) {
        const fn = wakeConsumer;
        wakeConsumer = null;
        fn();
      }
    };

    const producer = (async () => {
      try {
        for await (const evt of config.extractPdfStreamImpl({
          pdfBytes,
          mode: config.pdfExtractor,
          signal,
        })) {
          if (evt.type === 'info') {
            readableTotal = Number(evt.readable_pages ?? evt.pages ?? 1);
            logInfo(
              'PDF',
              `Detected ${evt.pages} page(s) (digital: ${evt.digital_pages ?? evt.pages}, scanned: ${evt.scanned_pages ?? 0})`,
            );
            emit({
              type: 'meta',
              mode: 'page',
              pages: evt.pages,
              digital: evt.digital_pages ?? evt.pages,
              scanned: evt.scanned_pages ?? 0,
            });
          } else if (evt.type === 'page' && evt.text) {
            logInfo(
              `Page ${evt.page}/${evt.total}`,
              `Extracted via ${evt.extractor} in ${evt.ms}ms (${evt.text.length} chars)`,
            );
            emit({ type: 'progress', stage: 'extract', done: evt.page, total: evt.total });
            collectedPages.push({ page: evt.page, text: evt.text });
            storage?.savePage(evt.page, evt.text);
            storage?.saveSplit(evt.page, evt.page, evt.page, evt.text);
            pageQueue.push(evt);
            wake();
          }
        }
        if (collectedPages.length) storage?.saveFull(collectedPages);
      } catch (err) {
        extractError = err;
      } finally {
        extractDone = true;
        wake();
      }
    })();

    let totalSentences = 0;
    let pagesProcessed = 0;

    try {
      while (!signal.aborted) {
        if (pageQueue.length > 0) {
          const pageInfo = pageQueue.shift();
          pagesProcessed++;
          const isFirst = pagesProcessed === 1;
          const isLast =
            pagesProcessed >= readableTotal ||
            (extractDone && pageQueue.length === 0) ||
            pageInfo.page >= pageInfo.total;

          totalSentences += await streamKimiForText(
            pageInfo.text,
            { page: pageInfo.page, total: pageInfo.total },
            language,
            { isFirst, isLast, isFull: false, signal, emit },
            req,
            res,
            config,
          );
          continue;
        }

        if (extractDone) {
          if (extractError) throw extractError;
          break;
        }

        await new Promise((resolve) => {
          wakeConsumer = resolve;
        });
      }

      await producer;
      if (signal.aborted) return 0;
      if (totalSentences === 0) throw new Error('Could not generate an explanation for this PDF');
      logInfo('Done', `Completed ${pagesProcessed} page(s), ${totalSentences} sentence(s) in ${Date.now() - reqStart}ms`);
      return totalSentences;
    } catch (err) {
      await producer.catch(() => {});
      throw err;
    }
  } finally {
    await storage?.flush();
  }
}

async function handleAnalyze(req, res, config) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'POST' });
    return;
  }

  const contentType = req.headers['content-type'] || '';
  if (!contentType.toLowerCase().includes('multipart/form-data')) {
    sendJson(res, 400, { error: 'Expected multipart/form-data upload' });
    return;
  }

  let form;
  try {
    const rawBody = await readRequestBody(req);
    const parsedReq = new Request('http://localhost/api/analyze', {
      method: 'POST',
      headers: { 'content-type': contentType },
      body: rawBody,
    });
    form = await parsedReq.formData();
  } catch (err) {
    sendJson(res, err.status || 400, { error: err.message || 'Invalid form upload' });
    return;
  }

  const file = form.get('file');
  const language = String(form.get('language') || 'en').trim().toLowerCase();
  const flowMode = String(form.get('mode') || 'page').trim().toLowerCase() === 'full' ? 'full' : 'page';
  if (!file || typeof file === 'string' || file.size === 0) {
    sendJson(res, 400, { error: 'Please upload a PDF file' });
    return;
  }

  const pdfBytes = Buffer.from(await file.arrayBuffer());
  if (!pdfBytes.subarray(0, 1024).toString('latin1').includes('%PDF-')) {
    sendJson(res, 400, { error: 'Only valid PDF files are supported' });
    return;
  }

  // Hidden/disabled unless PDF_EXTRACTOR=vision is explicitly set in .env
  if (config.pdfExtractor === 'vision') {
    await handleLegacyVisionAnalyze(req, res, pdfBytes, file.name, language, config);
    return;
  }

  if (!config.kimiApiKey) {
    sendJson(res, 500, { error: 'KIMI_API_KEY is not configured on the server' });
    return;
  }

  const clientAbort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.on('close', onClose);

  let headersSent = false;
  const emit = (evt) => {
    if (res.writableEnded || res.closed || clientAbort.signal.aborted) return;
    if (!headersSent) {
      headersSent = true;
      res.writeHead(200, {
        'content-type': 'application/x-ndjson; charset=utf-8',
        'cache-control': 'no-store',
      });
    }
    writeNdjson(res, evt);
  };

  try {
    await runPdfAnalysisPipeline({
      pdfBytes,
      fileName: file.name,
      language,
      flowMode,
      signal: clientAbort.signal,
      emit,
      req,
      res,
      config,
    });
    if (res.writableEnded || res.closed) return;
    writeNdjson(res, { type: 'done' });
    res.end();
  } catch (err) {
    clientAbort.abort();
    if (res.writableEnded || res.closed || err?.name === 'AbortError') {
      logInfo('Aborted', 'Client closed request');
      return;
    }
    const errMsg = err?.message === TIMEOUT_REASON ? 'Analysis request timed out' : err?.message || 'Could not process PDF';
    logInfo('Error', errMsg);
    if (!headersSent && !res.headersSent) {
      sendJson(res, err?.message === TIMEOUT_REASON ? 504 : 502, { error: errMsg });
    } else {
      writeNdjson(res, { type: 'error', error: errMsg });
      res.end();
    }
  } finally {
    res.off('close', onClose);
  }
}

/* ============================================================================
 * HIDDEN / LEGACY VISION AI PIPELINE (kept inactive unless PDF_EXTRACTOR=vision)
 * ============================================================================ */
const VISION_EXTRACT_PROMPT =
  'Extract all visible text, lab test names, numeric values, units, reference ranges, flags (Normal/High/Low/Borderline), and clinician notes from this page accurately and concisely.';

function extractNewBatchContent(parsed, entry) {
  const seenBatches = entry?.seenBatches ?? 0;
  const batches = Array.isArray(parsed?.batch_reports) ? parsed.batch_reports : null;
  if (batches && batches.length > 0) {
    const fresh = batches.slice(seenBatches);
    const rawText = fresh.map((b) => (typeof b?.report === 'string' ? b.report.trim() : '')).filter(Boolean).join('\n\n');
    return { rawText, nextSeenBatches: batches.length };
  }
  const fullClean = cleanForSpeech(extractSummaryText(parsed));
  return { rawText: seenBatches ? '' : fullClean, nextSeenBatches: fullClean ? 1 : seenBatches };
}

async function handleLegacyVisionAnalyze(req, res, pdfBytes, fileName, language, config) {
  if (!config.apiKey) {
    sendJson(res, 500, { error: 'ZCHAT_API_KEY is not configured on the server' });
    return;
  }
  const upstreamForm = new FormData();
  upstreamForm.append('model', config.model);
  upstreamForm.append('prompt', VISION_EXTRACT_PROMPT);
  if (!/\/fast\/?$/.test(config.apiUrl)) upstreamForm.append('mode', 'progressive');
  if (config.batchSize > 0) upstreamForm.append('batch_size', String(config.batchSize));
  if (config.maxTokens > 0) upstreamForm.append('max_tokens', String(config.maxTokens));
  upstreamForm.append('file', new Blob([pdfBytes], { type: 'application/pdf' }), fileName || 'document.pdf');

  try {
    const upstreamRes = await fetchWithClientAbort(
      req,
      res,
      config.apiUrl,
      { method: 'POST', headers: { Authorization: `Bearer ${config.apiKey}` }, body: upstreamForm },
      config.fetchImpl,
    );
    const rawText = await upstreamRes.text();
    if (!upstreamRes.ok) {
      sendJson(res, upstreamRes.status >= 500 ? 502 : upstreamRes.status, { error: `Analysis API returned ${upstreamRes.status}` });
      return;
    }
    const parsed = parseUpstreamPayload(rawText, upstreamRes.headers.get('content-type') || '');
    const jobId = typeof parsed?.job_id === 'string' ? parsed.job_id : '';
    const status = typeof parsed?.status === 'string' ? parsed.status : 'completed';
    const { rawText: page1Raw, nextSeenBatches } = extractNewBatchContent(parsed, { seenBatches: 0 });
    if (jobId && status === 'processing') {
      config.pruneJobs();
      config.jobs.set(jobId, { language, seenBatches: nextSeenBatches, updatedAt: Date.now() });
    }
    sendJson(res, 200, { jobId, status, text: cleanForSpeech(page1Raw), completedPages: Number(parsed?.completed_pages ?? 1), totalPages: Number(parsed?.total_pages ?? 1) });
  } catch {
    if (!res.writableEnded && !res.closed) sendJson(res, 502, { error: 'Legacy vision service failed' });
  }
}

async function handleLegacyJobStatus(req, res, jobId, config) {
  if (config.pdfExtractor !== 'vision') {
    sendJson(res, 404, { error: 'Legacy vision job polling is disabled' });
    return;
  }
  if (req.method !== 'GET') {
    sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'GET' });
    return;
  }
  if (!config.apiKey || !/^[A-Za-z0-9_.-]{1,128}$/.test(jobId)) {
    sendJson(res, 400, { error: 'Invalid request' });
    return;
  }
  try {
    const upstreamRes = await fetchWithClientAbort(
      req,
      res,
      buildJobsUrl(config.apiUrl, jobId),
      { method: 'GET', headers: { Authorization: `Bearer ${config.apiKey}` } },
      config.fetchImpl,
    );
    const parsed = parseUpstreamPayload(await upstreamRes.text(), upstreamRes.headers.get('content-type') || '');
    const status = typeof parsed?.status === 'string' ? parsed.status : 'completed';
    const entry = config.jobs.get(jobId) || { seenBatches: 0 };
    const { rawText, nextSeenBatches } = extractNewBatchContent(parsed, entry);
    entry.seenBatches = nextSeenBatches;
    entry.updatedAt = Date.now();
    if (status !== 'processing') config.jobs.delete(jobId);
    else config.jobs.set(jobId, entry);
    sendJson(res, 200, { jobId, status, text: cleanForSpeech(rawText), completedPages: Number(parsed?.completed_pages ?? 0), totalPages: Number(parsed?.total_pages ?? 0) });
  } catch {
    if (!res.writableEnded && !res.closed) sendJson(res, 502, { error: 'Could not reach legacy job service' });
  }
}

async function handleTts(req, res, config) {
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'POST' });
    return;
  }

  let body;
  try {
    const raw = await readRequestBody(req, 64 * 1024);
    body = JSON.parse(raw.toString('utf8'));
  } catch (err) {
    sendJson(res, err.status || 400, { error: 'Invalid JSON request' });
    return;
  }

  const text = typeof body?.text === 'string' ? body.text.trim() : '';
  const language = String(body?.language || 'en').trim().toLowerCase();
  if (!text) {
    sendJson(res, 400, { error: 'Missing text for speech synthesis' });
    return;
  }
  if (text.length > MAX_TTS_TEXT_LEN) {
    sendJson(res, 400, { error: 'Text exceeds maximum length for a single TTS chunk' });
    return;
  }

  const voice = config.ttsVoices[language] || config.ttsVoices.en;
  const clientAbort = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) clientAbort.abort();
  };
  res.on('close', onClose);
  const t0 = Date.now();

  try {
    const mp3 = await config.ttsImpl({
      text,
      voice,
      rate: config.ttsRate,
      signal: clientAbort.signal,
    });
    if (res.writableEnded || res.closed) return;
    logInfo('TTS', `${voice} -> ${(mp3.length / 1024).toFixed(1)} KB MP3 in ${Date.now() - t0}ms`);
    res.writeHead(200, {
      'content-type': 'audio/mpeg',
      'content-length': mp3.length,
      'cache-control': 'no-store',
    });
    res.end(mp3);
  } catch (err) {
    if (res.writableEnded || res.closed || err?.name === 'AbortError') return;
    logInfo('TTS Error', err.message);
    sendJson(res, 502, { error: 'Microsoft TTS service unavailable' });
  } finally {
    res.off('close', onClose);
  }
}

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

function consumeWsFrames(state, chunk, maxPayload, onFrame) {
  state.buf = Buffer.concat([state.buf, chunk]);
  while (state.buf.length >= 2) {
    const b0 = state.buf[0];
    const b1 = state.buf[1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    if (!masked) {
      const err = new Error('Unmasked client frame');
      err.wsCode = 1002;
      throw err;
    }

    let len = b1 & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (state.buf.length < 4) return;
      len = state.buf.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (state.buf.length < 10) return;
      const bigLen = state.buf.readBigUInt64BE(2);
      if (bigLen > BigInt(maxPayload)) {
        const err = new Error('Payload too large');
        err.wsCode = 1009;
        throw err;
      }
      len = Number(bigLen);
      offset = 10;
    }

    if (len > maxPayload) {
      const err = new Error('Payload too large');
      err.wsCode = 1009;
      throw err;
    }
    if (state.buf.length < offset + 4 + len) return;

    const mask = state.buf.subarray(offset, offset + 4);
    const payload = Buffer.from(state.buf.subarray(offset + 4, offset + 4 + len));
    for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
    state.buf = state.buf.subarray(offset + 4 + len);

    if (opcode >= 0x8) {
      onFrame(opcode, payload);
      continue;
    }

    if (opcode !== 0) {
      state.fragOpcode = opcode;
      state.fragChunks = [payload];
      state.fragLen = payload.length;
    } else if (state.fragOpcode) {
      state.fragLen += payload.length;
      if (state.fragLen > maxPayload) {
        const err = new Error('Payload too large');
        err.wsCode = 1009;
        throw err;
      }
      state.fragChunks.push(payload);
    }

    if (fin && state.fragOpcode) {
      const full = state.fragChunks.length === 1 ? state.fragChunks[0] : Buffer.concat(state.fragChunks);
      const finalOpcode = state.fragOpcode;
      state.fragOpcode = 0;
      state.fragChunks = [];
      state.fragLen = 0;
      onFrame(finalOpcode, full);
    }
  }
}

function handleAnalyzeWebSocket(req, socket, head, config) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
    socket.destroy();
    return;
  }

  const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\n' +
    'Connection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  let closed = false;
  let activeAbort = null;
  let pendingStart = null;

  const sendFrame = (opcode, payload) => {
    if (closed || socket.destroyed || socket.writableEnded) return;
    socket.write(encodeWsFrame(opcode, payload));
  };
  const sendWsJson = (obj) => sendFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));

  const abortActive = () => {
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  };

  const closeSocket = (code = 1000) => {
    if (closed) return;
    closed = true;
    abortActive();
    if (!socket.destroyed && !socket.writableEnded) {
      const b = Buffer.allocUnsafe(2);
      b.writeUInt16BE(code, 0);
      socket.end(encodeWsFrame(0x8, b));
    }
  };

  const startRun = async (meta, pdfBytes) => {
    abortActive();
    if (config.pdfExtractor === 'vision') {
      sendWsJson({ type: 'error', error: 'Use HTTP endpoint for legacy vision mode' });
      return;
    }
    if (!config.kimiApiKey) {
      sendWsJson({ type: 'error', error: 'KIMI_API_KEY is not configured on the server' });
      return;
    }
    if (!pdfBytes?.length || !pdfBytes.subarray(0, 1024).toString('latin1').includes('%PDF-')) {
      sendWsJson({ type: 'error', error: 'Only valid PDF files are supported' });
      return;
    }

    const runAbort = new AbortController();
    activeAbort = runAbort;
    const language = String(meta?.language || 'en').trim().toLowerCase();
    const flowMode = String(meta?.mode || 'full').trim().toLowerCase() === 'full' ? 'full' : 'page';
    const voice = config.ttsVoices[language] || config.ttsVoices.en;

    let nextSeq = 0;
    let ttsActive = 0;
    const ttsQueue = [];
    const ttsPendingPromises = [];

    const pumpTtsQueue = () => {
      while (ttsActive < WORKER_POOL_SIZE && ttsQueue.length > 0 && !runAbort.signal.aborted && !closed) {
        const item = ttsQueue.shift();
        ttsActive++;
        const t0 = Date.now();
        config.ttsImpl({
          text: item.text,
          voice,
          rate: config.ttsRate,
          signal: runAbort.signal,
        })
          .then((mp3) => {
            if (runAbort.signal.aborted || closed) return;
            logInfo('TTS WS', `[#${item.seq}] ${voice} -> ${(mp3.length / 1024).toFixed(1)} KB MP3 in ${Date.now() - t0}ms`);
            const packet = Buffer.allocUnsafe(4 + mp3.length);
            packet.writeUInt32BE(item.seq, 0);
            mp3.copy(packet, 4);
            sendFrame(0x2, packet);
          })
          .catch((err) => {
            if (runAbort.signal.aborted || closed || err?.name === 'AbortError') return;
            logInfo('TTS WS Fallback', `[#${item.seq}] ${err.message}`);
            sendWsJson({ type: 'tts_fallback', seq: item.seq, text: item.text, language });
          })
          .finally(() => {
            ttsActive--;
            item.resolveDone();
            pumpTtsQueue();
          });
      }
    };

    const enqueueTts = (seq, text) => {
      let resolveDone;
      const done = new Promise((r) => { resolveDone = r; });
      ttsPendingPromises.push(done);
      ttsQueue.push({ seq, text, resolveDone });
      pumpTtsQueue();
    };

    try {
      await runPdfAnalysisPipeline({
        pdfBytes,
        fileName: meta?.name,
        language,
        flowMode,
        signal: runAbort.signal,
        emit: (evt) => {
          if (runAbort.signal.aborted || closed) return;
          if (evt.type === 'sentence' && evt.text) {
            const seq = nextSeq++;
            sendWsJson({ type: 'sentence', seq, page: evt.page, text: evt.text });
            enqueueTts(seq, evt.text);
          } else {
            sendWsJson(evt);
          }
        },
        req,
        res: null,
        config,
      });

      await Promise.all(ttsPendingPromises);
      if (runAbort.signal.aborted || closed) return;
      sendWsJson({ type: 'done', sentences: nextSeq });
    } catch (err) {
      runAbort.abort();
      for (const item of ttsQueue.splice(0)) item.resolveDone();
      if (closed || runAbort.signal.aborted && err?.name === 'AbortError') {
        logInfo('WS Aborted', 'Client closed or restarted request');
        return;
      }
      if (err?.name === 'AbortError') return;
      const errMsg = err?.message === TIMEOUT_REASON ? 'Analysis request timed out' : err?.message || 'Could not process PDF';
      logInfo('WS Error', errMsg);
      sendWsJson({ type: 'error', error: errMsg });
    } finally {
      if (activeAbort === runAbort) activeAbort = null;
    }
  };

  const state = { buf: Buffer.alloc(0), fragOpcode: 0, fragChunks: [], fragLen: 0 };
  const onData = (chunk) => {
    try {
      consumeWsFrames(state, chunk, MAX_UPLOAD_BYTES + 4096, (opcode, payload) => {
        if (opcode === 0x8) {
          closeSocket(1000);
        } else if (opcode === 0x9) {
          sendFrame(0xA, payload);
        } else if (opcode === 0x1) {
          let msg;
          try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
          if (msg?.type === 'abort') {
            pendingStart = null;
            abortActive();
          } else if (msg?.type === 'start') {
            abortActive();
            pendingStart = msg;
          }
        } else if (opcode === 0x2) {
          const meta = pendingStart || {};
          pendingStart = null;
          startRun(meta, payload).catch(() => {});
        }
      });
    } catch (err) {
      closeSocket(err.wsCode || 1002);
    }
  };

  socket.on('data', onData);
  socket.on('close', () => { closed = true; abortActive(); });
  socket.on('error', () => { closed = true; abortActive(); });
  if (head?.length) onData(head);
}

export function createAppServer(options = {}) {
  const jobs = new Map();
  const pruneJobs = () => {
    const cutoff = Date.now() - JOB_TTL_MS;
    for (const [id, entry] of jobs) {
      if (entry.updatedAt < cutoff) jobs.delete(id);
    }
  };

  const rawMaxTokens = Number(options.maxTokens ?? process.env.ZCHAT_MAX_TOKENS ?? 0);
  const rawBatchSize = Number(options.batchSize ?? process.env.ZCHAT_BATCH_SIZE ?? 1);
  const rawKimiMaxTokens = Number(options.kimiMaxTokens ?? process.env.KIMI_MAX_TOKENS ?? 1200);

  const stopTtsWorkers = () => {
    if (!ttsWorkerPool) return;
    ttsWorkerPool.stop();
    ttsWorkerPool = null;
  };

  const config = {
    rootDir: options.rootDir || ROOT,
    uploadsDir: 'uploadsDir' in options ? options.uploadsDir : path.join(options.rootDir || ROOT, 'uploads'),
    pdfExtractor: String(options.pdfExtractor || process.env.PDF_EXTRACTOR || 'auto').trim().toLowerCase(),
    apiKey: options.apiKey ?? process.env.ZCHAT_API_KEY ?? '',
    apiUrl: options.apiUrl || process.env.ZCHAT_API_URL || DEFAULT_API_URL,
    model: options.model || process.env.ZCHAT_MODEL || 'qwen3-vl-8b',
    batchSize: Number.isFinite(rawBatchSize) && rawBatchSize > 0 ? Math.floor(rawBatchSize) : 1,
    maxTokens: Number.isFinite(rawMaxTokens) && rawMaxTokens > 0 ? Math.floor(rawMaxTokens) : 0,
    kimiApiKey: options.kimiApiKey ?? process.env.KIMI_API_KEY ?? '',
    kimiApiUrl: options.kimiApiUrl || process.env.KIMI_API_URL || DEFAULT_KIMI_URL,
    kimiModel: options.kimiModel || process.env.KIMI_MODEL || 'kimi-linear-48b',
    kimiMaxTokens: Number.isFinite(rawKimiMaxTokens) && rawKimiMaxTokens > 0 ? Math.floor(rawKimiMaxTokens) : 0,
    ttsVoices: {
      en: options.ttsVoices?.en || process.env.TTS_VOICE_EN || 'en-US-AvaMultilingualNeural',
      hi: options.ttsVoices?.hi || process.env.TTS_VOICE_HI || 'hi-IN-SwaraNeural',
      zh: options.ttsVoices?.zh || process.env.TTS_VOICE_ZH || 'zh-CN-XiaoxiaoNeural',
    },
    ttsRate: options.ttsRate || process.env.TTS_RATE || '+0%',
    extractPdfStreamImpl: options.extractPdfStreamImpl || extractPdfPagesStream,
    ttsImpl: options.ttsImpl || (async ({ text, voice, rate, signal }) => {
      initTtsWorkerPool();
      try {
        const mp3 = await ttsWorkerPool.synthesize({ text, voice, rate, signal });
        if (!mp3?.length) throw new Error('edge-tts returned empty audio');
        return mp3;
      } catch (err) {
        if (err?.name === 'AbortError') throw err;
        throw err;
      }
    }),
    fetchImpl: options.fetchImpl || globalThis.fetch,
    jobs,
    pruneJobs,
  };

  process.on('exit', stopTtsWorkers);
  const sigs = ['SIGINT', 'SIGTERM'].filter((sig) => !process.listenerCount(sig));
  for (const sig of sigs) {
    process.on(sig, () => {
      stopTtsWorkers();
      process.exit(0);
    });
  }

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    let task;
    if (pathname === '/api/analyze') {
      task = handleAnalyze(req, res, config);
    } else if (pathname === '/api/tts') {
      task = handleTts(req, res, config);
    } else if (pathname.startsWith('/api/analyze/jobs/')) {
      const jobId = decodeURIComponent(pathname.slice('/api/analyze/jobs/'.length));
      task = handleLegacyJobStatus(req, res, jobId, config);
    } else {
      task = handleStatic(req, res, pathname, config.rootDir);
    }
    task.catch((err) => {
      console.error('Unhandled request error:', err);
      if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' });
      else res.end();
    });
  });

  const wsSockets = new Set();
  const origCloseAll = server.closeAllConnections?.bind(server);
  if (origCloseAll) {
    server.closeAllConnections = () => {
      for (const sock of wsSockets) {
        try { sock.destroy(); } catch {}
      }
      wsSockets.clear();
      return origCloseAll();
    };
  }

  server.on('upgrade', (req, socket, head) => {
    const pathname = new URL(req.url || '/', 'http://localhost').pathname;
    if (pathname === '/ws') {
      wsSockets.add(socket);
      socket.once('close', () => wsSockets.delete(socket));
      handleAnalyzeWebSocket(req, socket, head, config);
    } else {
      socket.destroy();
    }
  });

  return server;
}

/**
 * Return reachable non-loopback IPv4 addresses, preferring physical LAN interfaces over VM/WSL virtual switches.
 */
export function getNetworkAddresses(interfaces = os.networkInterfaces()) {
  const physical = new Set();
  const fallback = new Set();
  for (const [name, list] of Object.entries(interfaces || {})) {
    const isVirtual = /^vethernet\b|hyper-v|wsl|docker|virtualbox|vbox|vmware|loopback/i.test(name);
    for (const entry of list || []) {
      if (!entry || entry.internal) continue;
      const isV4 = entry.family === 'IPv4' || entry.family === 4;
      if (!isV4 || !entry.address || entry.address.startsWith('169.254.')) continue;
      fallback.add(entry.address);
      if (!isVirtual) physical.add(entry.address);
    }
  }
  return [...(physical.size ? physical : fallback)];
}

async function start() {
  await loadEnvFile();
  await fs.mkdir(path.join(ROOT, 'uploads'), { recursive: true });
  const host = process.env.HOST || '127.0.0.1';
  const basePort = Number(process.env.PORT || 8080);
  const server = createAppServer();

  const listenOn = (port) =>
    new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    });

  let activePort;
  try {
    activePort = await listenOn(basePort);
  } catch (err) {
    if (err.code !== 'EADDRINUSE') throw err;
    activePort = await listenOn(0);
  }

  initTtsWorkerPool();
  if (host === '0.0.0.0' || host === '::') {
    logInfo('Server', `Health with AI listening on local: http://127.0.0.1:${activePort}`);
    for (const ip of getNetworkAddresses()) {
      logInfo('Server', `Health with AI listening on IP:    http://${ip}:${activePort}`);
    }
  } else {
    logInfo('Server', `Health with AI listening at http://${host}:${activePort}`);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  start().catch((err) => {
    console.error('Failed to start server:', err);
    process.exitCode = 1;
  });
}
