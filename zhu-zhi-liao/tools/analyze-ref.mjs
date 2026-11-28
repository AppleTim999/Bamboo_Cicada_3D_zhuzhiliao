/* ============================================================================
 *  参考音频分析：把真实竹知了的录音拆成可复现的参数
 *    · 时间-幅度包络（找出"哇"的周期与调制度）
 *    · 短时频谱（找出主音高、谐波结构、噪声底）
 *    · 主频随时间的走向（转速是在加速还是衰减）
 *  用法：node tools/analyze-ref.mjs <wav 路径>
 * ==========================================================================*/

import fs from 'node:fs';

const file = process.argv[2];
if (!file) { console.error('用法: node tools/analyze-ref.mjs <wav>'); process.exit(1); }

/* ---------- 读 16bit PCM WAV ---------- */
function readWav(path) {
  const b = fs.readFileSync(path);
  if (b.toString('ascii', 0, 4) !== 'RIFF') throw new Error('不是 RIFF/WAV');
  let p = 12, fmt = null, data = null;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4);
    const size = b.readUInt32LE(p + 4);
    const body = p + 8;
    if (id === 'fmt ') {
      fmt = {
        format: b.readUInt16LE(body),
        channels: b.readUInt16LE(body + 2),
        sampleRate: b.readUInt32LE(body + 4),
        bits: b.readUInt16LE(body + 14)
      };
    } else if (id === 'data') {
      data = b.subarray(body, body + size);
    }
    p = body + size + (size & 1);
  }
  if (!fmt || !data) throw new Error('缺 fmt 或 data 块');
  const n = Math.floor(data.length / (fmt.bits / 8) / fmt.channels);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const off = i * fmt.channels * (fmt.bits / 8);
    x[i] = data.readInt16LE(off) / 32768;
  }
  return { x, sr: fmt.sampleRate, ...fmt };
}

/* ---------- radix-2 FFT ---------- */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k], ui = im[i + k];
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k] = ur + vr; im[i + k] = ui + vi;
        re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

const { x, sr } = readWav(file);
const dur = x.length / sr;
console.log('\n文件: ' + file);
console.log('采样率 ' + sr + ' Hz，时长 ' + dur.toFixed(2) + ' 秒，' + x.length + ' 个样本');

/* ---------- 整体电平 ---------- */
let peak = 0, sum = 0;
for (const v of x) { const a = Math.abs(v); if (a > peak) peak = a; sum += v * v; }
const rms = Math.sqrt(sum / x.length);
const dB = (v) => (20 * Math.log10(Math.max(1e-9, v)));
console.log('峰值 ' + peak.toFixed(3) + ' (' + dB(peak).toFixed(1) + ' dBFS)，' +
            '整体 RMS ' + rms.toFixed(4) + ' (' + dB(rms).toFixed(1) + ' dBFS)');

/* ---------- 包络（10ms 窗）---------- */
const hop = Math.round(sr * 0.010);
const win = hop * 2;
const env = [];
for (let i = 0; i + win <= x.length; i += hop) {
  let s = 0;
  for (let k = 0; k < win; k++) s += x[i + k] * x[i + k];
  env.push(Math.sqrt(s / win));
}
const envMax = Math.max(...env);
console.log('\n=== 时间-幅度包络（每格 100ms，柱高 = 相对电平）===');
const perBar = Math.round(0.1 / 0.010);
for (let i = 0; i < env.length; i += perBar) {
  const seg = env.slice(i, i + perBar);
  const v = seg.reduce((a, b) => a + b, 0) / seg.length;
  const n = Math.round((v / envMax) * 44);
  const t = (i * 0.010).toFixed(1).padStart(4);
  console.log('  ' + t + 's ' + '█'.repeat(n) + (n === 0 ? '·' : ''));
}

/* ---------- 短时频谱：主频 + 谐波 ---------- */
const N = 4096;
const freqs = new Float32Array(N / 2);
for (let i = 0; i < N / 2; i++) freqs[i] = (i * sr) / N;
const hann = new Float32Array(N);
for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));

const frames = [];
for (let off = 0; off + N <= x.length; off += N / 2) {
  const re = new Float32Array(N), im = new Float32Array(N);
  for (let i = 0; i < N; i++) re[i] = x[off + i] * hann[i];
  fft(re, im);
  const mag = new Float32Array(N / 2);
  for (let i = 0; i < N / 2; i++) mag[i] = Math.hypot(re[i], im[i]);
  // 帧能量
  let e = 0; for (let i = 1; i < N / 2; i++) e += mag[i] * mag[i];
  // 主频：在 60~3000Hz 内找最大峰，并用抛物线插值细化
  let bi = 0, bv = 0;
  const lo = Math.max(2, Math.floor((60 * N) / sr)), hi = Math.min(N / 2 - 2, Math.ceil((3000 * N) / sr));
  for (let i = lo; i <= hi; i++) if (mag[i] > bv) { bv = mag[i]; bi = i; }
  let f0 = (bi * sr) / N;
  if (bi > lo && bi < hi) {
    const a = mag[bi - 1], b = mag[bi], c = mag[bi + 1];
    const d = (a - c) / (2 * (a - 2 * b + c) || 1e-9);
    f0 = ((bi + d) * sr) / N;
  }
  frames.push({ t: off / sr, f0, peakF: bv, energy: Math.sqrt(e / (N / 2)) });
}

