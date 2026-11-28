/* ============================================================================
 *  精确测量参考录音的声学特征，输出可以直接抄进合成器的参数
 *    · 平均频谱（只在"稳定鸣叫"段上做）
 *    · 包络的调制频率与调制度（手工找峰 + 输出前 30 个候选）
 *    · 主频/谐波结构
 *  用法：node tools/analyze-ref2.mjs <wav> [起始秒] [结束秒]
 * ==========================================================================*/

import fs from 'node:fs';

function readWav(path) {
  const b = fs.readFileSync(path);
  let p = 12, fmt = null, data = null;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4), body = p + 8;
    if (id === 'fmt ') fmt = { channels: b.readUInt16LE(body + 2), sampleRate: b.readUInt32LE(body + 4) };
    else if (id === 'data') data = b.subarray(body, body + size);
    p = body + size + (size & 1);
  }
  const n = Math.floor(data.length / 2 / fmt.channels);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = data.readInt16LE(i * 2 * fmt.channels) / 32768;
  return { x, sr: fmt.sampleRate };
}
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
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
const dB = (v) => 20 * Math.log10(Math.max(1e-12, v));

const file = process.argv[2];
const t0 = parseFloat(process.argv[3] || '0.2');
const t1 = parseFloat(process.argv[4] || '3.5');
const { x, sr } = readWav(file);
const i0 = Math.round(t0 * sr), i1 = Math.min(x.length, Math.round(t1 * sr));
const seg = x.subarray(i0, i1);
console.log('\n分析区间 ' + t0 + '~' + t1 + 's（' + seg.length + ' 个样本）');

/* ---------- 平均幅度谱 ---------- */
const N = 8192;
const hann = new Float32Array(N);
for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
const avg = new Float64Array(N / 2);
let frames = 0;
for (let off = 0; off + N <= seg.length; off += N / 4) {
  const re = new Float32Array(N), im = new Float32Array(N);
  for (let i = 0; i < N; i++) re[i] = seg[off + i] * hann[i];
  fft(re, im);
  for (let i = 0; i < N / 2; i++) avg[i] += Math.hypot(re[i], im[i]);
  frames++;
}
for (let i = 0; i < N / 2; i++) avg[i] /= Math.max(1, frames);

/* 找谱峰 */
const peaks = [];
for (let i = 2; i < N / 2 - 1; i++) {
  if (avg[i] > avg[i - 1] && avg[i] >= avg[i + 1]) {
    const a = avg[i - 1], b = avg[i], c = avg[i + 1];
    const d = (a - c) / (2 * (a - 2 * b + c) || 1e-9);
    peaks.push({ f: ((i + d) * sr) / N, v: b });
  }
}
peaks.sort((p, q) => q.v - p.v);
console.log('\n=== 平均频谱最强的 14 个峰 ===');
const top = peaks.slice(0, 14).sort((p, q) => p.f - q.f);
const mx = peaks[0].v;
for (const p of top) {
  console.log('  ' + p.f.toFixed(0).padStart(6) + ' Hz   ' +
    (dB(p.v) - dB(mx)).toFixed(1).padStart(7) + ' dB  ' +
    '█'.repeat(Math.max(0, Math.round(40 + (dB(p.v) - dB(mx)) / 1.5))));
}
console.log('  谱峰间隔（与最小峰的差）：');
const gaps = [];
for (let i = 1; i < top.length; i++) gaps.push((top[i].f - top[i - 1].f).toFixed(0));
console.log('    ' + gaps.join(', ') + ' Hz');

/* ---------- 频谱整体形状（1/3 倍频程）---------- */
console.log('\n=== 频谱包络（1/3 倍频程，相对峰值 dB）===');
let gmax = 0;
const bands = [];
for (let fc = 100; fc < 8000; fc *= Math.pow(2, 1 / 3)) {
  const lo = fc / Math.pow(2, 1 / 6), hi = fc * Math.pow(2, 1 / 6);
  let s = 0, n = 0;
  for (let i = 1; i < N / 2; i++) {
    const f = (i * sr) / N;
    if (f >= lo && f < hi) { s += avg[i] * avg[i]; n++; }
  }
  const v = Math.sqrt(s / Math.max(1, n));
  bands.push({ fc, v });
  if (v > gmax) gmax = v;
}
for (const b of bands) {
  const d = dB(b.v) - dB(gmax);
  console.log('  ' + String(Math.round(b.fc)).padStart(5) + ' Hz ' +
    d.toFixed(1).padStart(7) + ' dB  ' + '█'.repeat(Math.max(0, Math.round(40 + d / 1.2))));
}

/* ---------- 包络与调制 ---------- */
const hop = Math.round(sr * 0.002);
const win = hop * 3;
const env = [];
for (let i = 0; i + win <= seg.length; i += hop) {
  let s = 0;
  for (let k = 0; k < win; k++) s += seg[i + k] * seg[i + k];
  env.push(Math.sqrt(s / win));
}
const em = env.reduce((a, b) => a + b, 0) / env.length;
const e2 = env.map((v) => v - em);
console.log('\n=== 包络调制（' + (hop / sr * 1000).toFixed(1) + 'ms 步长）===');
console.log('  平均电平 ' + dB(em).toFixed(1) + ' dB，' +
            '峰 ' + dB(Math.max(...env)).toFixed(1) + '，谷 ' + dB(Math.min(...env)).toFixed(1) +
            '  → 峰谷差 ' + (dB(Math.max(...env)) - dB(Math.min(...env))).toFixed(1) + ' dB');

/* 对包络做 Goertzel 扫描，找调制频率 */
const scan = [];
for (let f = 1; f <= 200; f += 0.25) {
  let re = 0, im = 0;
  for (let i = 0; i < env.length; i++) {
    const a = (2 * Math.PI * f * i * hop) / sr;
    re += e2[i] * Math.cos(a); im += e2[i] * Math.sin(a);
  }
  scan.push({ f, v: Math.hypot(re, im) / env.length });
}
let best = scan[0];
for (const s of scan) if (s.v > best.v) best = s;
console.log('  包络调制主频 = ' + best.f.toFixed(2) + ' Hz');
const sorted = scan.slice().sort((a, b) => b.v - a.v).slice(0, 10);
console.log('  前 10 个调制分量: ' + sorted.map((s) => s.f.toFixed(1) + 'Hz').join(', '));
console.log('  调制度估计 = ' + ((Math.max(...env) - Math.min(...env)) / (2 * em) * 100).toFixed(0) + '%');

/* 低频包络轮廓，肉眼核对周期 */
console.log('\n=== 包络轮廓（每格 ' + (hop * 8 / sr * 1000).toFixed(0) + 'ms）===');
const g = 8;
for (let i = 0; i < env.length; i += g) {
  const s = env.slice(i, i + g).reduce((a, b) => a + b, 0) / Math.min(g, env.length - i);
  const t = (t0 + (i * hop) / sr).toFixed(2).padStart(5);
  console.log('  ' + t + 's ' + '█'.repeat(Math.round((s / Math.max(...env)) * 50)));
}
console.log('');
