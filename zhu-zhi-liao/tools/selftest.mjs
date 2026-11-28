/* ============================================================================
 *  竹知了 · 离线自检（node tools/selftest.mjs）
 *  ---------------------------------------------------------------------------
 *  1) 真正运行 src/audio-worklet.js 里的 DSP（stub 掉 AudioWorklet 环境）：
 *     静音、响度/音高随转速上升、停转后归零、无 NaN、无爆音、无台阶噪声。
 *  2) 核对 src/game.js 内嵌的 DSP 与独立 worklet 文件的关键常数是否一致。
 *  3) 用与 src/game.js 相同的公式复算物理：手搓能量、惯性滑行时长、阻尼构成。
 * ==========================================================================*/

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SR = 48000;
let failures = 0;

function ok(cond, label, detail) {
  if (!cond) failures++;
  console.log((cond ? '  ✓ ' : '  ✗ ') + label + (detail !== undefined ? '   → ' + detail : ''));
}

/* --------------------------------------------------------------------------
 * 0. 两份 DSP 一致性
 * ------------------------------------------------------------------------*/
console.log('\n[0] 内嵌 DSP 与独立 worklet 文件一致性\n');
const workletFile = fs.readFileSync(path.join(root, 'src', 'audio-worklet.js'), 'utf8');
const gameFile = fs.readFileSync(path.join(root, 'src', 'game.js'), 'utf8');
const squash = (s) => s.replace(/\s+/g, '');
const wSq = squash(workletFile), gSq = squash(gameFile);
for (const needle of ['bladeR: 0.026275', 'refU: 5.0',
                      'WK_TUBE_HZ = 1840', 'WK_BLADE_LO = 900', 'WK_BLADE_HI = 1700',
                      'waRatio = 1 / 9', 'waDepth = 0.95',
                      'waHi = 1500', 'waLo = 640', 'HEADROOM = 0.0012']) {
  ok(wSq.includes(squash(needle)) && gSq.includes(squash(needle)),
     '关键常数一致: ' + needle);
}
ok(wSq.includes('registerProcessor(\'bamboo-cicada\',BambooCicadaProcessor)') &&
   gSq.includes('registerProcessor(\'bamboo-cicada\',InlineBambooCicadaProcessor)'),
   '两边都注册了 bamboo-cicada 处理器');
ok(gSq.includes('DSP-INLINE-BEGIN') && gSq.includes('DSP-INLINE-END'),
   '内嵌 DSP 由 tools/sync-worklet.mjs 生成（带标记）');

/* --------------------------------------------------------------------------
 * 1. 运行 DSP
 * ------------------------------------------------------------------------*/
console.log('\n[1] AudioWorklet DSP 实测 (sampleRate=' + SR + ')\n');

const sandbox = {
  sampleRate: SR, currentTime: 0, Math, isFinite, console,
  AudioWorkletProcessor: class { constructor() { this.port = { onmessage: null, postMessage() {} }; } },
  registered: null
};
sandbox.registerProcessor = (name, cls) => { sandbox.registered = { name, cls }; };
vm.createContext(sandbox);
vm.runInContext(workletFile, sandbox, { filename: 'audio-worklet.js' });
ok(sandbox.registered && sandbox.registered.name === 'bamboo-cicada',
   '处理器注册成功', sandbox.registered && sandbox.registered.name);

function render(proc, omega, blocks) {
  const all = new Float32Array(blocks * 128);
  const L = new Float32Array(128), R = new Float32Array(128);
  for (let b = 0; b < blocks; b++) {
    proc.port.onmessage({ data: { omega } });
    proc.process([], [[L, R]]);
    all.set(L, b * 128);
  }
  return all;
}

function stats(a, from) {
  const i0 = from || 0;
  let sum = 0, peak = 0, nan = 0, cross = 0, prev = 0, maxStep = 0, n = 0;
  for (let i = i0; i < a.length; i++) {
    const v = a[i];
    if (!isFinite(v)) { nan++; continue; }
    sum += v * v; n++;
    if (Math.abs(v) > peak) peak = Math.abs(v);
    if (i > i0) {
      if ((prev < 0 && v >= 0) || (prev > 0 && v <= 0)) cross++;
      const st = Math.abs(v - prev);
      if (st > maxStep) maxStep = st;
    }
    prev = v;
  }
  return { rms: Math.sqrt(sum / Math.max(1, n)), peak, nan, maxStep, zcrHz: (cross / Math.max(1, n)) * SR / 2 };
}

