/* ============================================================================
 *  诊断：合成器输出 vs 参考录音
 *
 *  重要说明 —— 这个工具只做「诊断」，不再是硬性验收标准。
 *
 *  参考录音（最早那段视频）是**连续的手搓声**；
 *  而现在合成器的目标是网上那个梗里的**断续「啊。。。啊。。。」**（带停顿）。
 *  两者本来就应当不同，所以频谱相似度只能回答"还是不是同一个音色家族"，
 *  不能用来卡"像不像"。
 *
 *  真正的硬标准在 tools/selftest.mjs：
 *  爆发率 / 有声占比 / 停顿深度 / 共振峰位置 / 尾音归零。
 *
 *  用法：node tools/compare.mjs
 * ==========================================================================*/

import fs from 'node:fs';
import vm from 'node:vm';

const SR = 48000;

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

/* 参考录音里"玩具本身"的频谱 —— 已扣除环境噪声底（见 README 的说明） */
const REF = {
  800: -13, 1000: -9, 1270: 0, 1600: 0, 2016: 1,
  2540: -7, 3200: -11, 4032: -13, 5080: -13
};
const REF_BANDS = Object.keys(REF).map(Number);

function spectrumSD(x) {
  const N = 8192;
  const hann = new Float64Array(N);
  for (let i = 0; i < N; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const avg = new Float64Array(N / 2);
  let fr = 0;
  for (let off = 0; off + N <= x.length; off += N / 2) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) re[i] = x[off + i] * hann[i];
    fft(re, im);
    for (let i = 0; i < N / 2; i++) avg[i] += re[i] * re[i] + im[i] * im[i];
    fr++;
  }
  const norm = 1 / (Math.max(1, fr) * SR * N * 0.375);
  for (let i = 0; i < N / 2; i++) avg[i] *= norm;
  return { psd: avg, N };
}
function thirdOctave(psd, N) {
  const out = [];
  for (let fc = 100; fc < 8000; fc *= Math.pow(2, 1 / 3)) {
    const lo = fc / Math.pow(2, 1 / 6), hi = fc * Math.pow(2, 1 / 6);
    let s = 0, n = 0;
    for (let i = 1; i < N / 2; i++) {
      const f = (i * SR) / N;
      if (f >= lo && f < hi) { s += psd[i]; n++; }
    }
    out.push({ fc, v: n ? s / n : 0 });
  }
  const mx = Math.max(...out.map((b) => b.v));
  for (const b of out) b.d = dB(b.v) - dB(mx);
  return out;
}
function envStats(x) {
  const W = Math.round(SR * 0.003);
  const vals = [];
  for (let i = 0; i + W <= x.length; i += W) {
    let s = 0;
    for (let k = 0; k < W; k++) s += x[i + k] * x[i + k];
    vals.push(Math.sqrt(s / W));
  }
  const srt = vals.slice().sort((a, b) => a - b);
  const hi = srt[Math.floor(srt.length * 0.95)];
  return {
    hi,
    lo: Math.max(1e-12, srt[Math.floor(srt.length * 0.05)]),
    duty: vals.filter((v) => v > hi * 0.1).length / vals.length
  };
}

const src = fs.readFileSync('src/audio-worklet.js', 'utf8');
function synth(omega, seconds) {
  const sb = {
    sampleRate: SR, Math, isFinite, console,
    AudioWorkletProcessor: class { constructor() { this.port = { onmessage: null, postMessage() {} }; } },
    registered: null
  };
  sb.registerProcessor = (n, c) => { sb.registered = c; };
  vm.createContext(sb);
  vm.runInContext(src, sb);
  const p = new sb.registered();
  const blocks = Math.ceil((seconds * SR) / 128);
  const out = new Float32Array(blocks * 128);
  const L = new Float32Array(128), R = new Float32Array(128);
  for (let b = 0; b < blocks; b++) {
    p.port.onmessage({ data: { omega } });
    p.process([], [[L, R]]);
    out.set(L, b * 128);
  }
  return { x: out, p };
}

const { x, p } = synth(190, 4);
const { psd, N } = spectrumSD(x.subarray(Math.round(SR / 2)));
const bd = thirdOctave(psd, N);
const at = (f) => { let b = bd[0]; for (const q of bd) if (Math.abs(q.fc - f) < Math.abs(b.fc - f)) b = q; return b; };

console.log('\n=== 与参考录音对比（仅诊断，不作通过标准）===\n');
console.log('  频率(Hz)   参考录音   合成器   差');
for (const f of REF_BANDS) {
  const b = at(f);
  console.log('  ' + String(f).padStart(6) + '   ' + REF[f].toFixed(1).padStart(8) +
    '   ' + b.d.toFixed(1).padStart(7) + '   ' +
    ((b.d - REF[f]) >= 0 ? '+' : '') + (b.d - REF[f]).toFixed(1).padStart(5));
}

const refArr = REF_BANDS.map((f) => REF[f]);
const synArr = REF_BANDS.map((f) => at(f).d);
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const mr = mean(refArr), ms = mean(synArr);
let num = 0, dr = 0, ds = 0;
for (let i = 0; i < refArr.length; i++) {
  num += (refArr[i] - mr) * (synArr[i] - ms);
  dr += (refArr[i] - mr) ** 2; ds += (synArr[i] - ms) ** 2;
}
const corr = num / Math.sqrt(dr * ds);

const env = envStats(x.subarray(Math.round(SR / 2)));
console.log('\n  频谱形状相关系数   ' + corr.toFixed(3) + '   （>0.7 即仍属同一音色家族）');
console.log('  共振峰            F1=' + p.f1S.toFixed(0) + '  F2=' + p.f2S.toFixed(0) +
  ' Hz（「啊」的元音位置）');
console.log('  爆发率            ' + p.wahHz.toFixed(1) + ' 声/秒（参考说话语速 2~8）');
console.log('  有声占比          ' + (env.duty * 100).toFixed(0) + '%（其余是停顿）');
console.log('  停顿深度          ' + (dB(env.hi) - dB(env.lo)).toFixed(0) + ' dB（真静音）');
console.log('\n  说明：参考录音是**连续**手搓声，本合成器的目标是梗里那种**断续**的');
console.log('        「啊。。。啊。。。」，两者本就不同 —— 这里只看音色是否同族。');
console.log('        硬性验收请跑 node tools/selftest.mjs\n');
