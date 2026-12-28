// The 3D health guide: loads doctor3d.json, stands her full length on the page, moves her lips to the sentence being spoken, blinks and breathes.
import * as THREE from 'three';
import { GLTFLoader } from './lib/GLTFLoader.js';

// ---- Mouth shapes. The model has only "open" and "smile", so each sound is [open, smile].
const LATIN = { a: [.95, 0], e: [.6, .35], i: [.4, .5], o: [.75, 0], u: [.4, 0], y: [.35, .4], b: [0, .1], p: [0, .1], m: [0, .1], f: [.12, .1], v: [.12, .1], w: [.25, 0] };
const REST = [.27, .12], SHUT = [0, .1], OPEN = LATIN.a;
function indic(o) { // Devanagari
  if ([5, 6, 0x3e].includes(o)) return LATIN.a;
  if ([7, 8, 0x3f, 0x40].includes(o)) return LATIN.i;
  if ([9, 0xa, 0x41, 0x42].includes(o)) return LATIN.u;
  if ((o >= 0xe && o <= 0x10) || (o >= 0x46 && o <= 0x48)) return LATIN.e;
  if ((o >= 0x12 && o <= 0x14) || (o >= 0x4a && o <= 0x4c)) return LATIN.o;
  if (o >= 0x2a && o <= 0x2e) return SHUT;
  if (o >= 0x15 && o <= 0x39) return REST;
}
export function mouths(text) {
  const out = [];
  for (const ch of text.toLowerCase().normalize('NFC')) {
    const c = ch.codePointAt(0);
    if (/[.,;:!?।，。！？、；：\n]/.test(ch)) { out.push(SHUT, SHUT); continue; }
    if (c >= 0x900 && c < 0x980) {
      const o = c - 0x900, v = indic(o);
      if (o >= 0x3e && o <= 0x4d && out.length > 1) out.pop(); // a vowel sign replaces the built-in "a"
      if (v) { out.push(v); if (o >= 0x15 && o <= 0x39) out.push([.6, .05]); }
    } else if (c >= 0x4e00 && c < 0xa000) out.push(c % 5 ? REST : SHUT, [LATIN.a, LATIN.o, LATIN.i, LATIN.e, LATIN.u][(c >> 3) % 5]);
    else if (/[\p{L}\d]/u.test(ch)) { const v = LATIN[ch.normalize('NFD')[0]] || REST; if (out.at(-1) !== v) out.push(v); }
  }
  return out.length ? out : [SHUT];
}

// ---- The model file has no blink, so make one: slide the upper lid down over the eyeball to the lower lid (millimetres from the eye centre)
const UP = [[-12.7, -4.7], [-12.2, -4.1], [-10.3, -1.3], [-8.2, 1.7], [-5, 4], [-.8, 5.8], [6, 5.8], [12, 4], [15, 2.6], [17.6, .6], [19.9, -.8], [21.6, -1.9]];
const LOW = [[-12.7, -6], [-10.7, -7.3], [-5.9, -7.6], [2.6, -8.2], [8, -7.7], [12.8, -6.2], [15.9, -4.7], [18.2, -2.9], [21.6, -2.2]];
const curve = (c, x) => { if (x <= c[0][0]) return c[0][1]; for (let i = 1; i < c.length; i++) if (x <= c[i][0]) { const [a, b] = [c[i - 1], c[i]]; return a[1] + (b[1] - a[1]) * (x - a[0]) / (b[0] - a[0]); } return c.at(-1)[1]; };
function addBlink(head) {
  const g = head.geometry, p = g.attributes.position, d = new Float32Array(p.count * 3), R = 24.2, ball = (x, y) => Math.sqrt(Math.max(R * R - x * x - y * y, 0));
  for (let i = 0; i < p.count; i++) {
    const side = p.getX(i) > 0 ? 1 : -1, x = (p.getX(i) * side - .03306) * 1000, y = (p.getY(i) - 1.632) * 1000, z = (p.getZ(i) - .1016) * 1000;
    if (x < -12.7 || x > 21.6 || z < 4) continue;
    const u = curve(UP, x), l = curve(LOW, x), t = (y - u) / 13; if (y < (u + l) / 2 || t >= 1) continue;
    const k = 1 - Math.max(t, 0), dy = -(u - l + .5) * k * k * (3 - 2 * k); // the skin above stretches, less and less towards the brow
    d[i * 3 + 1] = dy / 1000; d[i * 3 + 2] = Math.max(ball(x, y + dy) - ball(x, y), (ball(x, y + dy) - z) * k * k) / 1000 * (t < 0 ? .9 : 1);
  }
  g.morphAttributes.position.push(new THREE.BufferAttribute(d, 3));
  g.morphAttributes.normal?.push(new THREE.BufferAttribute(new Float32Array(p.count * 3), 3));
  const names = head.morphTargetDictionary; head.updateMorphTargets(); head.morphTargetDictionary = names;
  return g.morphAttributes.position.length - 1;
}