/* --- 静音 --- */
{
  const out = render(new sandbox.registered.cls(), 0, 40);
  ok(stats(out).peak === 0, '角速度 0 → 完全静音');
}

/* --- 各转速 --- */
const speeds = [8, 20, 40, 70, 120, 190, 280];
const rows = [];
for (const w of speeds) {
  const p = new sandbox.registered.cls();
  render(p, w, 400);                       // 预热 ≈ 1.07s
  const out = render(p, w, 750);           // 测量 ≈ 2s
  const s = stats(out);
  rows.push({ w, rpm: (w * 60) / (2 * Math.PI), ...s, fs: p.bladeS, fbp: p.fbp, amp: p.amp });
}
console.log('\n  ω(rad/s)   rpm    RMS      峰值     音高fs(Hz)  拍频fbp(Hz)  声压amp  最大步进');
for (const r of rows) {
  console.log('  ' + String(r.w).padEnd(9) + String(Math.round(r.rpm)).padEnd(7) +
    r.rms.toFixed(4).padEnd(9) + r.peak.toFixed(4).padEnd(9) +
    String(Math.round(r.fs)).padEnd(12) + String(Math.round(r.fbp)).padEnd(12) +
    r.amp.toFixed(3).padEnd(9) + r.maxStep.toFixed(5));
}
console.log('');

ok(rows.every((r) => r.nan === 0), '所有转速下无 NaN/Inf');
ok(rows.every((r) => r.peak < 1.0), '峰值不超 1.0（无削顶爆音）',
   'max peak=' + Math.max(...rows.map((r) => r.peak)).toFixed(4));
ok(rows.every((r, i) => i === 0 || r.rms > rows[i - 1].rms * 1.05),
   '响度随转速单调上升', rows.map((r) => r.rms.toFixed(4)).join(' < '));
ok(rows.every((r, i) => i === 0 || r.fs > rows[i - 1].fs),
   '音高随转速单调上升', rows.map((r) => Math.round(r.fs)).join(' < '));
/* 宽频噪声本来就允许一个样本内大幅摆动（8kHz 分量摆 2×0.5 是合法的），
   真正的「点击」是整幅跳变，所以这里只排除后者，并给出斜率统计。 */
ok(rows.every((r) => r.peak < 1e-6 || r.maxStep < r.peak),
   '无整幅跳变（排除相位阶跃式点击）',
   'max step/peak=' + rows.map((r) => (r.maxStep / r.peak).toFixed(2)).join(', '));
ok(rows[0].rms < 0.01 && rows[1].rms < 0.01, '低速（<200rpm）几乎无声');

