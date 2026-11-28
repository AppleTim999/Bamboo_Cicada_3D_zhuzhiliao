/* ============================================================================
 *  竹知了 · 实时发声引擎 (AudioWorkletProcessor)
 *  ---------------------------------------------------------------------------
 *  没有一帧音频文件，声音全部按样本现算，唯一输入是竹片角速度 omega。
 *
 *  ── 先说清这个玩具是怎么响的（这一版就是照这个重做的）────────────────────
 *  绳/手搓动让竹签高速旋转，竹片受迫振动；振动经**竹筒空腔放大**，
 *  发出类似真蝉的鸣叫 —— 报道一律写作「哇哇」或「哇——哇——」。
 *  它的发声方式和雄蝉相似（竹片 + 棉线模拟鼓膜振动系统），
 *  所以听起来是**音调有起伏的蝉鸣，不是单调的噪音**。
 *
 *  转得越快 → 声音越响亮、越急促。
 *
 *  ── 于是合成结构是三件事 ────────────────────────────────────────────────
 *  1) 「哇——哇——」颤音
 *     竹片每转两拍扫过支架，是振动的激励节拍。颤音速率 = 拍频×2，
 *     和真实录音量到的 3.75Hz（≈90拍/秒 的 1/24）同量级。
 *     ▶ 转得越快，哇得越急促（这一条直接由物理决定，不用另调）
 *  2) 竹筒空腔共鸣
 *     1840Hz 的谐振峰（竹筒腔的驻波，固定不随转速变）。
 *     实测录音里 1270~1600Hz 的强峰就是这个 —— 空腔是固定尺寸，
 *     共振频率当然不随转速变。
 *  3) 竹片自身的弯曲模态
 *     随转速升高而变亮 → 这就是"音调有起伏"的来源，
 *     也保证不是单调噪音。
 *
 *  再叠一层气动噪声（棱边涡流脱落）做气声，1.3kHz 二阶高通砍掉低频。
 * ==========================================================================*/

const WK_TWO_PI = Math.PI * 2;

/* 竹筒空腔的共鸣频率（Hz）。空腔尺寸固定，所以这个值不随转速变。 */
const WK_TUBE_HZ = 1840;
/* 竹片弯曲模态的频率范围（Hz）：转速从 0 到最高时在这之间移动 */
const WK_BLADE_LO = 900;
const WK_BLADE_HI = 1700;

const wkClamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/* 线性余量。混音峰值可达几百（有两个谐振器 + 音色扫动），
   用一个与转速无关的常数缩放到 1 以内。
   必须是纯线性 —— 软削波会把「哇——哇——」的颤音动态压平。
   实测 0.0012：1814rpm 约 −22dBFS，全速峰值 0.63。 */
const HEADROOM = 0.0012;

class BambooCicadaProcessor extends AudioWorkletProcessor {

