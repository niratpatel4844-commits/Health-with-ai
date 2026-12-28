// A voice for the browser that needs no internet service, no key and no payment.
//   BrowserVoice.wake()                                   call this inside a click, because browsers only allow sound after one
//   const speech = await BrowserVoice.prepare(sentences, lang, { onprogress, use })
//                                                         gets the whole speech ready before it plays. lang: 'en', 'hi' or 'zh'. onprogress(0..1). use: 'auto', 'device' or 'own'
//   speech.play(i, { online, onend, onerror })            plays from sentence i to the end without a break; online(i) as each sentence starts
//   speech.pause(), speech.resume(), speech.stop()
//   speech.starts, speech.length                          when each sentence starts and how long it all is, in seconds (exact for the own voice, about right for a device voice)
// It uses a voice installed on the visitor's device when there is one, because those sound more natural. Otherwise it uses its own
// voice, eSpeak NG, stored in the voice/ folder and run inside the browser. Online browser voices are never used: they send the text out.
window.BrowserVoice = (() => {
  const TAG = { en: 'en-IN', hi: 'hi-IN', zh: 'zh-CN' }, OWN = { en: 'en+f2', hi: 'hi+f2', zh: 'cmn+f2' }, HERE = new URL('voice/', document.currentScript.src).href;
  const WOMAN = /female|woman|heera|kalpana|swara|neerja|lekha|veena|zira|ava|emma|jenny|aria|samantha|karen|moira|tessa|huihui|yaoyao|xiaoxiao|ting-?ting/i;
  const MS_NATURAL = /microsoft.*(ava|emma|jenny|aria|neerja|swara|xiaoxiao).*(natural|online)/i;
  const sy = window.speechSynthesis; let list = null, engine = null, ctx = null, soft = null, silent = false; // silent: this device lists a voice that never speaks
  sy?.getVoices();

  async function voices() { // some browsers need a moment to list their voices
    if (list?.length) return list;
    for (let i = 0; sy && list === null && i < 15 && !sy.getVoices().length; i++) await new Promise(r => setTimeout(r, 100));
    return list = sy?.getVoices() || [];
  }
  async function device(lang) {
    if (silent) return null;
    const tag = v => v.lang.replace('_', '-'), all = await voices();
    const near = all.filter(v => tag(v).slice(0, 2) === lang && !/HK/.test(v.lang));
    const ms = near.filter(v => MS_NATURAL.test(v.name));
    if (ms.length) return ms[0];
    const local = near.filter(v => v.localService), pool = local.length ? local : near;
    const exact = pool.filter(v => tag(v) === TAG[lang]), from = exact.length ? exact : pool;
    return from.find(v => WOMAN.test(v.name)) || from[0] || null;
  }
  const own = () => engine ||= (async () => {
    const [code, data] = await Promise.all([import(HERE + 'espeak-ng.js'), fetch(HERE + 'espeak-ng-data.json').then(r => { if (!r.ok) throw new Error('voice data ' + r.status); return r.json(); })]);
    const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0)), m = await code.default({ getPreloadedPackage: () => bytes.buffer, print() {}, printErr() {} });
    return new m.eSpeakNGWorker();
  })().catch(e => { engine = null; throw e; });
  const load = async lang => { if (!await device(lang)) await own(); }; // fetch what will be needed, ahead of time

  function wake() {
    if (!ctx && window.AudioContext) { ctx = new AudioContext(); soft = ctx.createBiquadFilter(); soft.type = 'highshelf'; soft.frequency.value = 4200; soft.gain.value = -5; soft.connect(ctx.destination); } // soft: takes the sharp edge off the own voice
    if (ctx?.state === 'suspended') ctx.resume().catch(() => {});
  }

  // The device's voice: every sentence is handed over at once, so the device reads on without stopping in between
  function deviceSpeech(v, lines, lang) {
    const pace = { zh: 4.5, hi: 12 }[lang] || 15, starts = []; let length = 0, turn = 0, at = 0, calls = {}, held = [];
    for (const t of lines) { starts.push(length); length += t.trim() ? t.length / pace + .3 : 0; }
    const hush = () => { turn++; held = []; sy.cancel(); };
    const speech = {
      kind: 'device', starts, length,
      play(i = 0, c = {}) {
        hush(); calls = c; at = i; const mine = turn, todo = lines.map((t, k) => [t, k]).filter(([t, k]) => k >= i && t.trim()); if (!todo.length) { c.onend?.(); return; }
        let begun = false;
        held = todo.map(([t, k], n) => { // held, or some browsers drop them before they end
          const u = new SpeechSynthesisUtterance(t); u.voice = v; u.lang = v.lang; u.rate = .95;
          u.onstart = () => { if (mine === turn) { begun = true; at = k; c.online?.(k); } };
          const done = () => { if (mine === turn && n === todo.length - 1) { turn++; if (begun) c.onend?.(); else fail(); } }; u.onend = u.onerror = done; return u;
        });
        const fail = () => { silent = true; hush(); c.onerror?.(new Error('device voice is silent')); };
        setTimeout(() => { if (mine !== turn) return; held.forEach(u => sy.speak(u)); setTimeout(() => { if (mine === turn && !begun) fail(); }, 6000); }, 60); // a short wait, because some browsers lose speech given right after a cancel
      },
      pause: hush, resume() { speech.play(at, calls); }, stop: hush
    };
    return speech;
  }

  // The own voice drops the end of Hindi words such as खाएँ and reads "10.2" unclearly, so it gets spellings that it says in full
  const clear = (t, lang) => lang !== 'hi' ? t : t.replace(/([ािीुूोआई])एँ/g, '$1यें').replace(/(\d)\.(\d)/g, '$1 दशमलव $2');

  // The own voice: the whole speech becomes one sound, which then plays in one piece
  async function ownSpeech(lines, lang, onprogress) {
    const e = await own(), rate = e.samplerate, pieces = [], starts = []; let size = 0, peak = 1, rest = performance.now();
    for (let i = 0; i < lines.length; i++) {
      starts.push(size / rate); if (!lines[i].trim()) { size += Math.round(rate * .25); continue; }
      e.set_voice(OWN[lang]); e.set_rate(lang === 'zh' ? 160 : 145); e.set_pitch(50); e.set_range(55);
      const got = []; let n = 0; e.synthesize(clear(lines[i], lang), a => { if (a?.length) { got.push(a); n += a.length; } });
      const all = new Int16Array(n); let p = 0; for (const a of got) { all.set(a, p); p += a.length; }
      let from = 0, to = n; while (from < to && Math.abs(all[from]) < 60) from++; while (to > from && Math.abs(all[to - 1]) < 60) to--; // no uneven silence at the ends
      const s = all.subarray(Math.max(0, from - 200), Math.min(n, to + 400)); for (const x of s) if (Math.abs(x) > peak) peak = Math.abs(x);
      pieces.push([size, s]); size += s.length + Math.round(rate * .3);
      if (performance.now() - rest > 80) { onprogress?.((i + 1) / lines.length); await new Promise(r => setTimeout(r)); rest = performance.now(); } // let the page draw
    }
    wake(); if (!ctx || !size) throw new Error('no sound');
    const sound = ctx.createBuffer(1, size, rate), out = sound.getChannelData(0), gain = .9 / peak, edge = 120;
    for (const [at, s] of pieces) for (let i = 0; i < s.length; i++) out[at + i] = s[i] * gain * Math.min(1, i / edge, (s.length - i) / edge); // soft edges, so no clicks
    onprogress?.(1);
    let node = null, tick = 0, place = 0, began = 0, at = -1, calls = {};
    const now = () => node ? Math.min(place + ctx.currentTime - began, sound.duration) : place;
    const hush = () => { place = now(); clearInterval(tick); if (node) { node.onended = null; try { node.stop(); } catch {} node = null; } };
    const go = () => {
      node = ctx.createBufferSource(); node.buffer = sound; node.connect(soft); began = ctx.currentTime; node.start(0, place);
      node.onended = () => { place = sound.duration; clearInterval(tick); node = null; calls.onend?.(); };
      const look = () => { const t = now() + .02; let i = at; while (i + 1 < starts.length && starts[i + 1] <= t) i++; if (i !== at && lines[i]?.trim()) { at = i; calls.online?.(i); } }; look(); tick = setInterval(look, 60);
    };
    return { kind: 'own', starts, length: sound.duration, now, play(i = 0, c = {}) { hush(); wake(); calls = c; at = i - 1; place = starts[i] || 0; go(); }, pause: hush, resume() { hush(); wake(); at--; go(); }, stop: hush };
  }

  let synthQueue = Promise.resolve();
  const serializeOwn = fn => { const run = synthQueue.then(fn, fn); synthQueue = run.catch(() => {}); return run; };

  async function prepare(lines, lang, { onprogress, use = 'auto' } = {}) {
    const v = use === 'own' ? null : await device(lang); if (v) { onprogress?.(1); return deviceSpeech(v, lines, lang); }
    if (use === 'device' || !OWN[lang]) throw new Error('no voice');
    return serializeOwn(() => ownSpeech(lines, lang, onprogress));
  }
  return { wake, load, prepare };
})();
