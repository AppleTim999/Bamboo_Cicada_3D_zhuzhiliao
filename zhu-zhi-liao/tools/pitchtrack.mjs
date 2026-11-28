/* ============================================================================
 *  细看参考录音：主频是否随「哇」一起滑动？包络是不是"快起音 + 长拖尾"？
 *  用法：node tools/pitchtrack.mjs <wav> [起始秒] [结束秒]
 * ==========================================================================*/

import fs from 'node:fs';

function readWav(path) {
  const b = fs.readFileSync(path);
  let p = 12, fmt = null, data = null;
  while (p + 8 <= b.length) {
    const id = b.toString('ascii', p, p + 4), size = b.readUInt32LE(p + 4), body = p + 8;
    if (id === 'fmt ') fmt = { ch: b.readUInt16LE(body + 2), sr: b.readUInt32LE(body + 4) };
    else if (id === 'data') data = b.subarray(body, body + size);
    p = body + size + (size & 1);
  }
  const n = Math.floor(data.length / 2 / fmt.ch);
  const x = new Float32Array(n);
  for (let i = 0; i < n; i++) x[i] = data.readInt16LE(i * 2 * fmt.ch) / 32768;
  return { x, sr: fmt.sr };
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
const dB = (v) => 20 * Math.log10(Math.max(1e-30, v));

const file = process.argv[2];
const t0 = parseFloat(process.argv[3] || '0.2');
const t1 = parseFloat(process.argv[4] || '3.6');
const { x, sr } = readWav(file);
const seg = x.subarray(Math.round(t0 * sr), Math.round(t1 * sr));

const N = 2048, HOP = 384;                 // ~43ms 窗、8ms 步长
const hann = new Float64Array(N);
for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));

const frames = [];
for (let off = 0; off + N <= seg.length; off += HOP) {
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let i = 0; i < N; i++) re[i] = seg[off + i] * hann[i];
  fft(re, im);
  const mag = new Float64Array(N / 2);
  for (let i = 0; i < N / 2; i++) mag[i] = Math.hypot(re[i], im[i]);
  let e = 0; for (let i = 1; i < N / 2; i++) e += mag[i] * mag[i];
  // 主频：800~4000Hz 内取峰并抛物线插值
  let bi = 0, bv = 0;
  const lo = Math.floor((800 * N) / sr), hi = Math.ceil((4000 * N) / sr);
  for (let i = lo; i <= hi && i < N / 2 - 1; i++) if (mag[i] > bv) { bv = mag[i]; bi = i; }
  let f = (bi * sr) / N;
  if (bi > lo && bi < N / 2 - 2) {
    const a = mag[bi - 1], b2 = mag[bi], c = mag[bi + 1];
    f = ((bi + (a - c) / (2 * (a - 2 * b2 + c) || 1e-9)) * sr) / N;
  }
  frames.push({ t: t0 + off / sr, f, e: Math.sqrt(e / (N / 2)) });
}

const emax = Math.max(...frames.map((r) => r.e));
const fmed = frames.map((r) => r.f).sort((a, b) => a - b)[Math.floor(frames.length / 2)];
console.log('\n区间 ' + t0 + '~' + t1 + 's，主频中位数 ' + fmed.toFixed(0) + ' Hz');
console.log('窗长 ' + ((N / sr) * 1000).toFixed(0) + 'ms，步长 ' + ((HOP / sr) * 1000).toFixed(0) + 'ms\n');

console.log('  时间     主频(Hz)   相对中位   包络');
for (let i = 0; i < frames.length; i += 2) {
  const r = frames[i];
  const dev = r.f - fmed;
  const n = Math.round((r.e / emax) * 30);
  console.log('  ' + r.t.toFixed(2).padStart(5) + 's  ' + r.f.toFixed(0).padStart(7) +
    '   ' + (dev >= 0 ? '+' : '') + dev.toFixed(0).padStart(5) +
    '   ' + '█'.repeat(n));
}

/* 主频的起伏幅度与包络的相关性 */
const fs2 = frames.map((r) => r.f), es = frames.map((r) => r.e);
const mean = (a) => a.reduce((p, q) => p + q, 0) / a.length;
const mf = mean(fs2), me = mean(es);
let num = 0, df = 0, de = 0;
for (let i = 0; i < fs2.length; i++) {
  num += (fs2[i] - mf) * (es[i] - me); df += (fs2[i] - mf) ** 2; de += (es[i] - me) ** 2;
}
console.log('\n  主频范围 ' + Math.min(...fs2).toFixed(0) + ' ~ ' + Math.max(...fs2).toFixed(0) +
  ' Hz  → 起伏 ' + (Math.max(...fs2) - Math.min(...fs2)).toFixed(0) + ' Hz (' +
  (((Math.max(...fs2) - Math.min(...fs2)) / mf) * 100).toFixed(0) + '%)');
console.log('  主频与包络的相关系数 = ' + (num / Math.sqrt(df * de)).toFixed(3) +
  '（负值 = 音量大时音调低，正值 = 音量大时音调高）');
console.log('');