// ---- Hair. In the file it is one plain dark shape; this rounds its outline and gives it fine strands that follow the locks, with a soft shine along them
function round(g) { // split every triangle in four and push the new points out to the curve that the normals describe
  const src = g, idx = src.index.array, names = ['position', 'normal', 'uv', 'skinIndex', 'skinWeight'], A = {}, seen = new Map(), out = [];
  for (const n of names) { const a = src.attributes[n], v = A[n] = []; for (let i = 0; i < a.count * a.itemSize; i++) v.push(0); for (let i = 0; i < a.count; i++) for (let k = 0; k < a.itemSize; k++) v[i * a.itemSize + k] = a.getComponent(i, k); }
  let count = src.attributes.position.count; const at = (n, i, k, w) => A[n][i * w + k];
  const mid = (a, b) => {
    const key = a < b ? a * 1e6 + b : b * 1e6 + a; if (seen.has(key)) return seen.get(key);
    const m = [0, 1, 2].map(k => (at('position', a, k, 3) + at('position', b, k, 3)) / 2), off = [0, 0, 0];
    for (const v of [a, b]) { let d = 0; for (let k = 0; k < 3; k++) d += (m[k] - at('position', v, k, 3)) * at('normal', v, k, 3); for (let k = 0; k < 3; k++) off[k] -= d * at('normal', v, k, 3) / 2; }
    A.position.push(...m.map((x, k) => x + off[k] * .75));
    const n = [0, 1, 2].map(k => at('normal', a, k, 3) + at('normal', b, k, 3)), l = Math.hypot(...n) || 1; A.normal.push(...n.map(x => x / l));
    A.uv.push(...[0, 1].map(k => (at('uv', a, k, 2) + at('uv', b, k, 2)) / 2));
    const w = {}; for (const v of [a, b]) for (let k = 0; k < 4; k++) { const j = at('skinIndex', v, k, 4); w[j] = (w[j] || 0) + at('skinWeight', v, k, 4) / 2; }
    const top = Object.entries(w).sort((x, y) => y[1] - x[1]).slice(0, 4), sum = top.reduce((q, x) => q + x[1], 0) || 1; while (top.length < 4) top.push([0, 0]);
    A.skinIndex.push(...top.map(x => +x[0])); A.skinWeight.push(...top.map(x => x[1] / sum));
    seen.set(key, count); return count++;
  };
  for (let i = 0; i < idx.length; i += 3) { const [a, b, c] = [idx[i], idx[i + 1], idx[i + 2]], x = mid(a, b), y = mid(b, c), z = mid(c, a); out.push(a, x, z, x, b, y, z, y, c, x, y, z); }
  const n = new THREE.BufferGeometry(); for (const k of names) n.setAttribute(k, k === 'skinIndex' ? new THREE.Uint16BufferAttribute(A[k], 4) : new THREE.Float32BufferAttribute(A[k], { uv: 2, skinWeight: 4 }[k] || 3));
  n.setIndex(out); return n;
}
async function styleHair(hair) {
  const get = async n => { const t = await new THREE.TextureLoader().loadAsync('images/hair/' + n + '.webp'); t.flipY = false; t.wrapS = t.wrapT = THREE.RepeatWrapping; t.anisotropy = 4; return t; };
  const [strands, normal] = await Promise.all(['strands', 'normal'].map(get));
  hair.geometry = round(hair.geometry);
  const make = lift => { // lift: how far a layer of loose strands stands off the hair, in metres
    const m = new (lift ? THREE.MeshLambertMaterial : THREE.MeshStandardMaterial)({ map: strands, normalMap: normal, normalScale: new THREE.Vector2(.7, .7), transparent: lift > 0, depthWrite: !lift, ...(!lift && { roughness: .62, metalness: 0 }) });
    m.onBeforeCompile = s => {
      s.uniforms.lift = { value: lift };
      s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nuniform float lift;').replace('#include <begin_vertex>', '#include <begin_vertex>\ntransformed += normal * lift;');
      s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nuniform float lift;').replace('#include <map_fragment>', `float st = texture2D(map, vMapUv).r; ${lift ? 'float edge = .5 + lift * 100.; diffuseColor.a = smoothstep(edge - .16, edge + .16, st) * .85; if (diffuseColor.a < .02) discard;' : ''}
        diffuseColor.rgb = mix(vec3(.0065, .0045, .004), vec3(.05, .032, .025), st * st * 1.1);`);
    };
    m.customProgramCacheKey = () => 'hair' + (lift > 0); return m;
  };
  hair.material = make(0);
  for (const lift of [.001, .0026]) { const l = new THREE.SkinnedMesh(hair.geometry, make(lift)); l.bind(hair.skeleton, hair.bindMatrix); l.frustumCulled = false; l.renderOrder = lift * 1000; hair.parent.add(l); }
}

async function load() { // the model is stored as text (base64 in JSON), because some viewers refuse .glb files
  const res = await fetch('doctor3d.json'); if (!res.ok) throw new Error('doctor3d.json ' + res.status);
  const raw = atob((await res.json()).glb), bytes = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const bitmap = window.createImageBitmap; window.createImageBitmap = undefined; // textures as <img>: the page may not fetch blob: links
  try { return await new GLTFLoader().parseAsync(bytes.buffer, ''); } finally { window.createImageBitmap = bitmap; }
}

export async function createDoctor(canvas) {
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); renderer.toneMapping = THREE.ACESFilmicToneMapping; renderer.toneMappingExposure = 1.05;
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(22, 1, .1, 20);
  scene.add(new THREE.HemisphereLight(0xffffff, 0xd8f58e, 2.5));
  const light = (c, i, ...p) => { const l = new THREE.DirectionalLight(c, i); l.position.set(...p); scene.add(l); };
  light(0xfff1e0, 2.3, -1.5, 2.6, 3); light(0xe4ff9e, 2.4, 2, 2.6, -2); light(0xe4ff9e, 1.8, -2, 2.4, -2);
  const root = (await load()).scene, bone = n => root.getObjectByName(n), faces = [];
  root.traverse(o => { if (o.isMesh) { o.frustumCulled = false; if (o.morphTargetDictionary) faces.push(o); } });
  const head3d = root.getObjectByName('Wolf3D_Head'), lid = addBlink(head3d); await styleHair(root.getObjectByName('Wolf3D_Hair')).catch(e => console.warn('plain hair', e)); scene.add(root); root.updateMatrixWorld(true);
  for (const [n, k] of [['Left', 1], ['Right', -1]]) { bone(n + 'Arm').rotation.set(1.03, .1 * k, -.08 * k); bone(n + 'ForeArm').rotation.set(.1, 0, .22 * k); bone(n + 'Hand').rotation.set(.16, 0, 0); } // arms down, with the hands clear of the coat
  const B = Object.fromEntries(['Head', 'Neck', 'Spine2', 'LeftEye', 'RightEye'].map(n => [n, { b: bone(n), r: bone(n).rotation.clone() }]));
  const turn = (n, x, y, z = 0) => { const { b, r } = B[n]; b.rotation.set(r.x + x, r.y + y, r.z + z); };
  const set = (n, v) => { for (const f of faces) f.morphTargetInfluences[f.morphTargetDictionary[n]] = v; };

  const c = document.createElement('canvas'), x2 = c.getContext('2d'); c.width = c.height = 128; const g = x2.createRadialGradient(64, 64, 4, 64, 64, 64); g.addColorStop(0, 'rgba(10,10,9,.75)'); g.addColorStop(1, 'rgba(10,10,9,0)'); x2.fillStyle = g; x2.fillRect(0, 0, 128, 128); // a soft shadow under her boots
  const shadow = new THREE.Mesh(new THREE.PlaneGeometry(.9, .42), new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false })); shadow.rotation.x = -Math.PI / 2; shadow.position.set(0, -.002, .03); shadow.renderOrder = -1; scene.add(shadow);
  let idle = true; const eye = { y: 1.2, z: 3, look: 1 }; // she is always seen from head to feet
  function resize() {
    const w = canvas.clientWidth, h = canvas.clientHeight; if (!w || !h) return;
    renderer.setSize(w, h, false); camera.aspect = w / h; const tan = Math.tan(camera.fov * Math.PI / 360);
    const css = getComputedStyle(canvas.parentNode), x = parseFloat(css.getPropertyValue('--x')) || .5, top = parseFloat(css.getPropertyValue('--top')) || 0; // where she stands (part of the width), and the pixels taken by the top bar
    const tall = Math.max(1.97 / (1 - top / h), .9 / camera.aspect); eye.z = tall / 2 / tan; eye.look = -.14 + tall / 2;
    camera.position.set(0, eye.y, eye.z); camera.lookAt(0, eye.look, 0); camera.setViewOffset(w, h, (.5 - x) * w, 0, w, h);
    camera.updateProjectionMatrix(); renderer.render(scene, camera);
  }
  let mx = 0, my = 0, px = 0, py = 0; addEventListener('pointermove', e => { if (e.pointerType === 'mouse') { mx = e.clientX / innerWidth - .5; my = e.clientY / innerHeight - .5; } }); // she turns a little with the mouse
  new ResizeObserver(resize).observe(canvas); resize();

  const calm = matchMedia('(prefers-reduced-motion: reduce)');
  let shapes = [SHUT], level = null, t0 = 0, talking = false, waiting = false, blink = 1.5, last = 0, open = 0, smile = .2, energy = 0, gaze = [0, 0], look = 0;
  let ratio = Math.min(devicePixelRatio, 2), slow = 0, heavy = false; // a device that cannot keep up gets a less sharp picture instead of a jerky one
  function frame(ms) {
    const gap = ms / 1000 - last; if (idle && gap < .03) return; // standing in the page, about 30 pictures a second is plenty
    slow = gap > .045 && gap < 1 ? slow + 1 : Math.max(0, slow - 1);
    if (slow > 12 && ratio > 1) { ratio = Math.max(1, ratio - .5); slow = 0; renderer.setPixelRatio(ratio); }
    if (slow > 40 || (slow > 5 && gap > .09)) { heavy = true; if (idle) renderer.setAnimationLoop(null); } // too slow even so: she stands still in the page and moves only while speaking
    const t = ms / 1000, dt = Math.min(.05, t - last); last = t;
    const v = talking && level ? level() : 0, [o, s] = talking && level ? [v < .06 ? 0 : Math.min(.95, .15 + v * 1.1), .1 + .15 * (1 - v)] : talking ? shapes[Math.floor((performance.now() - t0) / 88) % shapes.length] : [0, waiting ? .1 : .3], k = 1 - Math.exp(-dt * 17);
    open += (o * 1.25 - open) * k; smile += (s - smile) * k * .7; set('mouthOpen', open); set('mouthSmile', smile);
    if (t > blink + .2) blink = t + 1.8 + Math.random() * 3.2;
    head3d.morphTargetInfluences[lid] = t > blink ? Math.sin((t - blink) / .2 * Math.PI) ** .7 : 0;
    energy += ((talking ? 1 : .35) - energy) * (1 - Math.exp(-dt * 3));
    if (!calm.matches) {
      if (t > look) { look = t + .8 + Math.random() * 2; gaze = waiting ? [-.12, .16] : [(Math.random() - .5) * .06, (Math.random() - .5) * .12]; }
      turn('LeftEye', gaze[0], gaze[1]); turn('RightEye', gaze[0], gaze[1]);
      const e = energy; turn('Head', e * (.03 * Math.sin(t * 1.9) + .025 * Math.sin(t * 3.1)), e * .07 * Math.sin(t * .8) + (waiting ? .06 : 0), e * .03 * Math.sin(t * .6));
      turn('Neck', 0, e * .03 * Math.sin(t * .5)); turn('Spine2', .012 * Math.sin(t * 1.5), e * .025 * Math.sin(t * .43), e * .012 * Math.sin(t * .7));
    }
    if (!calm.matches) { const k2 = 1 - Math.exp(-dt * 3); px += (mx - px) * k2; py += (my - py) * k2; camera.position.set(Math.sin(px * .22) * eye.z, eye.y - py * .35, Math.cos(px * .22) * eye.z); camera.lookAt(0, eye.look, 0); }
    renderer.render(scene, camera);
  }
  frame(0);
  return {
    run(on, isIdle = false) { idle = isIdle; slow = 0; renderer.setAnimationLoop(on && !(idle && heavy) ? frame : null); },
    say(text, loudness = null) { shapes = mouths(text); level = loudness; t0 = performance.now(); }, // loudness: a function for ready audio; her lips then follow the sound instead of the text
    state(isTalking, isWaiting) { talking = isTalking; waiting = isWaiting; },
    pose(o, s, b) { talking = false; set('mouthOpen', o); set('mouthSmile', s); head3d.morphTargetInfluences[lid] = b; renderer.render(scene, camera); } // for checking and pictures
  };
}