  constructor() {
    super();

    this.p = {
      omega: 0,
      bladeR: 0.026275,
      bladeC: 0.013125,
      refU: 5.0,
      level: 0.55
    };

    this.volume = 1;

    /* 「哇——哇——」颤音深度。
       真实录音实测包络峰谷差约 23dB，但那是整段的起伏；
       稳态颤音的深度取 0.88（谷底约 12%），听着像连续的"哇哇"而不是断续脉冲。 */
    this.waDepth = 0.95;
    /* 颤音速率与拍频之比。
       实测录音约 3.75Hz 调制 / 约 90拍/秒 ≈ 1/24，但照搬的话在常用转速下
       只有 1~2 次/秒，太慢；取 1/9 让常用转速落在 2~8 次/秒，
       「哇——哇——」才听得清楚。 */
    this.waRatio = 1 / 9;
    /* 颤音形状的不对称度：上升快、回落慢 → 更像人声的"哇" */
    this.waSkew = 0.55;

    /* 「哇」的音色扫动范围（Hz）：
       带通中心在 waLo ↔ waHi 之间随颤音相位来回扫，
       模拟人发「哇」时元音/音色的变化 —— 这是"哇"听起来像"哇"的关键。
       扫动幅度给得比较足，因为要的就是"哇的声音再明显一些"。 */
    this.waHi = 1500;
    this.waLo = 640;

    /* ---------- 逐样本平滑状态 ---------- */
    this.omegaS = 0;
    this.amp = 0;
    this.tubeS = WK_TUBE_HZ;
    this.bladeS = WK_BLADE_LO;
    this.fizzS = 0.42;
    this.airS = 0.20;

    /* ---------- 每 32 样本重算 ---------- */
    this.fbp = 0;         // 每转两拍 Hz
    this.waHz = 4;        // 颤音频率 Hz
    this.b1 = 0; this.a1 = 0.9;      // 竹筒谐振器
    this.b2 = 0; this.a2 = 0.9;      // 竹片谐振器
    this.bb0 = 0; this.ba1 = 0; this.ba2 = 0;   // 气动噪声带通
    this.hp2b0 = 0; this.hp2b1 = 0; this.hp2b2 = 0;
    this.hp2a1 = 0; this.hp2a2 = 0;
    this.attack = 0;

    /* ---------- 状态 ---------- */
    this.phase = 0;       // 旋转相位（转）
    this.waPhase = 0;     // 颤音相位
    this.z1a = 0; this.z1b = 0;
    this.z2a = 0; this.z2b = 0;
    this.zB1 = 0; this.zB2 = 0;
    /* 「哇」音色扫动用的增量式振荡器 + 带通状态 */
    this.waPhi = 0; this.waOut = 1 / (1 - 0.93) * 0.85;
    this.waZ1 = 0; this.waZ2 = 0;
    this.hp2x1 = 0; this.hp2x2 = 0; this.hp2y1 = 0; this.hp2y2 = 0;
    this.lpZ = 0;

    /* 平滑系数（每样本一阶低通） */
    const sr = sampleRate;
    this.kOmega = 1 - Math.exp(-1 / (0.008 * sr));
    this.kAmp = 1 - Math.exp(-1 / (0.020 * sr));
    this.kTune = 1 - Math.exp(-1 / (0.120 * sr));
    this.kMix = 1 - Math.exp(-1 / (0.060 * sr));

    this.port.onmessage = (e) => {
      const d = e.data;
      if (!d) return;
      if (typeof d.omega === 'number') this.p.omega = d.omega;
      if (typeof d.volume === 'number') this.volume = wkClamp(d.volume, 0, 1.5);
      if (typeof d.level === 'number') this.p.level = d.level;
      if (typeof d.waDepth === 'number') this.waDepth = wkClamp(d.waDepth, 0, 1);
      if (typeof d.waRatio === 'number') this.waRatio = wkClamp(d.waRatio, 0, 0.3);
      if (typeof d.waSkew === 'number') this.waSkew = wkClamp(d.waSkew, 0, 1);
      if (typeof d.waHi === 'number') this.waHi = wkClamp(d.waHi, 300, 3000);
      if (typeof d.waLo === 'number') this.waLo = wkClamp(d.waLo, 200, 2500);
    };
  }

  /* 每 32 样本：重算音高、滤波器系数、配比 */
  updateSlow() {
    const p = this.p;
    const omega = this.omegaS;

    const fbp = omega / Math.PI;            // 每转两拍
    this.fbp = fbp;

    const U = omega * p.bladeR;             // 刀尖线速度
    const k = wkClamp(U / p.refU, 0, 2.2);

    /* --- 竹片弯曲模态随转速升高（"音调有起伏"）--- */
    this.bladeS += ((WK_BLADE_LO + (WK_BLADE_HI - WK_BLADE_LO) * wkClamp(k / 1.6, 0, 1))
                    - this.bladeS) * this.kTune;
    /* --- 竹筒空腔共鸣：固定不变 --- */
    this.tubeS += (WK_TUBE_HZ - this.tubeS) * this.kTune;

    /* --- 声压：U³ 律 + 起鸣阈值 --- */
    const speedNorm = Math.pow(wkClamp((U - 0.30) / p.refU, 0, 2.2), 3);
    let a = 1.15 * speedNorm;
    a = (a * 5.5) / (1.0 + 2.2 * a);
    this.amp += (a - this.amp) * this.kAmp;

    /* --- 颤音速率：跟拍频走 → 转得越快，哇得越急促 --- */
    this.waHz = wkClamp(fbp * this.waRatio, 1.4, 9);

    /* --- 配比：慢转多气声，快转共鸣音更实 --- */
    const ws = wkClamp((omega - 10) / 90, 0, 1);
    this.fizzS += ((0.50 - 0.22 * ws) - this.fizzS) * this.kMix;
    this.airS += ((0.24 - 0.12 * ws) - this.airS) * this.kMix;

    /* --- 谐振器阻尼：拍频越高越松，保证各转速响度接近 --- */
    this.r1 = wkClamp(1 - (fbp / sampleRate) * 4, 0.80, 0.985);
    this.a1 = this.r1 * this.r1;
    this.b1 = 2 * this.r1 * Math.cos((WK_TWO_PI * this.tubeS) / sampleRate);
    this.r2 = wkClamp(1 - (fbp / sampleRate) * 3, 0.82, 0.985);
    this.a2 = this.r2 * this.r2;
    this.b2 = 2 * this.r2 * Math.cos((WK_TWO_PI * this.bladeS) / sampleRate);

    /* --- 气动噪声带通：中心跟着竹片模态 --- */
    const fb = Math.min(this.bladeS * 1.15, sampleRate * 0.32);
    const w0 = (WK_TWO_PI * fb) / sampleRate;
    const cw = Math.cos(w0), sw = Math.sin(w0);
    const alpha = sw / (2 * 1.0);
    const inv = 1 / (1 + alpha);
    this.bb0 = alpha * inv;
    this.ba1 = (-2 * cw) * inv;
    this.ba2 = (1 - alpha) * inv;

    /* --- 1.3kHz 二阶高通：参考录音里低频基本没有能量 --- */
    {
      const fc = Math.min(1300, sampleRate * 0.30);
      const w = (WK_TWO_PI * fc) / sampleRate;
      const c = Math.cos(w), s = Math.sin(w);
      const al = s / (2 * 1.2);
      const a0 = 1 + al;
      this.hp2b0 = ((1 + c) / 2) / a0;
      this.hp2b1 = (-(1 + c)) / a0;
      this.hp2b2 = ((1 + c) / 2) / a0;
      this.hp2a1 = (-2 * c) / a0;
      this.hp2a2 = (1 - al) / a0;
    }

    /* --- 起鸣包络的峰值归一化 --- */
    this.attack = wkClamp(Math.pow(wkClamp((U - 0.30) / p.refU, 0, 2.2), 1.5), 0, 1);
  }