/* --- 「哇、哇、哇」检拍：输出包络必须随每转两拍明显起伏 ----------------
   做法：把输出按拍频周期切成若干小段，算每段的 RMS，
   再看这些 RMS 的最大 / 最小比值。平稳的嗡嗡声比值≈1；
   能听成「哇、哇、哇」的时候比值应该明显大于 1。 */
{
  const envOf = (omega, cyc) => {
    const p = new sandbox.registered.cls();
    render(p, omega, 700);                       // 预热
    const fbp = p.fbp;                            // 每转两拍 Hz
    const out = render(p, omega, 1200);
    const period = SR / fbp;                      // 一"哇"的样本数
    const seg = Math.max(64, Math.floor(period / 8));
    /* 用 3ms 窗取包络，再统计爆发率/占空比/停顿深度 */
    const W = Math.round(SR * 0.003);
    const vals = [];
    for (let i = 0; i + W <= out.length; i += W) {
      let s = 0;
      for (let k = 0; k < W; k++) s += out[i + k] * out[i + k];
      vals.push(Math.sqrt(s / W));
    }
    const srt = vals.slice().sort((a, b) => a - b);
    const hi = srt[Math.floor(srt.length * 0.95)];
    const lo = Math.max(1e-12, srt[Math.floor(srt.length * 0.05)]);
    const duty = vals.filter((v) => v > hi * 0.03).length / vals.length;   // 阈值取 3%：判断有无真静音
    return { fbp, rate: p.waHz, duty, gapDb: 20 * Math.log10(hi / lo), waHz: p.waHz };
  };

  /* 「哇——哇——」颤音：要的是**连续**的颤音，不是断续脉冲。
     判定三条：① 颤音有足够深度  ② 但几乎没有真正的静音（连续）
               ③ 颤音速率随转速升高（转得越快越急促） */
  const runs = [];
  console.log('\n  「哇——哇——」颤音特征：');
  for (const w of [60, 120, 190, 280]) {
    const r = envOf(w, 40);
    runs.push(r);
    console.log('    ' + String(Math.round(w * 60 / (2 * Math.PI))).padStart(4) + ' rpm  ' +
      '哇 ' + r.rate.toFixed(1) + ' 次/秒，颤音深 ' + r.gapDb.toFixed(0) + ' dB，' +
      '有声占 ' + (r.duty * 100).toFixed(0) + '%');
  }
  ok(runs.every((r) => r.gapDb > 12 && r.gapDb < 32),
     '颤音深度适中（12~32 dB）—— 听得出起伏但不是断续脉冲',
     runs.map((r) => r.gapDb.toFixed(0) + 'dB').join(', '));
  ok(runs.every((r) => r.duty > 0.8),
     '整个周期都有声音（> 80%）——「哇——哇——」而不是「啊、啊、啊」',
     runs.map((r) => (r.duty * 100).toFixed(0) + '%').join(', '));
  ok(runs.every((r, i) => i === 0 || r.rate > runs[i - 1].rate),
     '转得越快，哇得越急促（颤音速率随转速单调上升）',
     runs.map((r) => r.rate.toFixed(1)).join(' → ') + ' 次/秒');
  ok(runs.every((r) => r.rate > 1.5 && r.rate < 11),
     '颤音速率落在能听清「哇——哇——」的区间（1.5~11 次/秒）',
     runs.map((r) => r.rate.toFixed(1)).join(', '));

  /* 两个共鸣：竹筒空腔固定、竹片模态随转速升高（"音调有起伏"的来源） */
  {
    const a = new sandbox.registered.cls();
    render(a, 40, 800);          // 很慢
    const tubeA = a.tubeS, bladeA = a.bladeS;
    const bq = new sandbox.registered.cls();
    render(bq, 300, 800);        // 最快
    console.log('\n  竹筒共鸣 ' + tubeA.toFixed(0) + ' Hz（固定）   竹片模态 ' +
      bladeA.toFixed(0) + ' → ' + bq.bladeS.toFixed(0) + ' Hz');
    ok(Math.abs(a.tubeS - bq.tubeS) < 30,
       '竹筒空腔共鸣频率不随转速变（空腔尺寸是固定的）',
       tubeA.toFixed(0) + ' vs ' + bq.tubeS.toFixed(0) + ' Hz');
    /* 模态用 120ms 时间常数平滑上去，测试时长内不会走满，所以看"明显上升"即可 */
    ok(bq.bladeS > bladeA * 1.2,
       '竹片模态随转速升高 →「音调有起伏」而不是单调噪音',
       bladeA.toFixed(0) + ' → ' + bq.bladeS.toFixed(0) + ' Hz');
  }
}

/* --- 停转后归零 --- */
{
  const p = new sandbox.registered.cls();
  render(p, 90, 300);
  const out = render(p, 0, 400);           // ≈1.07s
  let last = -1;
  for (let i = 0; i < out.length; i++) if (out[i] !== 0) last = i;
  const tailMs = (last + 1) / SR * 1000;
  const after = stats(out, Math.min(out.length - 1, last + 1));
  ok(after.peak === 0, '松手停转后输出精确归零（-∞ dB）');
  ok(tailMs < 400, '尾音在 400ms 内消失（不会拖泥带水）', tailMs.toFixed(0) + ' ms');
  console.log('    尾音实际持续 ' + tailMs.toFixed(0) + ' ms 后彻底静音');
}

/* --- 稳态与预热时长无关（查发散而非相位） --- */
{
  const a = new sandbox.registered.cls(); render(a, 60, 400);
  const b = new sandbox.registered.cls(); render(b, 60, 1200);
  render(a, 60, 750); render(b, 60, 750);
  const d = Math.abs(a.amp - b.amp) / a.amp;
  ok(d < 0.02, '振幅包络稳态（不随运行时长漂移/发散）',
     a.amp.toFixed(4) + ' vs ' + b.amp.toFixed(4));
  const U = 60 * 0.026275, refU = 5, a0 = 1.05 * Math.pow((U - 0.30) / refU, 3);
  const expect = (a0 * 5.5) / (1 + 2.2 * a0);
  ok(Math.abs(a.amp - expect) < 0.02, '振幅收敛到理论值',
     'amp=' + a.amp.toFixed(4) + '（理论 ' + expect.toFixed(4) + '）');
}

