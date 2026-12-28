// The one API call of this page. Put the address of your API here; nothing else has to change.
window.API = {
  url: '/api/analyze',     // local server proxy endpoint (keeps API key on the server)
  wsUrl: '/ws',            // WebSocket endpoint for real-time sentence -> parallel audio streaming
  jobsUrl: '/api/analyze/jobs', // polling endpoint for multi-page background jobs
  ttsUrl: '/api/tts',      // Microsoft Edge neural TTS endpoint (returns MP3)
  pollMs: 2500,            // milliseconds between job status polls
  fileField: 'file',       // the name your API expects for the PDF
  languageField: 'language', // the name it expects for the language: en, hi or zh
  modeField: 'mode',       // 'page' (1 by 1) or 'full' (all pages together)
  timeout: 180             // seconds to wait for the answer
};
// Never put a secret key in this file: everyone who opens the page can read it. Keep the key on your server, and let your server call the AI.
//
// What is sent:   POST, multipart form data, with the PDF and the language
// What may come back, any one of these:
//   1. an audio file (MP3 or WAV)
//   2. JSON with audio:  { "audio": "https://... or base64" }
//   3. JSON with text:   { "text": "...", "jobId": "...", "status": "processing|completed" }
// On another domain than the page, the API must allow the page's address (CORS).
async function fetchChecked(url, options, signal, timeoutSec) {
  const stop = new AbortController(), wait = stop.signal;
  const onAbort = () => stop.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => stop.abort(), timeoutSec * 1000);
  try {
    const r = await fetch(url, { signal: wait, ...options });
    if (!r.ok) {
      let detail = '';
      try { const err = await r.json(); if (err?.error) detail = ': ' + err.error; } catch {}
      throw new Error('API answered ' + r.status + detail);
    }
    return r;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

window.askApi = async function (pdf, language, signal) { // gives { audio } or { text, jobId, status, completedPages, totalPages }
  const A = window.API; if (!A.url) throw new Error('no address');
  const form = new FormData(); form.append(A.fileField, pdf, pdf.name); form.append(A.languageField, language);
  const res = await fetchChecked(A.url, { method: 'POST', body: form }, signal, A.timeout);
  const type = res.headers.get('content-type') || '';
  if (/^(audio|video)\/|octet-stream/.test(type)) return { audio: await res.arrayBuffer() };
  if (!/json/.test(type)) { const text = (await res.text()).trim(); if (!text || /html/.test(type)) throw new Error('no answer in the response'); return { status: 'completed', text }; }
  const d = await res.json(), sound = d.audio || d.audio_url || d.audioUrl, text = d.text || d.report || d.response || d.answer || d.message;
  if (typeof sound === 'string' && sound) {
    if (/^(https?:|\/|\.)/.test(sound) && !/^\/\/[A-Za-z0-9+/]{40}/.test(sound)) return { audio: await (await fetchChecked(new URL(sound, A.url.startsWith('http') ? A.url : location.href), {}, signal, A.timeout)).arrayBuffer() };
    return { audio: Uint8Array.from(atob(sound.replace(/^data:[^,]*,/, '')), c => c.charCodeAt(0)).buffer };
  }
  const clean = typeof text === 'string' ? text.trim() : '';
  if (d.jobId || d.status === 'processing') {
    return {
      jobId: d.jobId || '',
      status: d.status || 'completed',
      text: clean,
      completedPages: Number(d.completedPages ?? (clean ? 1 : 0)),
      totalPages: Number(d.totalPages ?? 1),
      imagesCompleted: Number(d.imagesCompleted ?? 0),
      imagesTotal: Number(d.imagesTotal ?? 0)
    };
  }
  if (clean) return { status: 'completed', text: clean };
  throw new Error('no answer in the response');
};

window.pollApiJob = async function (jobId, signal) {
  const A = window.API;
  const res = await fetchChecked(`${A.jobsUrl}/${encodeURIComponent(jobId)}`, { method: 'GET' }, signal, A.timeout);
  const d = await res.json();
  return {
    jobId: d.jobId || jobId,
    status: d.status || 'completed',
    text: typeof d.text === 'string' ? d.text.trim() : '',
    completedPages: Number(d.completedPages ?? 0),
    totalPages: Number(d.totalPages ?? 0),
    imagesCompleted: Number(d.imagesCompleted ?? 0),
    imagesTotal: Number(d.imagesTotal ?? 0)
  };
};

async function askViaWebSocket(pdf, language, { mode = 'full', signal, onMeta, onProgress, onSentence, onAudio, onTtsFallback } = {}, A) {
  const wsProto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const wsPath = A.wsUrl || '/ws';
  const wsUrl = /^wss?:\/\//.test(wsPath) ? wsPath : `${wsProto}//${location.host}${wsPath}`;
  const pdfBytes = await pdf.arrayBuffer();
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    let settled = false;
    let started = false;
    let gotAny = false;
    let idleTimer = null;

    const cleanup = () => {
      clearTimeout(idleTimer);
      signal?.removeEventListener('abort', onAbort);
    };
    const resetIdle = () => {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanup();
          try { ws.close(); } catch {}
          reject(new Error('WebSocket timeout'));
        }
      }, (A.timeout || 180) * 1000);
    };
    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn(val);
    };
    const onAbort = () => {
      try { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'abort' })); ws.close(); } catch {}
      finish(reject, new DOMException('Aborted', 'AbortError'));
    };
    if (signal?.aborted) { onAbort(); return; }
    signal?.addEventListener('abort', onAbort, { once: true });
    resetIdle();

    ws.onopen = () => {
      if (signal?.aborted || settled) { try { ws.close(); } catch {} return; }
      ws.send(JSON.stringify({ type: 'start', language, mode, name: pdf.name || 'report.pdf', size: pdf.size }));
      ws.send(pdfBytes);
    };

    ws.onmessage = (evt) => {
      if (settled) return;
      resetIdle();
      if (evt.data instanceof ArrayBuffer) {
        if (evt.data.byteLength <= 4) return;
        const seq = new DataView(evt.data).getUint32(0);
        onAudio?.(evt.data.slice(4), seq);
        return;
      }
      if (typeof evt.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(evt.data); } catch { return; }
      if (msg.type === 'meta') { started = true; onMeta?.(msg); }
      else if (msg.type === 'progress') { started = true; onProgress?.(msg); }
      else if (msg.type === 'sentence' && msg.text) { started = true; gotAny = true; onSentence?.(msg.text, msg.seq); }
      else if (msg.type === 'tts_fallback') { started = true; onTtsFallback?.(msg.seq, msg.text, msg.language); }
      else if (msg.type === 'error') {
        try { ws.close(); } catch {}
        finish(reject, Object.assign(new Error(msg.error || 'WebSocket stream error'), { fallbackHttp: !started }));
      } else if (msg.type === 'done') {
        try { ws.close(); } catch {}
        if (!gotAny) finish(reject, new Error('no answer in the response'));
        else finish(resolve, { streamed: true, via: 'ws' });
      }
    };

    ws.onerror = () => {
      if (!settled) finish(reject, Object.assign(new Error('WebSocket connection error'), { fallbackHttp: !started }));
    };
    ws.onclose = () => {
      if (!settled) finish(reject, Object.assign(new Error('WebSocket closed unexpectedly'), { fallbackHttp: !started }));
    };
  });
}

