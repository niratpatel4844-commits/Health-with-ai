// The AI background of the first screen: a flat neural network, drawn as thin curved lines, with small signals running along them.
export function createBackground(canvas) {
  const ctx = canvas.getContext('2d'), still = document.createElement('canvas'), calm = matchMedia('(prefers-reduced-motion: reduce)'), SIGNALS = 26;
  let W = 0, H = 0, D = 1, links = [], ink = null, on = false, last = 0;
  const mix = (a, b, k) => a.map((v, i) => Math.round(v + (b[i] - v) * k)), MUTED = [110, 118, 92], LIME = [199, 247, 78];
  function draw() { // the network itself is drawn once; only the signals move
    const w = canvas.clientWidth, h = canvas.clientHeight; if (!w || !h) return; W = w; H = h; D = Math.min(devicePixelRatio || 1, 2);
    canvas.width = still.width = W * D; canvas.height = still.height = H * D;
    let seed = 5; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const wide = W > 900 && W > H, c = still.getContext('2d'); c.setTransform(D, 0, 0, D, 0, 0); c.clearRect(0, 0, W, H);
    ink = (x, y) => mix(MUTED, LIME, Math.min(1, Math.max(0, wide ? (x / W - .26) / .24 : (y / H - .1) / .22))); // subtle olive-gray on the dark left, electric lime #C7F74E on the right
    const cols = Math.max(4, Math.round(W / 185)) + 1, top = wide ? 84 : 76, rows = Math.max(5, Math.round((H - top) / 118)), net = [];
    for (let i = 0; i < cols; i++) { net.push([]); const n = rows - (i % 2); for (let k = 0; k < n; k++) net[i].push({ x: (i + (rnd() - .5) * .3) * W / (cols - 1), y: top + (H - top) * (k + .5 + (rnd() - .5) * .55) / n, r: 2.5 + rnd() * 3.5, open: rnd() < .4 }); }
    links = []; net.slice(1).forEach((next, i) => net[i].forEach(a => [...next].sort((p, q) => Math.abs(p.y - a.y) - Math.abs(q.y - a.y)).slice(0, 3).forEach((b, k) => links.push([a, b, k]))));
    for (const [a, b, k] of links) { const g = c.createLinearGradient(a.x, a.y, b.x, b.y), o = [.34, .24, .15][k]; g.addColorStop(0, `rgba(${ink(a.x, a.y)},${o})`); g.addColorStop(1, `rgba(${ink(b.x, b.y)},${o})`); c.strokeStyle = g; c.lineWidth = k ? 1 : 1.4; c.beginPath(); c.moveTo(a.x, a.y); const m = (a.x + b.x) / 2; c.bezierCurveTo(m, a.y, m, b.y, b.x, b.y); c.stroke(); }
    for (const p of net.flat()) {
      const col = ink(p.x, p.y); c.fillStyle = `rgba(${col},.1)`; c.beginPath(); c.arc(p.x, p.y, p.r * 3.2, 0, 7); c.fill();
      c.beginPath(); c.arc(p.x, p.y, p.r, 0, 7); if (p.open) { c.strokeStyle = `rgba(${col},.75)`; c.lineWidth = 1.6; c.stroke(); } else { c.fillStyle = `rgba(${col},.75)`; c.fill(); }
    }
    paint(2);
  }
  function paint(s) {
    ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, canvas.width, canvas.height); ctx.drawImage(still, 0, 0); ctx.setTransform(D, 0, 0, D, 0, 0); ctx.lineCap = 'round';
    for (let i = 0; i < SIGNALS; i++) {
      const run = s * (.22 + (i % 5) * .04) + i * .37, t = run % 1, [a, b] = links[(i * 11 + Math.floor(run) * 7) % links.length], m = (a.x + b.x) / 2;
      const at = u => { const v = 1 - u; return [v * v * v * a.x + 3 * v * v * u * m + 3 * v * u * u * m + u * u * u * b.x, v * v * v * a.y + 3 * v * v * u * a.y + 3 * v * u * u * b.y + u * u * u * b.y]; };
      const fade = Math.sin(t * Math.PI), [x, y] = at(t), col = ink(x, y); ctx.strokeStyle = `rgba(${col},${.9 * fade})`; ctx.lineWidth = 2.4; ctx.beginPath(); ctx.moveTo(...at(Math.max(0, t - .1))); ctx.lineTo(...at(Math.max(0, t - .05))); ctx.lineTo(x, y); ctx.stroke();
    }
  }
  const frame = ms => { if (!on) return; if (ms - last > 32) { last = ms; paint(ms / 1000); } requestAnimationFrame(frame); };
  new ResizeObserver(draw).observe(canvas); draw();
  return { run(go) { go = go && !calm.matches; if (go && !on) { on = true; requestAnimationFrame(frame); } else on = go; } };
}
