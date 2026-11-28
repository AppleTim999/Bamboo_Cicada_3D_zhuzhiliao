/* ============================================================================
 *  「哇」的效果测量
 *    · 颤音深度 / 有声占比 / 速率        —— 音量起伏
 *    · 谱质心在一个「哇」周期内的摆幅    —— 音色扫动（"哇"像不像"哇"的关键）
 *  用法：node tools/wahtest.mjs
 * ==========================================================================*/

import fs from 'node:fs';
import vm from 'node:vm';

const SR = 48000;
const src = fs.readFileSync('src/audio-worklet.js', 'utf8');
const dB = (v) => 20 * Math.log10(Math.max(1e-30, v));

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = -2 * Math.PI / len, wr = Math.cos(a), wi = Math.sin(a);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const nr = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = nr;
      }
    }
  }
}

function run(omega) {
  const sb = {
    sampleRate: SR, Math, isFinite, console,
    AudioWorkletProcessor: class { constructor() { this.port = { onmessage: null, postMessage() {} }; } },
    registered: null
  };
  sb.registerProcessor = (n, c) => { sb.registered = c; };
  vm.createContext(sb);
  vm.runInContext(src, sb);
  const p = new sb.registered();
  const L = new Float32Array(128), R = new Float32Array(128);
  for (let i = 0; i < 700; i++) { p.port.onmessage({ data: { omega } }); p.process([], [[L, R]]); }
  const out = new Float32Array(1400 * 128);
  for (let i = 0; i < 1400; i++) {
    p.port.onmessage({ data: { omega } });
    p.process([], [[L, R]]);
    out.set(L, i * 128);
  }
  return { x: out, p };
}

/* 谱质心：对"哪个共振峰占主导"不敏感，适合看音色扫动 */
function centroidTrack(x, N = 2048, H = 256) {
  const hann = new Float64Array(N);
  for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const rows = [];
  for (let off = 0; off + N <= x.length; off += H) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = x[off + i] * hann[i];
    fft(re, im);
    let num = 0, den = 0;
    for (let i = 1; i < N / 2; i++) {
      const f = (i * SR) / N;
      if (f < 300 || f > 7000) continue;
      const m = re[i] * re[i] + im[i] * im[i];
      num += f * m; den += m;
    }
    rows.push({ t: off / SR, c: den > 0 ? num / den : 0 });
  }
  return rows;
}

console.log('\n=== 「哇」的效果 ===\n');
console.log('  转速     竹筒    竹片    哇速率   颤音深   有声占   质心摆幅  质心范围');
for (const w of [60, 120, 190, 280]) {
  const { x, p } = run(w);
  /* 包络统计 */
  const W = Math.round(SR * 0.003);
  const vals = [];
  for (let i = 0; i + W <= x.length; i += W) {
    let s = 0;
    for (let k = 0; k < W; k++) s += x[i + k] * x[i + k];
    vals.push(Math.sqrt(s / W));
  }
  const srt = vals.slice().sort((a, b) => a - b);
  const hi = srt[Math.floor(srt.length * 0.95)];
  const lo = Math.max(1e-12, srt[Math.floor(srt.length * 0.05)]);
  const duty = vals.filter((v) => v > hi * 0.1).length / vals.length;

  /* 质心摆幅：只统计有声帧，避免停顿把统计拉偏 */
  const ct = centroidTrack(x);
  if (w === 60) { console.log('DEBUG frames=' + ct.length + ' 首帧质心=' +
    (ct[0] ? ct[0].c : 'none') + ' 能量样本=' + x.length); }
  const loud = ct.filter((r) => r.c > 0);
  const cs = loud.map((r) => r.c).sort((a, b) => a - b);
  const cLo = cs[Math.floor(cs.length * 0.05)];
  const cHi = cs[Math.floor(cs.length * 0.95)];

  console.log('  ' + String(Math.round(w * 60 / (2 * Math.PI))).padStart(4) + 'rpm  ' +
    p.tubeS.toFixed(0).padStart(5) + 'Hz' + p.bladeS.toFixed(0).padStart(7) + 'Hz' +
    p.waHz.toFixed(1).padStart(8) + '次/秒' +
    (dB(hi) - dB(lo)).toFixed(0).padStart(8) + 'dB' +
    (duty * 100).toFixed(0).padStart(7) + '%' +
    ((cHi - cLo) / ((cHi + cLo) / 2) * 100).toFixed(0).padStart(9) + '%' +
    ('   ' + cLo.toFixed(0) + '~' + cHi.toFixed(0) + 'Hz').padStart(16));
}

console.log('\n  质心摆幅 = 音色在一个「哇」周期内上下扫动的幅度。');
console.log('  waHi/waLo 目前 = ' + run(190).p.waHi.toFixed(0) + ' / ' +
  run(190).p.waLo.toFixed(0) + ' Hz');
console.log('  想更明显 → waHi 调高、waLo 调低；想更含蓄 → 两者靠近。\n');