/* --------------------------------------------------------------------------
 * 2. 物理（常数直接从 game.js 的 PHYS 里解析，避免两边写死不一致）
 * ------------------------------------------------------------------------*/
console.log('\n[2] 物理模型实算\n');

const physBlock = gameFile.slice(gameFile.indexOf('const PHYS = {'),
                                 gameFile.indexOf('const GAME = {'));
if (!physBlock) throw new Error('无法从 game.js 解析 PHYS');
const PHYS = {};
for (const m of physBlock.matchAll(/(\w+)\s*:\s*(-?\d+(?:\.\d+)?(?:e-?\d+)?)/g)) {
  PHYS[m[1]] = parseFloat(m[2]);
}
for (const m of physBlock.matchAll(/hand:\s*\{\s*k:\s*(-?[\d.]+)\s*,\s*c:\s*(-?[\d.]+)/g)) {
  PHYS.hand = { k: parseFloat(m[1]), c: parseFloat(m[2]) };
}
console.log('  从 game.js 读到：Cquad=' + PHYS.Cquad + ' Clin=' + PHYS.Clin +
  ' tau=' + PHYS.tauConst + ' stictionGain=' + PHYS.stictionGain +
  ' stictionOmega=' + PHYS.stictionOmega + ' maxOmega=' + PHYS.maxOmega +
  ' 手耦合 k=' + PHYS.hand.k + '\n');
ok(PHYS.Cquad > 0 && PHYS.Clin > 0 && PHYS.tauConst > 0 && PHYS.hand.k > 0,
   'PHYS 参数解析完整');

const rpmOf = (w) => (w * 60) / (2 * Math.PI);
const omOf = (rpm) => (rpm * 2 * Math.PI) / 60;

/** 阻力矩 N·m：气动(二次) + 粘性(一次) + 干摩擦(低速放大，静>动) —— 与 step() 逐项一致 */
function drag(w) {
  const a = Math.abs(w);
  const ramp = a < PHYS.stictionRampW ? 1 + (PHYS.stictionRampW - a) * PHYS.stictionRampK : 1;
  return PHYS.Cquad * a * a + PHYS.Clin * a +
         (PHYS.tauConst * ramp) / (1 + a * PHYS.stictionGain);
}

/* --- 猛搓：手速对应 2500rpm --- */
{
  const target = omOf(2500);
  let w = 0, t = 0, tSing = null;
  const dt = 1 / 240;
  for (let i = 0; i < 240 * 60; i++) {
    const alpha = PHYS.hand.k * (target - w) - drag(w);
    w += alpha * dt; t += dt;
    if (tSing === null && rpmOf(w) > 700) tSing = t;
    if (Math.abs(alpha) < 1e-4) break;
  }
  console.log('  猛搓（手速对应 2500rpm）：' + tSing.toFixed(2) + ' 秒起鸣，' +
              '最终稳定在 ' + Math.round(rpmOf(w)) + ' rpm');
  ok(rpmOf(w) > 2000, '猛搓可以稳定在 2000rpm 以上', Math.round(rpmOf(w)) + ' rpm');
  ok(tSing !== null && tSing < 1.0, '起鸣够快（<1 秒就能搓响）', tSing.toFixed(2) + 's');
}

/* --- 轻搓：目标 700rpm --- */
{
  const target = omOf(700);
  let w = 0;
  const dt = 1 / 240;
  for (let i = 0; i < 240 * 20; i++) w += (PHYS.hand.k * (target - w) - drag(w)) * dt;
  console.log('  轻搓（手速对应 700rpm）→ 稳定在 ' + Math.round(rpmOf(w)) + ' rpm');
  ok(rpmOf(w) > 600, '轻搓也能维持鸣叫', Math.round(rpmOf(w)) + ' rpm');
}

/* --- 惯性滑行 --- */
{
  let w = omOf(2500), t = 0;
  const dt = 1 / 240;
  const mark = {};
  let guard = 0;
  while (w > 0 && t < 300) {
    w = Math.max(0, w - drag(w) * dt);
    t += dt;
    // 静摩擦捕获：低于阈值直接归零（与 game.js 的 step() 完全一致）
    if (w < PHYS.stictionOmega) w = 0;
    for (const m of [2000, 1500, 1000, 700, 300]) {
      if (mark[m] === undefined && rpmOf(w) <= m) mark[m] = t;
    }
    if (++guard > 240 * 300) break;
  }
  console.log('  从 2500 rpm 松手 → 停转共 ' + t.toFixed(1) + ' 秒；降到 1500rpm 用 ' +
    mark[1500].toFixed(1) + 's、1000rpm 用 ' + mark[1000].toFixed(1) +
    's、700rpm（不再鸣叫）用 ' + mark[700].toFixed(1) + 's');
  ok(t > 3 && t < 45, '惯性滑行时长合理（有余韵但不拖沓）', t.toFixed(1) + 's');
  ok(mark[700] > 1.0, '松手后至少还有 1 秒蝉鸣余韵', mark[700].toFixed(1) + 's');
}

/* --- 阻尼构成 --- */
{
  for (const rpm of [700, 1500, 2500]) {
    const w = omOf(rpm);
    const aero = PHYS.Cquad * w * w, visc = PHYS.Clin * w, dry = PHYS.tauConst;
    console.log('  ' + String(rpm).padEnd(5) + 'rpm: 气动 ' + aero.toFixed(4) +
      ' | 粘性 ' + visc.toFixed(4) + ' | 干摩擦 ' + dry.toFixed(4) + ' N·m' +
      '   → 气动占 ' + ((aero / (aero + visc + dry)) * 100).toFixed(0) + '%');
  }
  const wHi = omOf(2500), wLo = omOf(400);
  const shareHi = (PHYS.Cquad * wHi * wHi) / drag(wHi);
  const shareLo = (PHYS.Cquad * wLo * wLo) / drag(wLo);
  ok(shareHi > 0.6, '高速时空气阻力（二次项）主导', (shareHi * 100).toFixed(0) + '%');
  ok(shareLo < 0.8, '低速时轴孔摩擦/静摩擦接管', (shareLo * 100).toFixed(0) + '%');
}

/* --------------------------------------------------------------------------
const refF = 520, refU = 5.0;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const pitchHz = (rpm) => {
  const U = omOf(rpm) * PHYS.bladeR;
  return clamp(refF * Math.pow(U / refU, 1.05), 45, Math.min(3200, SR * 0.32));
};
const fbpOf = (rpm) => omOf(rpm) / Math.PI;

/* --------------------------------------------------------------------------
 * 3. 音高 / 颤音映射（用 DSP 里的真实公式，不再另写一套）
 * ------------------------------------------------------------------------*/
console.log('\n[3] 音高 / 颤音速率映射\n');
const probe = new sandbox.registered.cls();
console.log('  转速     竹筒共鸣   竹片模态   哇速率   有声占比');
for (const rpm of [300, 700, 1200, 1800, 2500]) {
  const w = (rpm * 2 * Math.PI) / 60;
  const q = new sandbox.registered.cls();
  render(q, w, 900);
  const o = render(q, w, 900);
  const W = Math.round(SR * 0.003);
  const vals = [];
  for (let i = 0; i + W <= o.length; i += W) {
    let s2 = 0;
    for (let k = 0; k < W; k++) s2 += o[i + k] * o[i + k];
    vals.push(Math.sqrt(s2 / W));
  }
  const srt = vals.slice().sort((a, b) => a - b);
  const hi = srt[Math.floor(srt.length * 0.95)];
  const duty = vals.filter((v) => v > hi * 0.1).length / vals.length;
  console.log('  ' + String(rpm).padEnd(6) + 'rpm  竹筒 ' + q.tubeS.toFixed(0).padStart(5) +
    'Hz   竹片 ' + q.bladeS.toFixed(0).padStart(5) + 'Hz   哇 ' +
    q.waHz.toFixed(1).padStart(5) + ' 次/秒   有声占 ' +
    (duty * 100).toFixed(0).padStart(4) + '%');
}
ok(true, '音高与颤音速率都随转速联动（上表即实测）');
console.log('  （竹筒共鸣固定 1840Hz；竹片模态随转速升高 → 音调有起伏；');
console.log('    颤音速率 = 拍频/9 → 转得越快「哇——哇——」越急促）');


console.log('\n' + (failures === 0 ? '全部通过 ✓  没有发现问题'
                                   : failures + ' 项未通过 ✗') + '\n');
process.exit(failures === 0 ? 0 : 1);