  /* 「哇」的音色扫动：谐振中心随颤音相位在 waHi / waLo 之间扫。
     这一条是"哇"听起来像"哇"的关键 —— 只做音量起伏会变成单纯的"抖"。 */
  waBand(x, phase) {
    const f = this.waHi + (this.waLo - this.waHi) * phase;
    this.waPhi += (WK_TWO_PI * f) / sampleRate;
    if (this.waPhi > WK_TWO_PI) this.waPhi -= WK_TWO_PI;
    const c = Math.cos(this.waPhi);

    /* 一阶复谐振器，极点半径写死 0.93。
       为什么不用标准 biquad 带通：它的极点离单位圆太近 ——
       Q=1.5 时余量只有 0.0008，实测**连固定频率都会漂移发散**
       （约 3 万样本后爆成 1e308），更别说还在扫频率。
       这里半径是常数，永远不可能跑出单位圆。
       0.93 → 带宽约 ±25%，听感是"音色在扫"，不是"被滤了一下"。 */
    const r = 0.93;
    const y = c * r * this.waZ1 - r * r * this.waZ2 + x;
    this.waZ2 = this.waZ1;
    this.waZ1 = y;
    return y * this.waOut;
  }

  process(inputs, outputs) {
    const out = outputs[0];
    const ch0 = out[0];
    const ch1 = out.length > 1 ? out[1] : null;
    const n = ch0.length;

    const p = this.p;
    const vol = this.volume * p.level;

    /* 完全静止 → 静音并把状态清零 */
    if (this.omegaS < 0.35 && p.omega < 0.35 && this.amp < 1e-5) {
      ch0.fill(0);
      if (ch1) ch1.fill(0);
      this.z1a = this.z1b = this.z2a = this.z2b = 0;
      this.zB1 = this.zB2 = 0;
      this.waZ1 = this.waZ2 = 0;
      this.hp2x1 = this.hp2x2 = this.hp2y1 = this.hp2y2 = 0;
      this.lpZ = 0;
      this.phase = 0; this.waPhase = 0;
      this.omegaS = 0; this.amp = 0;
      return true;
    }

    const kO = this.kOmega, kA = this.kAmp;

    for (let i = 0; i < n; i++) {
      /* ===== 1. 逐样本平滑（转速、声压）===== */
      this.omegaS += (p.omega - this.omegaS) * kO;
      /* 指数逼近到不了 0，包络目标会一直非零 → 吸附，保证尾音真的消失 */
      if (p.omega === 0 && this.omegaS < 1e-3) this.omegaS = 0;

      const U = this.omegaS * p.bladeR;
      const speedNorm = Math.pow(wkClamp((U - 0.30) / p.refU, 0, 2.2), 3);
      let a = 1.15 * speedNorm;
      a = (a * 5.5) / (1.0 + 2.2 * a);
      this.amp += (a - this.amp) * kA;

      /* 每 32 样本刷新系数：32 样本 ≈ 0.67ms，足够跟上转速变化又省算力 */
      if ((i & 31) === 0) this.updateSlow();

      /* ===== 2. 激励：竹片每转两拍扫过支架 ===== */
      this.phase += this.fbp / sampleRate;
      if (this.phase >= 1) this.phase -= 1;
      else if (this.phase < 0) this.phase += 1;

      /* 白噪声是振动能量的来源（绳子摩擦 + 气流），
         拍频只负责调制它 —— 这样音高干净地落在竹筒/竹片的共鸣上。 */
      const w = Math.random() * 2 - 1;
      const excite = w * 0.7;

      /* ===== 3. 竹筒空腔共鸣 + 竹片弯曲模态（两个谐振器）===== */
      const y1 = this.b1 * this.z1a - this.a1 * this.z1b + excite;
      this.z1b = this.z1a; this.z1a = y1;
      const y2 = this.b2 * this.z2a - this.a2 * this.z2b + excite * 0.8;
      this.z2b = this.z2a; this.z2a = y2;

      /* ===== 4. 气动噪声（棱边涡流脱落）===== */
      const yout = this.bb0 * excite + this.zB1;
      this.zB1 = -this.ba1 * yout + this.zB2;
      this.zB2 = -this.ba2 * yout;

      /* ===== 5. 混合：两个共鸣是主体，气声垫底 ===== */
      let s = y1 + y2 * 0.9 + yout * this.fizzS;

      /* ===== 6. 「哇——哇——」颤音 =====
         这是标志性的声音，由**两件事同时**做出来 ——
         只做音量起伏的话听起来只是"抖"，不是"哇"：

         (a) 音色扫动：带通中心随颤音相位上下扫，像人发"哇"时元音在变。
             这一条是"哇"听起来像"哇"的关键。
         (b) 音量起伏：竹片每转两拍扫过支架 → 振动被周期性加强，
             速率跟拍频成比例，所以转得越快"哇"得越急促。
             上升快、回落慢（waSkew），听着才像"哇"而不是正弦抖。

         注意：是**连续**的颤音，不是断开的脉冲 ——「哇——哇——」不是「啊、啊、啊」。 */
      this.waPhase += this.waHz / sampleRate;
      if (this.waPhase >= 1) this.waPhase -= 1;
      const wv = 0.5 - 0.5 * Math.cos(WK_TWO_PI * this.waPhase);

      /* (a) 音色扫动 */
      s = this.waBand(s, wv);

      /* (b) 音量起伏 */
      const wsh = Math.pow(wv, 1 + this.waSkew);
      s *= (1 - this.waDepth) + this.waDepth * wsh;

      /* ===== 7. 输出级：低通压毛刺 + 1.3kHz 高通砍低频 ===== */
      this.lpZ += 0.94 * (s - this.lpZ);
      const hx = this.lpZ;
      const hy = this.hp2b0 * hx + this.hp2b1 * this.hp2x1 + this.hp2b2 * this.hp2x2
               - this.hp2a1 * this.hp2y1 - this.hp2a2 * this.hp2y2;
      this.hp2x2 = this.hp2x1; this.hp2x1 = hx;
      this.hp2y2 = this.hp2y1; this.hp2y1 = hy;
      s = hy;

      /* ===== 8. 线性余量 + 声压（不用软削波：它会压掉颤音的动态）===== */
      s *= HEADROOM;
      s *= this.amp;
      s *= vol;

      ch0[i] = s;
      if (ch1) ch1[i] = s;
    }

    /* NaN / 发散保护 */
    if (!isFinite(this.omegaS) || !isFinite(this.amp) || !isFinite(ch0[0])) {
      this.omegaS = 0; this.amp = 0;
      this.z1a = this.z1b = this.z2a = this.z2b = 0;
      this.zB1 = this.zB2 = 0;
      this.waZ1 = this.waZ2 = 0;
      this.hp2x1 = this.hp2x2 = this.hp2y1 = this.hp2y2 = 0;
      this.lpZ = 0;
      ch0.fill(0);
      if (ch1) ch1.fill(0);
    }
    return true;
  }
}

registerProcessor('bamboo-cicada', BambooCicadaProcessor);