console.log('\n=== 主频走向（每 0.25 秒一个值）===');
const step = Math.max(1, Math.round(0.25 / (N / 2 / sr)));
const trk = [];
for (let i = 0; i < frames.length; i += step) {
  const f = frames[i];
  if (f.energy < 1e-4) { console.log('  ' + f.t.toFixed(2) + 's   ——（近乎静音）'); continue; }
  trk.push(f.f0);
  console.log('  ' + f.t.toFixed(2) + 's   主频 ' + f.f0.toFixed(1).padStart(7) + ' Hz' +
    '   能量 ' + dB(f.energy).toFixed(1).padStart(6) + ' dB');
}

/* ---------- 谐波结构（取能量最大的一帧）---------- */
let best = frames[0];
for (const f of frames) if (f.energy > best.energy) best = f;
{
  const off = Math.round(best.t * sr);
  const re = new Float32Array(N), im = new Float32Array(N);
  for (let i = 0; i < N; i++) re[i] = (x[off + i] || 0) * hann[i];
  fft(re, im);
  const mag = new Float32Array(N / 2);
  for (let i = 0; i < N / 2; i++) mag[i] = Math.hypot(re[i], im[i]);
  const nb = 256;
  console.log('\n=== 频谱（' + best.t.toFixed(2) + 's，能量最高帧，每格约 ' +
    Math.round(sr / N * nb) + ' Hz）===');
  let mx = 0;
  for (let b = 0; b < 60; b++) { let s = 0;
    for (let i = b * nb; i < (b + 1) * nb && i < N / 2; i++) s += mag[i];
    if (s > mx) mx = s; }
  for (let b = 0; b < 60; b++) {
    let s = 0;
    for (let i = b * nb; i < (b + 1) * nb && i < N / 2; i++) s += mag[i];
    const f = Math.round((b * nb * sr) / N);
    if (f > 6000) break;
    const n = Math.round((s / mx) * 46);
    console.log('  ' + String(f).padStart(5) + 'Hz ' + '█'.repeat(n) + (n === 0 ? '·' : ''));
  }
  /* 相对主频的谐波序列 */
  const f0 = best.f0;
  console.log('\n=== 以主频 ' + f0.toFixed(1) + ' Hz 为基准的谐波 ===');
  for (let h = 1; h <= 12; h++) {
    const fh = f0 * h;
    if (fh > sr / 2 - 100) break;
    const idx = Math.round((fh * N) / sr);
    let v = 0;
    for (let i = Math.max(0, idx - 3); i <= Math.min(N / 2 - 1, idx + 3); i++) v = Math.max(v, mag[i]);
    console.log('  ' + h + '×  ' + fh.toFixed(0).padStart(6) + ' Hz   ' +
      dB(v / (N / 4)).toFixed(1).padStart(7) + ' dB');
  }
}

/* ---------- 「哇」周期：对包络做自相关 ---------- */
{
  const e = env.map((v) => v - env.reduce((a, b) => a + b, 0) / env.length);
  const maxLag = Math.round(0.4 / 0.010);
  let bi = 0, bv = -1e9;
  const ac = [];
  for (let lag = 2; lag <= maxLag; lag++) {
    let s = 0, n = 0;
    for (let i = 0; i + lag < e.length; i++) { s += e[i] * e[i + lag]; n++; }
    const v = s / n;
    ac.push({ lag, v, hz: 1 / (lag * 0.010) });
    if (v > bv) { bv = v; bi = lag; }
  }
  const z = ac[0].v;
  console.log('\n=== 包络自相关（找「哇」的周期）===');
  console.log('  最强周期滞后 ' + bi + ' 格 = ' + (bi * 0.010).toFixed(3) + ' 秒 → ' +
    (1 / (bi * 0.010)).toFixed(1) + ' Hz');
  console.log('  （相关系数 ' + (bv / z).toFixed(3) + '，越接近 1 越规整）');
  const top = ac.slice().sort((a, b) => b.v - a.v).slice(0, 6);
  console.log('  前 6 个峰：' + top.map((a) => a.hz.toFixed(1) + 'Hz').join(', '));
}
console.log('');