window.askApiStream = async function (pdf, language, { mode = 'full', signal, onMeta, onProgress, onSentence, onAudio, onTtsFallback } = {}) {
  const A = window.API;
  if (!A.url) throw new Error('no address');

  if (typeof WebSocket === 'function' && onAudio && (!A.url || A.url.startsWith('/'))) {
    try {
      return await askViaWebSocket(pdf, language, { mode, signal, onMeta, onProgress, onSentence, onAudio, onTtsFallback }, A);
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted || !err?.fallbackHttp) throw err;
    }
  }

  const form = new FormData();
  form.append(A.fileField, pdf, pdf.name);
  form.append(A.languageField, language);
  if (A.modeField) form.append(A.modeField, mode);

  const streamStop = new AbortController();
  const onParentAbort = () => streamStop.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });
  let idleTimer = null;
  const resetIdle = () => { clearTimeout(idleTimer); idleTimer = setTimeout(() => streamStop.abort(), (A.timeout || 180) * 1000); };

  try {
    const res = await fetchChecked(A.url, { method: 'POST', body: form }, streamStop.signal, A.timeout);
    const type = res.headers.get('content-type') || '';

    if (/x-ndjson|ndjson/i.test(type) && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      let gotAny = false;
      resetIdle();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetIdle();
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const evt = JSON.parse(line);
          if (evt.type === 'meta') onMeta?.(evt);
          else if (evt.type === 'progress') onProgress?.(evt);
          else if (evt.type === 'sentence' && evt.text) { gotAny = true; onSentence?.(evt.text); }
          else if (evt.type === 'error') throw new Error(evt.error || 'Stream error');
        }
      }
      const tail = buf.trim();
      if (tail) {
        const evt = JSON.parse(tail);
        if (evt.type === 'sentence' && evt.text) { gotAny = true; onSentence?.(evt.text); }
        else if (evt.type === 'error') throw new Error(evt.error || 'Stream error');
      }
      if (!gotAny) throw new Error('no answer in the response');
      return { streamed: true };
    }

    if (/^(audio|video)\/|octet-stream/.test(type)) return { audio: await res.arrayBuffer() };
    if (!/json/.test(type)) {
      const text = (await res.text()).trim();
      if (!text || /html/.test(type)) throw new Error('no answer in the response');
      onSentence?.(text);
      return { status: 'completed', text };
    }
    const d = await res.json(), sound = d.audio || d.audio_url || d.audioUrl, text = d.text || d.report || d.response || d.answer || d.message;
    if (typeof sound === 'string' && sound) {
      if (/^(https?:|\/|\.)/.test(sound) && !/^\/\/[A-Za-z0-9+/]{40}/.test(sound)) return { audio: await (await fetchChecked(new URL(sound, A.url.startsWith('http') ? A.url : location.href), {}, streamStop.signal, A.timeout)).arrayBuffer() };
      return { audio: Uint8Array.from(atob(sound.replace(/^data:[^,]*,/, '')), c => c.charCodeAt(0)).buffer };
    }
    const clean = typeof text === 'string' ? text.trim() : '';
    if (d.jobId || d.status === 'processing') {
      if (clean) onSentence?.(clean);
      return { jobId: d.jobId || '', status: d.status || 'completed', text: clean, completedPages: Number(d.completedPages ?? (clean ? 1 : 0)), totalPages: Number(d.totalPages ?? 1) };
    }
    if (clean) { onSentence?.(clean); return { status: 'completed', text: clean }; }
    throw new Error('no answer in the response');
  } finally {
    clearTimeout(idleTimer);
    signal?.removeEventListener('abort', onParentAbort);
  }
};

// Plays the audio in one piece. level() tells how loud it is right now, 0 to 1, so that her lips can follow
window.ApiAudio = (() => {
  let ctx = null, ear = null, data = null;
  function wake() { // called inside the click on Start, because browsers only allow sound after one
    if (!ctx) { ctx = new AudioContext(); ear = ctx.createAnalyser(); ear.fftSize = 1024; ear.connect(ctx.destination); data = new Float32Array(ear.fftSize); }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
  }
  async function prepare(bytes) {
    wake(); const sound = await ctx.decodeAudioData(bytes); let node = null, place = 0, began = 0, calls = {};
    const hush = () => { if (!node) return; place = Math.min(place + ctx.currentTime - began, sound.duration); node.onended = null; try { node.stop(); } catch {} node = null; };
    const go = () => { wake(); node = ctx.createBufferSource(); node.buffer = sound; node.connect(ear); began = ctx.currentTime; node.onended = () => { node = null; place = 0; calls.onend?.(); }; node.start(0, place); };
    return {
      kind: 'own', length: sound.duration, pause: hush, stop() { hush(); place = 0; }, resume() { hush(); go(); },
      play(i = 0, c = {}) { hush(); calls = c; place = 0; go(); c.online?.(0); },
      level() { ear.getFloatTimeDomainData(data); let q = 0; for (const x of data) q += x * x; return Math.min(1, Math.sqrt(q / data.length) * 5); }
    };
  }
  async function fromTts(text, language, signal) {
    const A = window.API;
    if (!A?.ttsUrl) throw new Error('no tts url');
    wake();
    const res = await fetchChecked(
      A.ttsUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, language }),
      },
      signal,
      A.timeout || 180,
    );
    const bytes = await res.arrayBuffer();
    if (!bytes.byteLength) throw new Error('empty tts audio');
    return prepare(bytes);
  }
  return { wake, prepare, fromTts };
})();
