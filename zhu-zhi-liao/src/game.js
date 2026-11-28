/* ============================================================================
 *  竹知了 · 3D 仿真   主程序
 *  ---------------------------------------------------------------------------
 *  · 渲染：Three.js（程序化竹纹 PBR 材质、实时运动模糊、空气涡流粒子）
 *  · 声音：Web Audio AudioWorklet，逐样本实时合成，转速直接驱动音高与响度
 *  · 物理：搓动 = 力矩输入；空气阻力 + 轴孔摩擦 = 角速度自然衰减
 *  · 输入：鼠标/触摸画圈搓动、摄像头手势（MediaPipe Hands）、摇一摇
 *  · 玩法：冲最高转速 + 连续鸣叫挑战，localStorage 记录最好成绩
 * ==========================================================================*/

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';

/* ==========================================================================
 * 0. 物理与音声参数（米 / 千克 / 秒）
 * ========================================================================*/

const PHYS = {
  stickLen:   0.165,     // 竹签总长 16.5cm
  stickTopR:  0.0040,    // 竹签上端半径
  stickBotR:  0.0058,    // 竹签下端（手握处略粗）
  pinR:       0.0015,    // 竹钉半径
  bladeSpan:  0.05255,   // 竹片总长（端点直径）5.26cm
  bladeHalfW: 0.00656,   // 竹片半宽
  bladeThick: 0.00400,   // 竹片厚度 4mm
  bladeC:     0.013125,  // 涡流脱落特征尺寸 = bladeSpan/4
  bladeR:     0.026275,  // 端点半径 m
  rho:        1.204,     // 空气密度 kg/m³
  Cquad:      6.5e-4,    // 二次（气动）阻力矩系数 ½ρ·CdA·R，U² 律
  Clin:       0.060,     // 一次（粘性/轴孔）阻力矩系数 N·m·s
  tauConst:   0.180,     // 干摩擦/静摩擦（常数阻力矩）N·m —— 低速靠它干脆停住
  maxOmega:   300,       // 角速度硬上限 rad/s（≈2865 rpm）
  stictionOmega: 6.0,    // 静摩擦捕获阈值：低于此转速静摩擦把轴咬住，直接归零
  stictionGain:  3.0,    // 干摩擦随转速下降而增大的倍率（静>动的唯象修正）
  stictionRampW: 14.0,   // 静摩擦开始急剧增大的角速度 rad/s
  stictionRampK: 7.0,    // 静摩擦随转速下降的增大斜率
  hand: { k: 6.0, c: 0.12 },  // 手→竹片的耦合刚度与阻尼：把竹片拖向手的角速度
  strouhal:   1.36,
  refU:       5.0,
  refF:       520.0
};

const GAME = {
  singRpm: 700,          // 判定「在鸣叫」的转速阈值
  singAmp: 0.08,         // 判定「在鸣叫」的声压阈值
  targetSing: 10.0,      // 挑战目标：连续鸣叫秒数
  scoreRate: 26,         // 每秒基础得分系数
  grace: 1.6             // 允许的短暂断续（秒），超过才算断
};

const LS_KEY = 'bambooCicada3D.v1';

/* 成就：按转速（rpm）解锁 */
const MEDALS = [
  { id: 'm1', rpm: 500,  name: '蝉鸣初起' },
  { id: 'm2', rpm: 1000, name: '声振林樾' },
  { id: 'm3', rpm: 1600, name: '一树蝉声' },
  { id: 'm4', rpm: 2200, name: '知了王' },
];

/* ==========================================================================
 * 1. 小工具
 * ========================================================================*/

const $ = (id) => document.getElementById(id);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const damp = (a, b, lambda, dt) => lerp(a, b, 1 - Math.exp(-lambda * dt));
const isTouch = (window.matchMedia && window.matchMedia('(pointer:coarse)').matches) ||
                ('ontouchstart' in window);
const TEX = { dust: null };

/* ==========================================================================
 * 2. 程序化竹材贴图（全部用 canvas 现画，无任何外部图片）
 * ========================================================================*/

function newCanvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

/** 竹竿贴图：竖纹沿 y 方向（圆柱 UV 的 v 即长度方向） */
function bambooCanvas(w, h, tone) {
  const c = newCanvas(w, h), g = c.getContext('2d');
  const rnd = Math.random;

  const bg = g.createLinearGradient(0, 0, w, 0);
  if (tone === 'dark') {
    bg.addColorStop(0, '#4e5c2a'); bg.addColorStop(.35, '#7d8a3c');
    bg.addColorStop(.62, '#66742f'); bg.addColorStop(1, '#414d24');
  } else {
    bg.addColorStop(0, '#71813a'); bg.addColorStop(.30, '#a9b45a');
    bg.addColorStop(.58, '#8e9e48'); bg.addColorStop(1, '#5e6b2e');
  }
  g.fillStyle = bg; g.fillRect(0, 0, w, h);

  // 竖向纤维
  for (let i = 0; i < 2400; i++) {
    const x = rnd() * w, y = rnd() * h;
    const len = 20 + rnd() * (h * 0.8);
    const l = 18 + rnd() * 42;
    g.strokeStyle = 'hsla(' + (58 + rnd() * 24) + ',' + (26 + rnd() * 30) + '%,' + l + '%,' +
                    (0.045 + rnd() * 0.16) + ')';
    g.lineWidth = 0.5 + rnd() * 1.6;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + (rnd() - 0.5) * 3, y + len);
    g.stroke();
  }

  // 竹节
  const nodes = 5;
  for (let k = 0; k < nodes; k++) {
    const y = ((k + 0.5) / nodes) * h + (rnd() - 0.5) * 6;
    const band = 4 + rnd() * 4;
    const ng = g.createLinearGradient(0, y - band * 2.6, 0, y + band * 2.6);
    ng.addColorStop(0, 'rgba(40,48,18,0)');
    ng.addColorStop(.42, 'rgba(52,58,24,.60)');
    ng.addColorStop(.50, 'rgba(210,214,150,.44)');
    ng.addColorStop(.58, 'rgba(52,58,24,.60)');
    ng.addColorStop(1, 'rgba(40,48,18,0)');
    g.fillStyle = ng;
    g.fillRect(0, y - band * 2.6, w, band * 5.2);
    g.strokeStyle = 'rgba(232,238,180,.34)';
    g.lineWidth = 1.3;
    g.beginPath(); g.moveTo(0, y - band * 0.6); g.lineTo(w, y - band * 0.6); g.stroke();
  }

  // 斑驳
  for (let i = 0; i < 260; i++) {
    const x = rnd() * w, y = rnd() * h, r = 3 + rnd() * 16;
    g.fillStyle = 'rgba(' + ((60 + rnd() * 40) | 0) + ',' + ((66 + rnd() * 40) | 0) + ',30,' +
                  (0.03 + rnd() * 0.07).toFixed(3) + ')';
    g.beginPath();
    g.ellipse(x, y, r, r * (0.4 + rnd() * 0.8), rnd() * 3, 0, Math.PI * 2);
    g.fill();
  }

  // 竹青蜡质光泽
  for (let i = 0; i < 6; i++) {
    const x = rnd() * w, ww = 6 + rnd() * 28;
    const sg = g.createLinearGradient(x, 0, x + ww, 0);
    sg.addColorStop(0, 'rgba(240,255,220,0)');
    sg.addColorStop(.5, 'rgba(240,255,220,.07)');
    sg.addColorStop(1, 'rgba(240,255,220,0)');
    g.fillStyle = sg; g.fillRect(x, 0, ww, h);
  }
  return c;
}

function toColorTex(cv, repX, repY) {
  const t = new THREE.CanvasTexture(cv);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repX || 1, repY || 1);
  t.anisotropy = 4;
  return t;
}

/** 由颜色图推出凹凸图（灰度 + 对比度可调） */
function toBumpTex(cv, amp) {
  const c2 = newCanvas(cv.width, cv.height), g = c2.getContext('2d');
  g.drawImage(cv, 0, 0);
  const im = g.getImageData(0, 0, c2.width, c2.height), d = im.data;
  for (let i = 0; i < d.length; i += 4) {
    const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    const v = clamp(128 + (l - 128) * amp, 0, 255);
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  g.putImageData(im, 0, 0);
  const t = new THREE.CanvasTexture(c2);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.anisotropy = 4;
  return t;
}

/** 地面：竹林落叶层 */
function groundCanvas(size) {
  const c = newCanvas(size, size), g = c.getContext('2d');
  const rnd = Math.random;
  g.fillStyle = '#2a2a18'; g.fillRect(0, 0, size, size);
  for (let i = 0; i < 220; i++) {
    const x = rnd() * size, y = rnd() * size, r = 20 + rnd() * 110;
    const gg = g.createRadialGradient(x, y, 0, x, y, r);
    const tone = 22 + rnd() * 34;
    gg.addColorStop(0, 'rgba(' + ((tone + 18) | 0) + ',' + ((tone + 20) | 0) + ',' +
                       ((tone * 0.5) | 0) + ',.5)');
    gg.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = gg;
    g.beginPath(); g.ellipse(x, y, r, r * (0.5 + rnd()), rnd() * 3, 0, Math.PI * 2); g.fill();
  }
  for (let i = 0; i < 900; i++) {
    const x = rnd() * size, y = rnd() * size;
    const L = 8 + rnd() * 34, W = L * (0.14 + rnd() * 0.12);
    g.save();
    g.translate(x, y); g.rotate(rnd() * Math.PI * 2);
    const lg = g.createLinearGradient(-L / 2, 0, L / 2, 0);
    const hue = 48 + rnd() * 48, li = 16 + rnd() * 34;
    lg.addColorStop(0, 'hsla(' + hue + ',34%,' + (li * 0.8) + '%,.85)');
    lg.addColorStop(.5, 'hsla(' + hue + ',44%,' + li + '%,.95)');
    lg.addColorStop(1, 'hsla(' + hue + ',30%,' + (li * 0.7) + '%,.7)');
    g.fillStyle = lg;
    g.beginPath();
    g.moveTo(-L / 2, 0);
    g.quadraticCurveTo(0, -W, L / 2, 0);
    g.quadraticCurveTo(0, W, -L / 2, 0);
    g.fill();
    g.strokeStyle = 'rgba(20,26,8,.4)'; g.lineWidth = 0.6;
    g.beginPath(); g.moveTo(-L / 2, 0); g.lineTo(L / 2, 0); g.stroke();
    g.restore();
  }
  for (let i = 0; i < 40; i++) {
    const x = rnd() * size, y = rnd() * size, r = 30 + rnd() * 130;
    const sg = g.createRadialGradient(x, y, 0, x, y, r);
    sg.addColorStop(0, 'rgba(255,242,190,.13)');
    sg.addColorStop(1, 'rgba(255,242,190,0)');
    g.fillStyle = sg; g.fillRect(x - r, y - r, r * 2, r * 2);
  }
  return c;
}

/** 浮尘精灵：固定 64×64 生成，避免浪费内存 */
function dustSpriteCanvas() {
  const S = 64, c = newCanvas(S, S), g = c.getContext('2d');
  const gg = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  gg.addColorStop(0, 'rgba(255,252,235,1)');
  gg.addColorStop(.25, 'rgba(255,246,210,.75)');
  gg.addColorStop(.6, 'rgba(255,238,190,.18)');
  gg.addColorStop(1, 'rgba(255,238,190,0)');
  g.fillStyle = gg; g.fillRect(0, 0, S, S);
  return c;
}

/** 软阴影贴图 */
function blobShadowCanvas() {
  const S = 128, c = newCanvas(S, S), g = c.getContext('2d');
  const gg = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  gg.addColorStop(0, 'rgba(0,0,0,.62)');
  gg.addColorStop(.45, 'rgba(0,0,0,.28)');
  gg.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = gg; g.fillRect(0, 0, S, S);
  return c;
}

/** 天空渐变（等距圆柱映射当环境背景） */
function skyTexture() {
  const c = newCanvas(64, 320), g = c.getContext('2d');
  const gg = g.createLinearGradient(0, 0, 0, 320);
  gg.addColorStop(0.00, '#0a1a18');
  gg.addColorStop(0.32, '#12291f');
  gg.addColorStop(0.58, '#1d3a24');
  gg.addColorStop(0.76, '#3b4a1f');
  gg.addColorStop(1.00, '#5c5423');
  g.fillStyle = gg; g.fillRect(0, 0, 64, 320);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.mapping = THREE.EquirectangularReflectionMapping;
  return t;
}

/* ==========================================================================
 * 3. 竹知了几何体
 * ========================================================================*/

/** 竹片：削出来的四棱薄片，UV 沿长度方向铺开，竹纹纤维顺着长度走 */
function makeBladeGeometry(L, Wh, Hh) {
  const P = [
    [-L / 2, -Wh, -Hh], [L / 2, -Wh, -Hh], [L / 2, Wh, -Hh], [-L / 2, Wh, -Hh],
    [-L / 2, -Wh, Hh], [L / 2, -Wh, Hh], [L / 2, Wh, Hh], [-L / 2, Wh, Hh]
  ];
  const faces = [
    { idx: [0, 1, 2, 3], n: [0, 0, -1], u: 'x', v: 'y' },
    { idx: [4, 7, 6, 5], n: [0, 0, 1], u: 'x', v: 'y' },
    { idx: [0, 4, 5, 1], n: [0, -1, 0], u: 'x', v: 'z' },
    { idx: [3, 2, 6, 7], n: [0, 1, 0], u: 'x', v: 'z' },
    { idx: [0, 3, 7, 4], n: [-1, 0, 0], u: 'z', v: 'y' },
    { idx: [1, 5, 6, 2], n: [1, 0, 0], u: 'z', v: 'y' }
  ];
  const pos = [], nor = [], uv = [], idx = [];
  const ext = { x: L, y: Wh * 2, z: Hh * 2 };
  for (const f of faces) {
    const base = pos.length / 3;
    const uC = (f.u === 'z' ? -ext.z / 2 : -ext[f.u] / 2);
    const vC = -ext[f.v] / 2;
    for (const i of f.idx) {
      pos.push(P[i][0], P[i][1], P[i][2]);
      nor.push(f.n[0], f.n[1], f.n[2]);
      uv.push((P[i][f.u === 'x' ? 0 : 2] - uC) / ext[f.u],
              (P[i][f.v === 'y' ? 1 : 2] - vC) / ext[f.v]);
    }
    idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }
  const gm = new THREE.BufferGeometry();
  gm.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  gm.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  gm.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  gm.setIndex(idx);
  return gm;
}

/** 一片竹叶 */
function makeLeafGeometry(len, wid) {
  const s = new THREE.Shape();
  s.moveTo(0, 0);
  s.bezierCurveTo(len * 0.22, wid * 0.62, len * 0.74, wid * 0.42, len, 0);
  s.bezierCurveTo(len * 0.74, -wid * 0.42, len * 0.22, -wid * 0.62, 0, 0);
  const gm = new THREE.ShapeGeometry(s, 10);
  gm.center();
  return gm;
}

/* ==========================================================================
 * 4. 实时运动模糊
 *    竹片一帧扫过多少角度，就在环形区域上累积多少覆盖率。
 *    uRadius / uHalfW 都用「UV 单位」表示（1 UV = QUAD/2 米）。
 * ========================================================================*/

/* ==========================================================================
 * 4. 实时运动模糊
 *    竹片一帧扫过多少角度，就在环形区域上累积多少覆盖率。
 *    做法：残影层是贴在竹片位置的一条薄带，片元着色器解析判断每个像素
 *    是否落在"本帧从起始角扫到结束角"的扇形内，并对两片竹片各算一次。
 *    uRadius / uHalfW 都以 UV 单位表示（PlaneGeometry 边长 QUAD，
 *    所以 1 米 = 1/QUAD 个 UV 单位）。
 * ========================================================================*/

/* ==========================================================================
 * 4. 实时运动模糊
 *    竹片一帧扫过多少角度，残影层就在环带里画出多大的扇形。
 *    实现：残影层是贴在竹片位置的一条薄带（世界空间的普通透明网格，
 *    因此自动跟随主相机与 OrbitControls）；片元着色器对每个像素解析判断
 *    它是否落在"本帧从 uStart 扫到 uStart+uSweep"的扇形内，两片竹片各算一次。
 *    uRadius / uHalfW 用 UV 单位（PlaneGeometry 边长 QUAD 米 → 1 米 = 1/QUAD）。
 *
 *    注：早期版本用"把整块方块按起止角各渲一次、加法累积进 RT"的做法，
 *    但累积图元是整块 QUAD 方形，两次叠加后 RT 变成实心白盘，
 *    残影层会把整个画面刷白。现在改为纯解析求交，没有 RT、没有二次合成。
 * ========================================================================*/

const QUAD = 1.6;                       // 残影带所在平面的边长（米）
const UV_PER_M = 1 / QUAD;              // 1 米 = 多少 UV 单位
const U_RADIUS = PHYS.bladeR * UV_PER_M;
const U_HALFW = (PHYS.bladeThick / 2) * UV_PER_M;

const BLUR_VERT = `
varying vec2 vUv;
void main(){
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

const BLUR_SHADE_FRAG = `
precision highp float;
uniform float uStart;    // 本帧起始角
uniform float uSweep;    // 本帧扫过的角度 = omega * dt
uniform float uPerp;     // 垂直那片竹片的当前角度（= uStart + 90°）
uniform float uRadius;   // 端点半径（UV 单位）
uniform float uHalfW;    // 竹片半厚（UV 单位）
uniform float uSharp;    // 1 = 显示当前角度的清晰竹片
uniform float uCover;    // 残影强度
uniform float uBlade;    // 0 = 画 +X 那片，1 = 画 +Y 那片
uniform vec3  uTint;
varying vec2 vUv;
const float PI = 3.14159265359;

/* 一根绕中心旋转的薄竹片，在角度 barAng 处的覆盖率 */
float barCoverage(vec2 p, float barAng, float halfL, float halfW){
  vec2 dir = vec2(cos(barAng), sin(barAng));
  float a = dot(p, dir);
  float b = dot(p, vec2(-dir.y, dir.x));
  float m = min(halfL - abs(a), halfW - abs(b));
  return smoothstep(-0.004, 0.004, m);
}

void main(){
  vec2 p = vUv - 0.5;
  float r = length(p) * 2.0;
  if (r > 1.0) discard;

  /* 只处理半径附近的环带，其余直接丢弃 */
  float band = length(p);
  if (band > uRadius * 1.3 + 0.01 || band < uRadius * 0.6 - 0.01) discard;

  float span = abs(uSweep);
  float aNow = atan(p.y, p.x);

  /* 两片竹片各由一层负责，各自只画自己扫过的扇形。
     这样两层在几何上没有交叠，普通透明混合就是正确结果
     （若两层都画两片，交叠处会被合成两次，显出「十」字的十字缝）。 */
  float alpha = 0.0;
  float bladeAng = (uBlade > 0.5) ? uPerp : uStart;
  float d = mod(aNow - bladeAng + PI, 2.0 * PI) - PI;
  if (span > 0.002 && abs(d) < span + 0.002) {
    alpha = barCoverage(p, aNow, uRadius, uHalfW);
  }

  /* 清晰竹片：落在当前角度上的薄条带，棱面压一点明暗层次。
     只让 A 层画，免得两层的清晰竹片叠在一起。 */
  float sharp = 0.0;
  if (uBlade < 0.5) {
    vec2 dir = vec2(cos(uStart), sin(uStart));
    float a = dot(p, dir);
    float b = dot(p, vec2(-dir.y, dir.x));
    float eDepth = r * 0.010;
    sharp = smoothstep(-0.004, 0.004, min(uRadius - abs(a), uHalfW - eDepth - abs(b)));
  }

  float outA = clamp(max(alpha * uCover, sharp * uSharp), 0.0, 1.0);
  vec3 rgb = mix(uTint, vec3(1.0), clamp(sharp * uSharp, 0.0, 1.0));
  gl_FragColor = vec4(rgb * outA, outA);
}`;

/** 残影层：贴在竹片中心的薄带平面，跟随主相机渲染 */
class BladeMotionBlur {
  constructor() {
    const w = 2 * U_RADIUS * QUAD;      // 竹片总长
    const h = 2 * U_HALFW * QUAD;       // 竹片厚度
    const plane = new THREE.PlaneGeometry(w, h);
    this.shadeMat = new THREE.ShaderMaterial({
      vertexShader: BLUR_VERT, fragmentShader: BLUR_SHADE_FRAG,
      transparent: true, depthWrite: false, depthTest: true, side: THREE.DoubleSide,
      uniforms: {
        uStart: { value: 0 }, uSweep: { value: 0 }, uPerp: { value: 0 },
        uRadius: { value: U_RADIUS }, uHalfW: { value: U_HALFW },
        uSharp: { value: 1 }, uCover: { value: 0 }, uBlade: { value: 0 },
        uTint: { value: new THREE.Color(0.86, 0.87, 0.66) }
      }
    });
    this.shadeQuad = new THREE.Mesh(plane, this.shadeMat);
    this.shadeQuad.frustumCulled = false;
    this.shadeQuad.visible = false;
  }
}
/* ==========================================================================
 * 5. 竹片残影轨迹（端点扫过的弧光）
 * ========================================================================*/

class BladeStreak {
  constructor(n) {
    this.n = n;
    this.pos = new Float32Array(n * 2 * 3);
    this.col = new Float32Array(n * 2 * 3);
    const idx = [];
    for (let i = 0; i < n - 1; i++) {
      const a = i * 2, b = i * 2 + 1, c = (i + 1) * 2, d = (i + 1) * 2 + 1;
      idx.push(a, b, c, b, d, c);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    g.setAttribute('color', new THREE.BufferAttribute(this.col, 3));
    g.setIndex(idx);
    this.geo = g;
    this.mat = new THREE.MeshBasicMaterial({
      vertexColors: true, transparent: true, opacity: 0,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide
    });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false;
    this.count = 0;
    this.write = 0;
  }

  clear() {
    this.count = 0; this.write = 0;
    this.geo.setDrawRange(0, 0);
    this.col.fill(0);
    this.geo.attributes.color.needsUpdate = true;
  }

  /**
   * 写入一个采样点（pivot 局部坐标）。
   * hubY 是转轴中心的高度：ribbon 的宽度方向要沿"圆周的径向"，
   * 而径向必须相对转轴中心算，不能相对原点算。
   */
  push(x, y, z, hubY, r, g, b) {
    const k = this.write % this.n;
    const i = k * 6;
    const ry = y - hubY;
    const len = Math.hypot(x, ry) || 1;
    const nx = -ry / len, ny = x / len;                // 径向单位向量
    const inner = 0.0009, outer = -0.0009;
    const p = this.pos;
    p[i]     = x + nx * inner; p[i + 1] = y + ny * inner; p[i + 2] = z;
    p[i + 3] = x + nx * outer; p[i + 4] = y + ny * outer; p[i + 5] = z;
    const c = this.col;
    c[i] = c[i + 3] = r; c[i + 1] = c[i + 4] = g; c[i + 2] = c[i + 5] = b;
    this.write++;
    const cnt = Math.min(this.write, this.n);
    this.count = cnt;
    this.geo.setDrawRange(0, Math.max(0, (cnt - 1) * 6));
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
  }
}

/* ==========================================================================
 * 6. 竹知了模型
 * ========================================================================*/

function buildBambooCicada() {
  const root = new THREE.Group();
  const st = PHYS;

  const stickCv = bambooCanvas(512, 1024, 'light');
  const bladeCv = bambooCanvas(512, 256, 'dark');

  const stickMat = new THREE.MeshPhysicalMaterial({
    map: toColorTex(stickCv, 1, 2.4),
    bumpMap: (() => { const b = toBumpTex(stickCv, 1.1); b.repeat.set(1, 2.4); return b; })(),
    bumpScale: 0.6, roughness: 0.52, metalness: 0,
    clearcoat: 0.35, clearcoatRoughness: 0.55,
    sheen: 0.35, sheenRoughness: 0.8, sheenColor: new THREE.Color(0xbfe08a)
  });
  const bladeMat = new THREE.MeshPhysicalMaterial({
    map: toColorTex(bladeCv, 1, 1),
    bumpMap: toBumpTex(bladeCv, 0.8),
    bumpScale: 0.5, roughness: 0.44, metalness: 0,
    clearcoat: 0.4, clearcoatRoughness: 0.5,
    sheen: 0.4, sheenRoughness: 0.7, sheenColor: new THREE.Color(0xd8e8a0)
  });
  const pinMat = new THREE.MeshPhysicalMaterial({
    color: 0xc9a86a, roughness: 0.6, metalness: 0, clearcoat: 0.3
  });

  /* ---- 竹签：上细下粗 + 竹节起伏 ---- */
  const pts = [];
  const SEG = 14;
  for (let i = 0; i <= SEG; i++) {
    const t = i / SEG;                                  // 0 = 下, 1 = 上
    let r = lerp(st.stickBotR, st.stickTopR, Math.pow(t, 1.15));
    r *= 1 + 0.055 * Math.sin(t * Math.PI * 2 * 3.5);   // 竹节环状起伏
    pts.push(new THREE.Vector2(r, t * st.stickLen));
  }
  const stickGeo = new THREE.LatheGeometry(pts, 32);
  stickGeo.translate(0, -st.stickLen * 0.5, 0);
  const stick = new THREE.Mesh(stickGeo, stickMat);
  stick.castShadow = true; stick.receiveShadow = true;
  root.add(stick);

  /* ---- 竹钉（转轴）---- */
  const pinGeo = new THREE.CylinderGeometry(st.pinR, st.pinR, 0.0155, 14);
  pinGeo.rotateX(Math.PI / 2);
  const pin = new THREE.Mesh(pinGeo, pinMat);
  pin.position.y = st.stickLen * 0.5 - 0.001;
  pin.castShadow = true;
  root.add(pin);

  /* ---- 竹片：两片正交，形似「+」 ---- */
  const rotor = new THREE.Group();
  rotor.position.y = st.stickLen * 0.5 - 0.001;

  const bGeo = makeBladeGeometry(st.bladeSpan, st.bladeHalfW, st.bladeThick / 2);
  const bp = bGeo.attributes.position;
  for (let i = 0; i < bp.count; i++) {
    const x = bp.getX(i), y = bp.getY(i), z = bp.getZ(i);
    const t = clamp(Math.abs(x) / (st.bladeSpan * 0.5), 0, 1);
    const taper = 1 - 0.28 * Math.pow(t, 2.4);          // 端点削薄收窄
    bp.setY(i, y * taper);
    bp.setZ(i, z * taper);
  }
  bGeo.computeVertexNormals();

  const bladeA = new THREE.Mesh(bGeo, bladeMat);
  bladeA.castShadow = true;
  const bladeB = new THREE.Mesh(bGeo, bladeMat);
  /* 竹片长轴就是 X，只有绕 Z 转 90° 才能真正正交成「+」；
     绕 X 转只会把两片叠在同一条轴线上。 */
  bladeB.rotation.z = Math.PI / 2;
  bladeB.castShadow = true;
  rotor.add(bladeA, bladeB);

  const boss = new THREE.Mesh(
    new THREE.CylinderGeometry(0.0042, 0.0042, st.bladeThick * 1.35, 12), pinMat
  );
  rotor.add(boss);

  root.add(rotor);
  return { root, rotor, bladeA, bladeB, stickMat, bladeMat, pinMat };
}

/* ==========================================================================
 * 7. 音声引擎
 *    AudioWorklet 优先（Blob 加载，file:// 下也能用），失败则退回
 *    ScriptProcessorNode 跑同一份 DSP。
 * ========================================================================*/

const WORKLET_SRC = `/* === DSP-INLINE-BEGIN === */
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

class InlineBambooCicadaProcessor extends AudioWorkletProcessor {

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

registerProcessor('bamboo-cicada', InlineBambooCicadaProcessor);
/* === DSP-INLINE-END === */`;


const AudioEngine = {
  ctx: null, node: null, proc: null, useWorklet: false,
  dry: null, conv: null, wet: null, volGain: null,
  volume: 0.8, lastSent: 0, ready: false,
  ampApprox: 0, fsApprox: 0, fbpApprox: 0,

  /** 生成衰减噪声当混响脉冲响应（同样是合成的，没有音频文件） */
  makeIR(ctx, seconds, decay) {
    const sr = ctx.sampleRate;
    const n = Math.floor(sr * seconds);
    const buf = ctx.createBuffer(2, n, sr);
    for (let c = 0; c < 2; c++) {
      const d = buf.getChannelData(c);
      let lp = 0;
      for (let i = 0; i < n; i++) {
        const t = i / n;
        const w = Math.random() * 2 - 1;
        lp += (w - lp) * 0.34;
        d[i] = lp * Math.pow(1 - t, decay) * 0.9;
      }
    }
    return buf;
  },

  async init() {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) throw new Error('此浏览器不支持 Web Audio');
    const ctx = new AC({ latencyHint: 'interactive' });
    this.ctx = ctx;

    /* 合成器为了保住「哇」的动态而把内部电平归一化得很低
       （实测 1814rpm 时原始输出约 −20dBFS），所以这里要补一级增益。
       实测：MAKEUP 后 1814rpm 约 −13dBFS，全速峰值 <0.9。 */
    const MAKEUP = 3.5;
    const dry = ctx.createGain(); dry.gain.value = 0.88 * MAKEUP;
    const conv = ctx.createConvolver();
    conv.buffer = this.makeIR(ctx, 1.15, 2.6);
    const wet = ctx.createGain(); wet.gain.value = 0.16 * MAKEUP;
    const volGain = ctx.createGain(); volGain.gain.value = this.volume;
    const lim = ctx.createDynamicsCompressor();
    lim.threshold.value = -6; lim.knee.value = 6; lim.ratio.value = 8;
    lim.attack.value = 0.003; lim.release.value = 0.15;

    dry.connect(volGain);
    conv.connect(wet); wet.connect(volGain);
    volGain.connect(lim); lim.connect(ctx.destination);

    this.dry = dry; this.conv = conv; this.wet = wet; this.volGain = volGain;

    /* ---- 优先 AudioWorklet ----
       加载方式分两种，因为 file:// 下 blob: URL 会被浏览器拒绝
       （Not allowed to load local resource / CORS），而 data: URL 是同源的：
         · data: URL —— file:// 双击打开时用这个
         · blob: URL —— http(s) 下更省内存，作为后备
       data: URL 里的 # 必须转义成 %23，否则会被当成 fragment 截断。 */
    if (ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined' &&
        !/[?&]nw=1/.test(location.search)) {
      const isFile = location.protocol === 'file:';
      const url = isFile
        ? 'data:application/javascript;charset=utf-8,' +
          encodeURIComponent(WORKLET_SRC).replace(/#/g, '%23')
        : URL.createObjectURL(new Blob([WORKLET_SRC], { type: 'application/javascript' }));
      try {
        await Promise.race([
          ctx.audioWorklet.addModule(url),
          new Promise((_, rej) => setTimeout(() => rej(new Error('worklet timeout')), 5000))
        ]);
        const node = new AudioWorkletNode(ctx, 'bamboo-cicada', {
          numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2]
        });
        node.connect(dry);
        node.connect(conv);
        this.node = node;
        this.useWorklet = true;
      } catch (err) {
        console.warn('[竹知了] AudioWorklet 不可用，改用 ScriptProcessor：', err);
      } finally {
        if (!isFile) URL.revokeObjectURL(url);
      }
    }

    /* ---- 兜底：ScriptProcessorNode + 环境桩，跑的是同一份 DSP 代码 ---- */
    if (!this.node) {
      const create = ctx.createScriptProcessor || ctx.createJavaScriptNode;
      if (!create) throw new Error('浏览器既无 AudioWorklet 也无 ScriptProcessor');

      /* 造一个最小 AudioWorklet 环境，把内嵌 DSP 原样求值出来 */
      class StubProcessor {
        constructor() {
          this.port = {
            onmessage: null,
            postMessage() { /* 兜底模式下不需要回传 */ }
          };
        }
      }
      let Cls = null;
      try {
        // eslint-disable-next-line no-new-func
        const factory = new Function('AudioWorkletProcessor', 'registerProcessor',
          'sampleRate', WORKLET_SRC + '\nreturn InlineBambooCicadaProcessor;');
        Cls = factory(StubProcessor, () => {}, ctx.sampleRate);
      } catch (e) {
        console.warn('[竹知了] 兜底 DSP 求值失败：', e);
      }
      if (!Cls) throw new Error('无法初始化音频合成器');

      const proc = new Cls();
      const silent = new Float32Array(1024);
      const node = create.call(ctx, 1024, 0, 2);
      node.onaudioprocess = (e) => {
        const ob = e.outputBuffer;
        const ch0 = ob.getChannelData(0);
        const ch1 = ob.numberOfChannels > 1 ? ob.getChannelData(1) : null;
        proc.process([], [[ch0, ch1 || silent]]);
        if (!ch1) silent.fill(0);
      };
      node.connect(dry);
      node.connect(conv);
      // ScriptProcessor 必须接到 destination 才会被驱动，用静音支路避免二次发声
      const mute = ctx.createGain(); mute.gain.value = 0;
      node.connect(mute); mute.connect(ctx.destination);
      this.node = node;
      this.proc = proc;
      this.useWorklet = false;
    }

    this.ready = true;
    return ctx;
  },

  resume() { if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume(); },

  setVolume(v) {
    this.volume = clamp(v, 0, 1);
    if (this.volGain && this.ctx) {
      const t = this.ctx.currentTime;
      this.volGain.gain.cancelScheduledValues(t);
      this.volGain.gain.setTargetAtTime(this.volume, t, 0.05);
    }
  },

  /** 每帧把当前角速度推给 DSP（限流 ~60Hz） */
  update(omega, force) {
    if (!this.ready) return;
    const now = performance.now();
    if (!force && now - this.lastSent < 15) return;
    this.lastSent = now;
    if (this.useWorklet && this.node && this.node.port) {
      this.node.port.postMessage({ omega });
    } else if (this.proc) {
      this.proc.p.omega = omega;
    }
  }
};

/* ==========================================================================
 * 8. 摄像头手势（MediaPipe HandLandmarker）
 * ========================================================================*/

const Gesture = {
  on: false, ready: false, loading: false, err: '',
  hand: null, root: '', lastVideoTime: -1, presentedAt: 0,
  prevAngle: null, handW: 0.08, rate: 0, boost: 0, lostFor: 999, lastSeen: 0,
  lastBoost: 0, video: null, canvas: null, ctx2d: null, stream: null,

  async init() {
    if (this.ready) return true;
    if (this.loading) return false;
    this.loading = true;
    this.video = $('cam');
    this.canvas = $('camoverlay');
    this.ctx2d = this.canvas.getContext('2d');

    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('此环境禁用了摄像头（file:// 打开时浏览器会拦截）。请用 node tools/serve.mjs 起本地服务器再访问');
      }
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false
      });
      this.video.srcObject = this.stream;
      await this.video.play().catch(() => {});

      /* 优先用本地 vendor 里的 MediaPipe（如果有），否则回落到 CDN；
         手势是附加功能，拿不到也不该影响主游戏。 */
      const roots = [];
      try {
        const local = await fetch('./vendor/mediapipe/vision_bundle.mjs', { method: 'HEAD' });
        if (local.ok) roots.push('./vendor/mediapipe');
      } catch (e) { /* 没本地副本就算了 */ }
      roots.push('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14');
      roots.push('https://unpkg.com/@mediapipe/tasks-vision@0.10.14');

      let vision = null, lastErr = null;
      for (const r of roots) {
        try {
          const mod = /^https?:/.test(r)
            ? await import(/* @vite-ignore */ r + '/vision_bundle.mjs')
            : await import(/* @vite-ignore */ r + '/vision_bundle.mjs');
          if (mod && mod.FilesetResolver) { vision = mod; this.root = r; break; }
        } catch (e) { lastErr = e; vision = null; }
      }
      if (!vision) {
        throw new Error('手势模型需要联网下载（约 7MB）。' +
          '主游戏不受影响，可直接用鼠标/触屏画圈或摇一摇。');
      }

      const fileset = await vision.FilesetResolver.forVisionTasks(this.root + '/wasm');
      const opts = (delegate) => ({
        baseOptions: {
          modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/hand_landmarker/' +
                          'hand_landmarker/float16/1/hand_landmarker.task',
          delegate
        },
        runningMode: 'VIDEO', numHands: 1
      });
      try {
        this.hand = await vision.HandLandmarker.createFromOptions(fileset, opts('GPU'));
      } catch (e) {
        console.warn('[竹知了] GPU 委托失败，改用 CPU：', e);
        this.hand = await vision.HandLandmarker.createFromOptions(fileset, opts('CPU'));
      }

      this.ready = true;
      this.loading = false;
      $('camstatus').textContent = '把手掌放进画面里';
      return true;
    } catch (e) {
      this.loading = false;
      this.err = (e && e.message) || String(e);
      $('camwrap').classList.add('err');
      $('camstatus').textContent = '手势不可用：' + this.err.slice(0, 40);
      return false;
    }
  },

  stop() {
    this.on = false;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    $('camwrap').classList.remove('show');
    $('btn-gesture').classList.remove('on');
    $('mode-tag').textContent = '自由练习';
  },

  /** 每帧解析一次手部（摄像头约 30fps） */
  tick() {
    if (!this.on || !this.ready || !this.hand || !this.video) return;
    const v = this.video;
    if (v.readyState < 2) return;

    let res = null;
    try {
      if (v.currentTime !== this.lastVideoTime) {
        this.lastVideoTime = v.currentTime;
        res = this.hand.detectForVideo(v, performance.now());
      }
    } catch (e) { return; }

    const now = performance.now() / 1000;

    if (res && res.landmarks && res.landmarks.length) {
      const lm = res.landmarks[0];                 // 21 个关键点，归一化到 0..1
      this.lostFor = 0;
      this.lastSeen = now;

      /* 掌心 = 腕(0)、食指根(5)、小指根(17) 的重心；参考点是 5/17 的中点 */
      const cx = (lm[0].x + lm[5].x + lm[17].x) / 3;
      const cy = (lm[0].y + lm[5].y + lm[17].y) / 3;
      const mx = (lm[5].x + lm[17].x) / 2;
      const my = (lm[5].y + lm[17].y) / 2;
      const hw = Math.hypot(lm[5].x - lm[17].x, lm[5].y - lm[17].y) || 0.08;
      this.handW = hw;

      const vx = cx - mx;
      const vy = (cy - my) * ((v.videoHeight / v.videoWidth) || 1);
      const mag = Math.hypot(vx, vy) / hw;
      const ang = Math.atan2(vy, vx);

      if (mag > 0.25) {
        if (this.prevAngle == null) this.prevAngle = ang;
        let dA = ang - this.prevAngle;
        while (dA > Math.PI) dA -= Math.PI * 2;
        while (dA < -Math.PI) dA += Math.PI * 2;
        const dt = this.presentedAt ? Math.max(1 / 60, now - this.presentedAt) : 1 / 30;
        this.presentedAt = now;
        if (Math.abs(dA) < 0.9) {
          this.rate = damp(this.rate, clamp(dA / dt, -400, 400), 10, dt);
        }
        this.prevAngle = ang;
      } else {
        this.prevAngle = null;
        this.rate = damp(this.rate, 0, 7, 1 / 30);
      }

      /* 捏合 → 手动补一次角速度（带冷却） */
      const pinch = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / hw;
      if (pinch < 0.32 && now - this.lastBoost > 0.9) {
        this.lastBoost = now;
        this.boost = 1;
      }

      this.draw(lm);
    } else {
      this.lostFor = now - (this.lastSeen || now);
      if (this.lostFor > 0.35) {
        this.rate = damp(this.rate, 0, 5, 1 / 30);
        this.prevAngle = null;
      }
      this.draw(null);
    }

    const st = $('camstatus');
    st.textContent = this.lostFor > 0.6
      ? '把手掌放进画面里'
      : '搓动 ' + Math.abs(this.rate).toFixed(0) + ' rad/s';
  },

  draw(lm) {
    const c = this.ctx2d, W = this.canvas.width, H = this.canvas.height;
    c.clearRect(0, 0, W, H);
    if (!lm) return;
    const px = (i) => (1 - lm[i].x) * W;          // 视频是镜像显示的
    const py = (i) => lm[i].y * H;
    const links = [[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],[5,9],[9,10],[10,11],[11,12],
                   [9,13],[13,14],[14,15],[15,16],[13,17],[17,18],[18,19],[19,20],[0,17]];
    c.strokeStyle = 'rgba(140,240,200,.85)';
    c.lineWidth = 2;
    for (const [a, b] of links) {
      c.beginPath(); c.moveTo(px(a), py(a)); c.lineTo(px(b), py(b)); c.stroke();
    }
    c.fillStyle = 'rgba(255,215,154,.95)';
    for (let i = 0; i < lm.length; i++) {
      c.beginPath(); c.arc(px(i), py(i), i === 0 ? 4 : 2.4, 0, Math.PI * 2); c.fill();
    }
    const cx = (px(0) + px(5) + px(17)) / 3, cy = (py(0) + py(5) + py(17)) / 3;
    c.strokeStyle = 'rgba(255,180,90,.85)';
    c.lineWidth = 1.5;
    c.beginPath(); c.arc(cx, cy, 22, 0, Math.PI * 2); c.stroke();
    const rr = clamp(Math.abs(this.rate) / 40, 0, 1);
    c.strokeStyle = rr > 0.12 ? 'rgba(255,140,60,1)' : 'rgba(160,200,180,.7)';
    c.lineWidth = 3;
    c.beginPath(); c.arc(cx, cy, 22, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * rr); c.stroke();
  }
};

/* ==========================================================================
 * 9. 摇一摇
 * ========================================================================*/

const Shake = {
  on: false, last: null, energy: 0,
  handler: null,

  start() {
    if (this.on) return;
    this.handler = (e) => Shake.feed(e);
    const attach = () => {
      window.addEventListener('devicemotion', this.handler, { passive: true });
      this.on = true;
      $('btn-shake').classList.add('on');
    };
    const DM = window.DeviceMotionEvent;
    if (DM && typeof DM.requestPermission === 'function') {
      DM.requestPermission().then((s) => {
        if (s === 'granted') attach();
        else toast('未获得动作权限，摇一摇不可用');
      }).catch(() => toast('未获得动作权限，摇一摇不可用'));
    } else if (DM) {
      attach();
    } else {
      toast('此设备不支持动作传感器');
    }
  },

  stop() {
    if (this.handler) window.removeEventListener('devicemotion', this.handler);
    this.on = false;
    $('btn-shake').classList.remove('on');
  },

  feed(e) {
    const a = e.accelerationIncludingGravity;
    if (!a) return;
    const x = a.x || 0, y = a.y || 0, z = a.z || 0;
    const now = performance.now() / 1000;
    if (!Shake.last) { Shake.last = { x, y, z, t: now }; return; }
    const dt = Math.max(1 / 120, now - Shake.last.t);
    const dx = (x - Shake.last.x) / dt, dy = (y - Shake.last.y) / dt, dz = (z - Shake.last.z) / dt;
    Shake.last = { x, y, z, t: now };
    const j = Math.hypot(dx, dy, dz);
    if (j > 26) Shake.energy = Math.min(Shake.energy + (j - 26) * 0.02, 1.4);
  },

  /** 取出本帧可用能量并衰减 */
  consume(dt) {
    const e = this.energy;
    this.energy *= Math.pow(0.05, dt);
    return e;
  }
};

/* ==========================================================================
 * 10. 主程序
 * ========================================================================*/

const App = {
  renderer: null, scene: null, camera: null, controls: null, composer: null,
  bloom: null, useBloom: true, cicada: null, pivot: null, blurA: null, blurB: null,
  streaks: [], dust: null, dustMat: null, leaves: null,

  sim: { omega: 0, angle: 0, aero: 0, visc: 0, dryFric: 0, handTau: 0, source: 'none' },

  game: {
    score: 0, bestRpmRun: 0, singTime: 0, bestSing: 0, combo: 1, grace: 0,
    alltimeRpm: 0, alltimeSing: 0, medals: {}, dirty: false
  },

  input: {
    drag: { active: false, pointerId: -1, prevAng: null, prevT: 0, omega: 0, cx: 0, cy: 0, rect: null },
    touches: 0
  },

  clock: null, t: 0, running: false, fps: 60, gaugeScale: 3000,
  ui: { acc: 0, lastRpm: -1 },

  /* ---------------- 启动 ---------------- */
  async boot() {
    const canvas = $('scene');
    this.renderer = new THREE.WebGLRenderer({
      canvas, antialias: true, powerPreference: 'high-performance'
    });
    const dprCap = isTouch ? 1.75 : 2;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, dprCap));
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene = new THREE.Scene();
    this.scene.background = skyTexture();
    this.scene.fog = new THREE.FogExp2(0x1b2a1c, 0.5);

    this.camera = new THREE.PerspectiveCamera(42, 1, 0.01, 25);
    /* 相机要压得比较低：竹片是平躺着扫过一圈的，俯角一大
       旋转平面就被压成一条线，看不出转得多快。13 度左右最直观。 */
    this.camera.position.set(0.055, 0.105, 0.44);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.target.set(0, 0.004, 0);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.075;
    this.controls.enablePan = false;
    this.controls.minDistance = 0.22;
    this.controls.maxDistance = 0.90;
    this.controls.minPolarAngle = 0.35;
    this.controls.maxPolarAngle = Math.PI - 0.35;
    this.controls.autoRotate = true;
    this.controls.autoRotateSpeed = 0.34;

    // 左键留给「搓」，右键 / 双指给 OrbitControls
    this.controls.mouseButtons = {
      LEFT: null, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.ROTATE
    };
    this.controls.touches = { ONE: null, TWO: THREE.TOUCH.DOLLY_ROTATE };

    this.buildScene();

    /* 后期处理（泛光）。若设备/驱动不支持则直接退回普通渲染，
       绝不让后期链路把画面搞黑。 */
    try {
      /* 泛光链路用半浮点 RT，缺 EXT_color_buffer_float 时 FBO 不完整会黑屏 */
      if (!this.renderer.extensions.has('EXT_color_buffer_float')) {
        throw new Error('缺少 EXT_color_buffer_float，跳过泛光');
      }
      this.composer = new EffectComposer(this.renderer);
      this.composer.addPass(new RenderPass(this.scene, this.camera));
      this.bloom = new UnrealBloomPass(
        new THREE.Vector2(window.innerWidth, window.innerHeight), 0.42, 0.75, 0.82
      );
      this.composer.addPass(this.bloom);
    } catch (e) {
      console.warn('[竹知了] 后期处理不可用，改用直接渲染：', e);
      this.composer = null;
      this.bloom = null;
      this.useBloom = false;
    }

    /* 用生成的天空图烘一张环境贴图，让竹材的 clearcoat / sheen 有东西可反射。
       纯程序化，不需要任何 HDR 资源；失败也不影响主流程。 */
    try {
      if (typeof THREE.PMREMGenerator === 'function') {
        const pmrem = new THREE.PMREMGenerator(this.renderer);
        pmrem.compileEquirectangularShader();
        const envRT = pmrem.fromEquirectangular(this.scene.background);
        this.scene.environment = envRT.texture;
        this.envRT = envRT;
        pmrem.dispose();
      }
    } catch (e) {
      console.warn('[竹知了] 环境贴图生成失败（不影响运行）：', e);
    }

    this.clock = new THREE.Clock();
    this.setupGauge();
    this.loadRecords();      // 必须在 setupGauge 之后：徽章 DOM 那时才存在
    this.bindUI();
    this.gaugeScale = +$('maxrpm').value;
    this.onResize();
    /* OrbitControls 必须先在某一帧里跑过，相机位置才是最终值；
       等它落定后再把玩具摆成正对镜头的姿态。 */
    this.controls.update();
    this.faceCamera(true);
    this.camBaseX = this.camera.position.x;
    this.camBaseZ = this.camera.position.z;
    window.addEventListener('resize', () => this.onResize());
    window.addEventListener('orientationchange', () => setTimeout(() => this.onResize(), 220));
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) AudioEngine.update(0, true);
    });

    this.running = true;
    this.loop();
  },

  buildScene() {
    const S = this.scene;

    /* ---- 光照 ---- */
    S.add(new THREE.HemisphereLight(0xbfe6c8, 0x2a2a12, 0.85));
    const sun = new THREE.DirectionalLight(0xfff0c0, 3.1);
    sun.position.set(0.62, 0.9, 0.5);
    sun.castShadow = true;
    sun.shadow.mapSize.set(1024, 1024);
    sun.shadow.camera.near = 0.1;
    sun.shadow.camera.far = 3.2;
    const d = 0.42;
    sun.shadow.camera.left = -d; sun.shadow.camera.right = d;
    sun.shadow.camera.top = d; sun.shadow.camera.bottom = -d;
    /* 阴影只用来让竹签/竹片互相投影，范围收得很紧（±0.42m），
       这样 1024 的贴图分辨率足够，细节不糊。 */
    sun.shadow.bias = -0.0008;
    sun.shadow.normalBias = 0.004;
    S.add(sun);
    this.sun = sun;

    const rim = new THREE.DirectionalLight(0x7fd8a8, 0.75);
    rim.position.set(-0.6, 0.25, -0.55);
    S.add(rim);

    /* ---- 地面 ---- */
    const gcv = groundCanvas(1024);
    const gbump = toBumpTex(gcv, 0.7); gbump.repeat.set(5, 5);
    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(9, 9),
      new THREE.MeshStandardMaterial({
        map: toColorTex(gcv, 5, 5), bumpMap: gbump, bumpScale: 0.35, roughness: 0.95
      })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.083;
    /* 地面不收阴影：它带凹凸贴图，法线偏斜会让 normalBias 把采样点推歪，
       在远处拉出一道明显的黑带（自阴影伪影）。接地感交给接触阴影贴图。 */
    ground.receiveShadow = false;
    S.add(ground);

    /* 接触阴影：挂在 pivot 上，跟着玩具走；尺寸要贴合竹签（0.1m 左右）。
       太大就会在地面糊出一道看不懂的黑条。 */
    this.contact = new THREE.Mesh(
      new THREE.PlaneGeometry(0.105, 0.105),
      new THREE.MeshBasicMaterial({
        map: new THREE.CanvasTexture(blobShadowCanvas()),
        transparent: true, depthWrite: false, opacity: 0.8
      })
    );
    this.contact.rotation.x = -Math.PI / 2;

    /* ---- 竹知了 ---- */
    const built = buildBambooCicada();
    this.cicada = built;
    this.pivot = new THREE.Group();          // 承载进动抖动
    /* 关键姿态：竹片是绕着竹签轴"平躺"扫过一圈的。若把竹签竖直摆着，
       从任何角度都只能看到旋转平面的一条边，转速快慢完全读不出来。
       所以把整支玩具朝相机方向倒下去，让旋转平面正对镜头
       （先绕 Z 倒、再绕 Y 转向相机方位，所以顺序必须是 YXZ）。 */
    this.tilt = new THREE.Group();
    this.tilt.rotation.order = 'YXZ';   // R = Ry * Rx * Rz
    this.tilt.add(built.root);
    this.pivot.add(this.tilt);
    if (this.contact) {
      this.contact.position.y = -0.083 + 0.0015;   // 略高于地面，避免 z-fighting
      this.pivot.add(this.contact);
    }
    S.add(this.pivot);

    /* ---- 运动模糊层 ---- */
    this.blurA = new BladeMotionBlur();
    this.blurB = new BladeMotionBlur();
    this.blurB.shadeMat.uniforms.uBlade.value = 1;   // B 层负责 +Y 那片竹片
    /* 两片竹片各一层；薄带就在竹片位置上，转子的旋转由 uStart 表达 */
    this.blurA.shadeQuad.renderOrder = 2;
    this.blurB.shadeQuad.renderOrder = 3;
    this.pivot.add(this.blurA.shadeQuad);
    this.pivot.add(this.blurB.shadeQuad);

    /* ---- 残影弧光：挂在 pivot 上，跟着竹知了一起抖 ---- */
    for (let i = 0; i < 4; i++) {
      const s = new BladeStreak(72);
      this.pivot.add(s.mesh);
      this.streaks.push(s);
    }

    this.buildDust();
    this.buildGrove();
  },

  buildDust() {
    const N = isTouch ? 260 : 520;
    const pos = new Float32Array(N * 3);
    const sz = new Float32Array(N);
    const ph = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      pos[i * 3] = (Math.random() - 0.5) * 1.1;
      pos[i * 3 + 1] = (Math.random() - 0.25) * 0.65;
      pos[i * 3 + 2] = (Math.random() - 0.5) * 1.1;
      sz[i] = 0.0018 + Math.random() * 0.006;
      ph[i] = Math.random() * Math.PI * 2;
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('aSize', new THREE.BufferAttribute(sz, 1));
    g.setAttribute('aPhase', new THREE.BufferAttribute(ph, 1));

    if (!TEX.dust) TEX.dust = new THREE.CanvasTexture(dustSpriteCanvas());

    this.dustMat = new THREE.ShaderMaterial({
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      uniforms: {
        uMap: { value: TEX.dust },
        uScale: { value: window.innerHeight * 0.5 },
        uTime: { value: 0 },
        uSpin: { value: 0 }
      },
      vertexShader: `
        attribute float aSize;
        attribute float aPhase;
        uniform float uScale;
        uniform float uTime;
        uniform float uSpin;
        varying float vFade;
        void main(){
          vec3 p = position;
          float r = length(p.xz);
          // 竹片搅起的空气把浮尘往外、往上推
          float swirl = uSpin * 0.06 / (0.05 + r * 1.6);
          float c = cos(swirl), s = sin(swirl);
          p.xz = mat2(c, -s, s, c) * p.xz;
          p.y += sin(uTime * 0.5 + aPhase) * 0.02 + uSpin * 0.004 * exp(-r * 4.0);
          p.x += sin(uTime * 0.7 + aPhase * 1.7) * 0.012;
          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          gl_Position = projectionMatrix * mv;
          gl_PointSize = aSize * uScale / max(0.0001, -mv.z);
          vFade = 1.0 - smoothstep(0.15, 0.9, r);
        }`,
      fragmentShader: `
        uniform sampler2D uMap;
        varying float vFade;
        void main(){
          vec4 c = texture2D(uMap, gl_PointCoord);
          gl_FragColor = vec4(c.rgb, c.a * vFade * 0.5);
        }`
    });
    const pts = new THREE.Points(g, this.dustMat);
    pts.frustumCulled = false;
    this.scene.add(pts);
    this.dust = pts;
  },

  buildGrove() {
    const leafGeo = makeLeafGeometry(0.085, 0.02);
    const leafMat = new THREE.MeshStandardMaterial({
      color: 0x6d8f3a, roughness: 0.62, metalness: 0,
      side: THREE.DoubleSide, transparent: true, opacity: 0.96
    });
    const stalkMat = new THREE.MeshStandardMaterial({
      map: toColorTex(bambooCanvas(128, 512, 'dark'), 1, 3), roughness: 0.6
    });
    const grove = new THREE.Group();
    const rnd = Math.random;
    this.leaves = [];
    for (let i = 0; i < 14; i++) {
      const h = 2.2 + rnd() * 2.4;
      const r = 0.016 + rnd() * 0.016;
      const s = new THREE.Mesh(new THREE.CylinderGeometry(r * 0.72, r, h, 8), stalkMat);
      const ang = rnd() * Math.PI * 2;
      const dist = 0.95 + rnd() * 1.5;
      s.position.set(Math.cos(ang) * dist, h / 2 - 0.1, Math.sin(ang) * dist);
      s.rotation.z = (rnd() - 0.5) * 0.09;
      grove.add(s);
      for (let k = 0; k < 9; k++) {
        const lf = new THREE.Mesh(leafGeo, leafMat);
        lf.position.set(
          s.position.x + (rnd() - 0.5) * 0.42,
          0.75 + rnd() * 1.5,
          s.position.z + (rnd() - 0.5) * 0.42
        );
        lf.rotation.set(rnd() * 1.2 - 0.6, rnd() * 6.28, rnd() * 1.2 - 0.6);
        lf.userData.ph = rnd() * 6.28;
        lf.userData.base = lf.rotation.z;
        grove.add(lf);
        this.leaves.push(lf);
      }
    }
    this.scene.add(grove);
  },

  /* ---------------- 仪表盘 ---------------- */
  setupGauge() {
    const A0 = 140, A1 = 400;                 // 从左下扫到右下
    const CX = 100, CY = 118, R = 76;
    const pol = (deg, r) => {
      const a = (deg * Math.PI) / 180;
      return [CX + r * Math.cos(a), CY + r * Math.sin(a)];
    };
    const [sx, sy] = pol(A0, R), [ex, ey] = pol(A1, R);
    const span = A1 - A0;
    const path = 'M ' + sx.toFixed(2) + ' ' + sy.toFixed(2) +
      ' A ' + R + ' ' + R + ' 0 ' + (span > 180 ? 1 : 0) + ' 1 ' +
      ex.toFixed(2) + ' ' + ey.toFixed(2);

    const arc = $('gauge-arc');
    arc.setAttribute('d', path);
    $('gauge-track').setAttribute('d', path);
    const L = arc.getTotalLength();
    arc.style.strokeDasharray = L;
    arc.style.strokeDashoffset = L;
    this.gauge = { L, A0, A1, arc };      // arc 必须存进来：updateHUD 每帧要用

    let html = '';
    for (let i = 0; i <= 30; i++) {
      const deg = A0 + (span * i) / 30;
      const major = i % 5 === 0;
      const r1 = major ? R - 12 : R - 7;
      const [x1, y1] = pol(deg, r1), [x2, y2] = pol(deg, R - 1.5);
      html += '<line class="tick' + (major ? ' major' : '') + '" x1="' + x1.toFixed(1) +
        '" y1="' + y1.toFixed(1) + '" x2="' + x2.toFixed(1) + '" y2="' + y2.toFixed(1) + '"/>';
    }
    $('gauge-ticks').innerHTML = html;

    $('achv').innerHTML = MEDALS.map((m) =>
      '<span class="medal" id="medal-' + m.id + '" title="' + m.rpm + ' rpm">' + m.name + '</span>'
    ).join('');
  },

  /* ---------------- 记录 ---------------- */
  loadRecords() {
    let d = {};
    try { d = JSON.parse(localStorage.getItem(LS_KEY) || '{}') || {}; } catch (e) { d = {}; }
    const g = this.game;
    g.alltimeRpm = +d.alltimeRpm || 0;
    g.alltimeSing = +d.alltimeSing || 0;
    g.medals = d.medals || {};
    $('alltime-rpm').innerHTML = Math.round(g.alltimeRpm) + '<small>rpm</small>';
    $('best-sing').innerHTML = g.alltimeSing.toFixed(1) + '<small>s</small>';
    for (const m of MEDALS) {
      if (g.medals[m.id]) {
        const el = $('medal-' + m.id);
        if (el) el.classList.add('got');
      }
    }
  },

  saveRecords() {
    const g = this.game;
    try {
      localStorage.setItem(LS_KEY, JSON.stringify({
        alltimeRpm: g.alltimeRpm, alltimeSing: g.alltimeSing, medals: g.medals
      }));
    } catch (e) {}
  },

  /* ---------------- UI ---------------- */
  bindUI() {
    const self = this;

    $('vol').addEventListener('input', (e) => {
      const v = +e.target.value / 100;
      AudioEngine.setVolume(v);
      $('btn-mute').textContent = v <= 0.001 ? '🔇' : (v < 0.5 ? '🔉' : '🔊');
    });
    $('maxrpm').addEventListener('input', () => { self.gaugeScale = +$('maxrpm').value; });

    $('btn-mute').addEventListener('click', () => {
      const cur = +$('vol').value;
      if (cur > 0) { self.lastVol = cur; $('vol').value = 0; }
      else { $('vol').value = self.lastVol || 80; }
      $('vol').dispatchEvent(new Event('input'));
    });

    $('btn-reset').addEventListener('click', () => {
      self.sim.omega = 0; self.sim.angle = 0;
      self.game.score = 0; self.game.bestRpmRun = 0;
      self.game.singTime = 0; self.game.combo = 1; self.game.grace = 0;
      for (const s of self.streaks) s.clear();
      toast('已复位');
    });

    $('btn-record').addEventListener('click', () => {
      const g = self.game;
      g.alltimeRpm = 0; g.alltimeSing = 0; g.medals = {};
      self.saveRecords();
      $('alltime-rpm').innerHTML = '0<small>rpm</small>';
      $('best-sing').innerHTML = '0.0<small>s</small>';
      for (const m of MEDALS) {
        const el = $('medal-' + m.id);
        if (el) el.classList.remove('got');
      }
      toast('历史记录已清空');
    });

    $('btn-view').addEventListener('click', () => self.cycleView());
    $('btn-gesture').addEventListener('click', () => self.toggleGesture());
    /* 摄像头授权也要求用户手势，先发起再等音频初始化 */
    $('btn-quick-gesture').addEventListener('click', () => {
      self.toggleGesture(true);
      self.start();
    });
    $('btn-shake').addEventListener('click', () => {
      if (Shake.on) { Shake.stop(); toast('摇一摇已关闭'); }
      else { Shake.start(); toast('摇一摇已开启：晃动手机给竹片加速'); }
    });
    /* iOS 的 DeviceMotionEvent.requestPermission() 必须在用户手势的
       同一个任务里调用；start() 里 await 音频初始化会把手势令牌耗掉。 */
    $('btn-quick-shake').addEventListener('click', () => {
      Shake.start();
      self.start();
    });
    $('startbtn').addEventListener('click', () => self.start());

    /* ---- 搓动输入 ---- */
    const cv = $('scene');
    cv.addEventListener('pointerdown', (e) => self.pointerDown(e));
    window.addEventListener('pointermove', (e) => self.pointerMove(e));
    window.addEventListener('pointerup', (e) => self.pointerUp(e));
    window.addEventListener('pointercancel', (e) => self.pointerUp(e));
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    cv.addEventListener('touchstart', (e) => {
      self.input.touches = e.touches.length;
      if (e.touches.length >= 2) self.endDrag();
    }, { passive: true });
    cv.addEventListener('touchend', (e) => { self.input.touches = e.touches.length; }, { passive: true });

    window.addEventListener('keydown', (e) => {
      if (e.code === 'Space') {
        e.preventDefault();
        self.sim.omega = Math.min(self.sim.omega + 55, PHYS.maxOmega);
        toast('＋角速度');
      }
    });
  },

  pointerDown(e) {
    if (this.input.touches >= 2) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target && e.target.closest && e.target.closest('.card, #camwrap, #overlay')) return;
    const cv = $('scene');
    const r = cv.getBoundingClientRect();
    const d = this.input.drag;
    d.active = true;
    d.pointerId = e.pointerId;
    d.rect = r;
    d.cx = r.left + r.width / 2;
    d.cy = r.top + r.height / 2;
    d.prevAng = Math.atan2(e.clientY - d.cy, e.clientX - d.cx);
    d.prevT = performance.now() / 1000;
    d.omega = 0;
    cv.classList.add('grabbing');
    this.controls.autoRotate = false;
    this.sim.source = 'pointer';
    $('mode-tag').textContent = '手搓中';
    try { cv.setPointerCapture(e.pointerId); } catch (err) {}
  },

  pointerMove(e) {
    const d = this.input.drag;
    if (!d.active || e.pointerId !== d.pointerId) return;
    const now = performance.now() / 1000;
    const dt = clamp(now - d.prevT, 0.004, 0.08);
    const ang = Math.atan2(e.clientY - d.cy, e.clientX - d.cx);
    let dA = ang - d.prevAng;
    while (dA > Math.PI) dA -= Math.PI * 2;
    while (dA < -Math.PI) dA += Math.PI * 2;
    const r = d.rect || $('scene').getBoundingClientRect();
    const dist = Math.hypot(e.clientX - d.cx, e.clientY - d.cy);
    const norm = clamp(dist / (Math.min(r.width, r.height) * 0.5), 0, 1.2);
    /* 半径越大、扫过同样角度时线速度越高 → 搓得越猛。
       GAIN 把"手的角速度"换算成竹片的目标角速度（30rad/s 的快速画圈 ≈ 1700rpm）。
       τ=55ms 的平滑让手感跟手又不抖。 */
    const GAIN = 6.0;
    d.omega = damp(d.omega, clamp((dA / dt) * (0.35 + norm) * GAIN, -270, 270), 18, dt);
    d.prevAng = ang;
    d.prevT = now;
  },

  pointerUp(e) {
    const d = this.input.drag;
    if (!d.active) return;
    if (e && e.pointerId !== undefined && e.pointerId !== d.pointerId) return;
    this.endDrag();
  },

  endDrag() {
    const d = this.input.drag;
    if (!d.active) return;
    d.active = false;
    d.prevAng = null;
    $('scene').classList.remove('grabbing');
    this.sim.source = 'none';
  },

  async toggleGesture(force) {
    if (Gesture.on && !force) {
      Gesture.stop();
      toast('手势模式已关闭');
      return;
    }
    $('camwrap').classList.add('show');
    $('camstatus').textContent = '手势识别启动中…（首次需下载模型）';
    const ok = await Gesture.init();
    if (ok) {
      Gesture.on = true;
      this.sim.source = 'gesture';
      $('btn-gesture').classList.add('on');
      $('mode-tag').textContent = '手势隔空搓';
      toast('把手掌放进画面，画圈搓动');
    } else {
      toast('手势不可用：' + (Gesture.err || '未知原因'));
    }
  },

  /**
   * 把玩具摆成"旋转平面正对相机"的姿态，并落到地面上。
   * 相机方位变了就重新摆一次，保证任何时候都能看清竹片在转。
   * 原理：竹签轴 +Y 转到相机方向 —— 绕 Z 倒 (90° − 仰角)，再绕 Y 转到相机方位。
   */
  faceCamera(instant) {
    const cam = this.camera;
    const dir = new THREE.Vector3().subVectors(cam.position, this.pivot.position);
    const horiz = Math.hypot(dir.x, dir.z) || 1e-4;
    const elev = Math.atan2(dir.y, horiz);          // 相机仰角
    const azim = Math.atan2(dir.x, dir.z);          // 相机方位角

    const fromX = this.tilt.rotation.x;
    const fromY = this.tilt.rotation.y;
    /* 竹签轴初始是 +Y。绕 X 转一下把它压向相机、再绕 Y 转到相机方位角。
       完全正对镜头（偏角 0）时旋转平面是正圆、最好读，但竹签会被压缩成
       一个点，看不出这是支"竹签"。留 25° 偏角：平面收缩到 0.91（仍然很圆），
       签身也能展开 0.42。这个折中值就是 readability 的关键。 */
    const AXIS_OFFSET = 25 * Math.PI / 180;
    const toX = Math.PI * 0.5 - elev - AXIS_OFFSET;
    const toY = azim;

    /* 倾斜之后竹签尾端会离开原点，把整体下沉让尾巴贴住地面 */
    const st = PHYS;
    const baseAfterTilt = -st.stickLen * 0.5 * Math.cos(toX);
    const groundY = -0.083;

    const py = groundY - baseAfterTilt + 0.004;
    if (instant || this.camAnim) {
      this.tilt.rotation.x = toX;
      this.tilt.rotation.y = toY;
      this.pivot.position.y = py;
    } else {
      this.tiltTarget = { x: toX, y: toY, py, t: 0 };
      this.tiltFrom = { x: fromX, y: fromY, py: this.pivot.position.y };
    }
    this.tiltHome = { x: toX, y: toY, py };
  },

  cycleView() {
    this.viewIdx = ((this.viewIdx || 0) + 1) % 4;
    const target = [
      [0.055, 0.105, 0.44],     // 标准：正对旋转平面
      [0.02, 0.10, 0.26],       // 贴近看竹片怎么切风
      [0.10, 0.34, 0.34],       // 俯视：看十字结构
      [-0.32, 0.14, 0.30]       // 侧后方
    ][this.viewIdx];
    this.camAnim = { from: this.camera.position.clone(), to: new THREE.Vector3(...target), t: 0 };
    this.controls.autoRotate = false;
    toast('视角 ' + (this.viewIdx + 1) + '/4');
  },

  start() {
    if (!this.bootFailed) $('overlay').classList.add('gone');
    /* iOS 只在用户手势的同步任务里允许解锁音频，所以先摸一下已存在的 ctx */
    if (AudioEngine.ctx) {
      const pr = AudioEngine.ctx.resume();
      if (pr && pr.catch) pr.catch(() => {});
    }
    if (!AudioEngine.ready) {
      AudioEngine.init().then(() => {
        AudioEngine.setVolume(+$('vol').value / 100);
        AudioEngine.resume();
        $('bootmsg').textContent = '音频引擎：' +
          (AudioEngine.useWorklet ? 'AudioWorklet 实时合成' : 'ScriptProcessor 实时合成');
      }).catch((e) => {
        $('bootmsg').textContent = '音频初始化失败：' + e.message;
        $('bootmsg').className = 'err';
        toast('音频初始化失败：' + e.message);
      });
    } else {
      AudioEngine.resume();
    }
    setTimeout(() => {
      toast(isTouch ? '用一根手指在屏幕上快速画圈搓动' : '按住画面快速画圈搓动（右键转视角）');
    }, 420);
    this.controls.autoRotate = true;
  },

  /* ---------------- 物理 ---------------- */
  step(dt) {
    const s = this.sim;
    const st = PHYS;

    /* 1) 搓动输入 → 目标角速度
       注意死区：手/指针几乎不动时不能算"在搓"，否则手力矩会把竹片
       硬拖向 0，变成松手反而立刻刹车。 */
    let target = 0, active = false, src = 'none';
    if (this.input.drag.active) {
      target = this.input.drag.omega;
      active = Math.abs(target) > 0.8;
      src = 'pointer';
    } else if (Gesture.on && Gesture.ready) {
      target = Gesture.rate * 2.6;
      active = Math.abs(Gesture.rate) > 3.0;
      src = 'gesture';
      if (Gesture.boost) {
        Gesture.boost = 0;
        s.omega = Math.min(s.omega + 45, st.maxOmega);
        flash(0.4);
      }
    }
    if (!active) target = 0;
    if (Shake.on) {
      const e = Shake.consume(dt);
      if (e > 0.02) {
        s.omega = Math.min(s.omega + e * 90, st.maxOmega);
        active = true; src = 'shake';
      }
    }
    s.handActive = active;
    s.source = src;

    /* 2) 手的力矩：把竹片拖向手的速度，搓慢了会感到阻力 */
    s.handTau = active ? st.hand.k * (target - s.omega) : 0;

    /* 3) 空气阻力矩：T = ½ρ·CdA·R·ω² —— 主要来自竹片棱边的涡流脱落 */
    s.aero = st.Cquad * s.omega * Math.abs(s.omega);

    /* 4) 轴孔粘性摩擦 + 干摩擦/静摩擦
         真实竹签在孔里越慢越「涩」：静摩擦大于动摩擦。松手后不是拖着慢慢磨，
         而是先靠气动阻力迅速掉转，最后几转被静摩擦一下咬住。 */
    const sgn = s.omega > 0 ? 1 : (s.omega < 0 ? -1 : 0);
    const wAbs = Math.abs(s.omega);
    /* 低于 stictionRampW 时静摩擦按线性迅速增大 */
    const ramp = wAbs < st.stictionRampW
      ? 1 + (st.stictionRampW - wAbs) * st.stictionRampK : 1;
    s.dryFric = (st.tauConst * ramp * sgn) / (1 + wAbs * st.stictionGain);
    s.visc = st.Clin * s.omega;

    /* 5) 积分：α = (手力矩 + 粘性阻力) − 气动阻力 − 干摩擦 */
    const alpha = s.handTau - s.visc - s.aero - s.dryFric;
    s.omega += alpha * dt;
    if (sgn !== 0 && s.omega * sgn < 0) s.omega = 0;         // 干摩擦不会让它反转

    /* 静摩擦捕获：几乎不动时静摩擦把轴"咬住"，直接归零（不会无限磨蹭） */
    if (!active && Math.abs(s.omega) < st.stictionOmega) s.omega = 0;
    s.omega = clamp(s.omega, -st.maxOmega, st.maxOmega);

    /* 6) 角度积分 + 精度保护（每 2π 归零，同步补偿网格旋转） */
    const dAng = s.omega * dt;
    s.angle += dAng;
    if (s.angle > Math.PI * 2 || s.angle < -Math.PI * 2) {
      const k = Math.floor(s.angle / (Math.PI * 2));
      s.angle -= k * Math.PI * 2;
      this.cicada.rotor.rotation.z -= k * Math.PI * 2;
    }
    this.cicada.rotor.rotation.z += dAng;

    /* 7) 进动抖动：两片竹片不可能绝对配平，离心力 ∝ ω² */
    const spin = s.omega / st.maxOmega;
    const wob = spin * spin * 0.02;
    this.pivot.rotation.z = Math.sin(s.angle) * wob;
    this.pivot.rotation.x = Math.cos(s.angle) * wob * 0.72;
    this.pivot.position.x = Math.sin(s.angle) * wob * 0.055;

    return spin;
  },

  /* ---------------- 渲染 ---------------- */
  render(dt) {
    const s = this.sim;
    const built = this.cicada;
    const spin = this.step(dt);
    const absOmega = Math.abs(s.omega);

    /* ---- 运动模糊 ---- */
    const sweep = s.omega * dt;
    const cover = clamp((absOmega - 3) / 26, 0, 1);
    const needBlur = cover > 0.02;
    const startA = built.rotor.rotation.z;
    const perp = startA + Math.PI * 0.5;

    built.bladeA.visible = true;
    built.bladeB.visible = true;
    this.blurA.shadeQuad.visible = needBlur;
    this.blurB.shadeQuad.visible = needBlur;

    if (needBlur) {
      const sharp = clamp(1 - cover * 1.35, 0, 1);
      for (const blur of [this.blurA, this.blurB]) {
        const u = blur.shadeMat.uniforms;
        u.uStart.value = startA;
        u.uSweep.value = sweep;
        u.uPerp.value = perp;
        u.uSharp.value = sharp;
        u.uCover.value = cover;
      }
      const hide = cover > 0.55;
      built.bladeA.visible = !hide;
      built.bladeB.visible = !hide;
    }

    /* ---- 残影弧光 ---- */
    const trailOn = absOmega > 10;
    const intensity = clamp((absOmega - 10) / 90, 0, 1);
    for (const st of this.streaks) {
      st.mat.opacity = trailOn ? 0.55 : 0;
    }
    if (trailOn) this.updateStreaks(intensity);
    else if (this.streaks[0].count) for (const st of this.streaks) st.clear();

    /* ---- 粒子 ---- */
    if (this.dustMat) {
      const u = this.dustMat.uniforms;
      u.uTime.value = this.t;
      u.uSpin.value = damp(u.uSpin.value, absOmega, 6, dt);
      u.uScale.value = window.innerHeight * this.renderer.getPixelRatio() * 0.5;
    }

    /* ---- 竹叶摆动（转速越快风越大） ---- */
    if (this.leaves) {
      const w = 1 + absOmega * 0.012;
      for (let i = 0; i < this.leaves.length; i += 3) {
        const lf = this.leaves[i];
        lf.rotation.z = lf.userData.base + Math.sin(this.t * 1.1 * w + lf.userData.ph) * 0.09 * w;
      }
    }

    /* ---- 玩具姿态跟随相机（平滑过渡）---- */
    if (this.tiltTarget && this.tiltFrom) {
      const tt = this.tiltTarget, tf = this.tiltFrom;
      tt.t = Math.min(1, tt.t + dt * 1.4);
      const e = 1 - Math.pow(1 - tt.t, 3);
      this.tilt.rotation.x = tf.x + (tt.x - tf.x) * e;
      this.tilt.rotation.y = tf.y + (tt.y - tf.y) * e;
      this.pivot.position.y = tf.py + (tt.py - tf.py) * e;
      if (tt.t >= 1) { this.tiltTarget = null; this.tiltFrom = null; }
    } else if (this.tiltHome && !this.camAnim) {
      /* 只是轻微跟随相机的自动旋转，不需要每帧重算，
         但用户手动转视角后要重新摆正 */
      const dx = Math.abs(this.camera.position.x - this.camBaseX);
      const dz = Math.abs(this.camera.position.z - this.camBaseZ);
      if (dx > 0.06 || dz > 0.06) this.faceCamera(false);
    }

    /* ---- 相机 ---- */
    if (this.camAnim) {
      const a = this.camAnim;
      a.t = Math.min(1, a.t + dt * 1.6);
      const e = 1 - Math.pow(1 - a.t, 3);
      this.camera.position.lerpVectors(a.from, a.to, e);
      if (a.t >= 1) this.camAnim = null;
    }
    this.controls.update();

    /* ---- 泛光 / 暗角 ---- */
    if (this.bloom) {
      this.bloom.strength = 0.32 + spin * 0.85;
      this.bloom.radius = 0.6 + spin * 0.5;
    }
    $('fx-vignette').style.opacity = (0.42 + spin * 0.34).toFixed(3);

    /* ---- 主渲染 ---- */
    if (this.useBloom && this.composer) this.composer.render();
    else this.renderer.render(this.scene, this.camera);

    /* ---- 角速度直接驱动合成器 ---- */
    AudioEngine.update(absOmega);
  },

  /** 竹片端点扫过的弧光 */
  updateStreaks(intensity) {
    const built = this.cicada;
    const L = PHYS.bladeR;
    const y = built.rotor.position.y;
    const rot = built.rotor.rotation.z;
    /* 转子绕 Z 轴转，所以端点轨迹落在 XY 平面：
       A 片两端在 ±X，B 片两端在 ±Y（B 片绕 Z 转了 90°）。 */
    const dirs = [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5];
    const col = [
      [1.00, 0.92, 0.72],
      [0.72, 1.00, 0.86],
      [1.00, 0.86, 0.62],
      [0.66, 0.96, 1.00]
    ];
    for (let i = 0; i < 4; i++) {
      const a = rot + dirs[i];
      const c = col[i];
      const k = 0.35 + intensity * 0.65;
      /* (x, y + sin) 落在旋转平面内，z = 0；hubY 用于算 ribbon 的径向法线 */
      this.streaks[i].push(Math.cos(a) * L, y + Math.sin(a) * L, 0,
                           y, c[0] * k, c[1] * k, c[2] * k);
    }
  },

  /* ---------------- 玩法计分 ---------------- */
  updateGame(dt) {
    const g = this.game;
    const rpm = (Math.abs(this.sim.omega) * 60) / (Math.PI * 2);
    const amp = AudioEngine.ampApprox;

    if (rpm > g.bestRpmRun) g.bestRpmRun = rpm;

    /* 鸣叫判定：转速 + 声压双阈值 */
    const singing = rpm >= GAME.singRpm && amp >= GAME.singAmp;
    if (singing) {
      g.grace = 0;
      g.singTime += dt;
      g.combo = clamp(1 + g.singTime * 0.22 + g.bestRpmRun / 20000, 1, 8);
      g.score += dt * GAME.scoreRate * (rpm / 1200) * g.combo * 0.5;
      if (g.singTime > g.bestSing) g.bestSing = g.singTime;
      $('singing').classList.add('active');
    } else {
      g.grace += dt;
      if (g.grace > GAME.grace) {
        if (g.singTime > 0.8) toast('鸣叫中断：' + g.singTime.toFixed(1) + ' 秒');
        g.singTime = 0;
        g.combo = 1;
      }
      $('singing').classList.remove('active');
    }

    /* 历史记录 */
    if (rpm > g.alltimeRpm + 1) {
      g.alltimeRpm = rpm;
      $('alltime-rpm').innerHTML = Math.round(rpm) + '<small>rpm</small>';
      if (this.t - (this.recordCool || -99) > 4) {
        this.recordCool = this.t;
        showRecord('新纪录 · 最高转速 ' + Math.round(rpm) + ' rpm');
      }
      g.dirty = true;
    }
    if (g.bestSing > g.alltimeSing + 0.05) {
      g.alltimeSing = g.bestSing;
      $('best-sing').innerHTML = g.bestSing.toFixed(1) + '<small>s</small>';
      g.dirty = true;
    }

    /* 成就 */
    for (const m of MEDALS) {
      if (!g.medals[m.id] && rpm >= m.rpm) {
        g.medals[m.id] = 1;
        const el = $('medal-' + m.id);
        if (el) el.classList.add('got');
        showRecord('解锁 · ' + m.name + '（' + m.rpm + ' rpm）');
        flash(0.55);
        /* 震动反馈：有的环境（比如 file:// 页面、还没点过页面）会被拦下并
           在控制台刷警告，所以包一层，失败就算了。 */
        try { if (navigator.vibrate) navigator.vibrate([18, 40, 18]); } catch (e) {}
        g.dirty = true;
      }
    }

    if (g.dirty && this.t - (this.lastSave || -99) > 2) {
      this.lastSave = this.t;
      g.dirty = false;
      this.saveRecords();
    }

    $('quest-goal').textContent = Math.max(GAME.targetSing, g.alltimeSing + 1).toFixed(1);
  },

  updateHUD(dt) {
    const s = this.sim, g = this.game;
    const omega = Math.abs(s.omega);
    const rpm = (omega * 60) / (Math.PI * 2);

    this.ui.acc += dt;
    if (this.ui.acc < 0.05 && Math.abs(rpm - this.ui.lastRpm) < 12) return;
    this.ui.acc = 0;
    this.ui.lastRpm = rpm;

    /* 转速表 */
    const scale = this.gaugeScale || 3000;
    const frac = clamp(rpm / scale, 0, 1);
    if (this.gauge) {
      this.gauge.arc.style.strokeDashoffset = (this.gauge.L * (1 - frac)).toFixed(1);
      const deg = this.gauge.A0 + (this.gauge.A1 - this.gauge.A0) * frac;
      $('needle-rot').setAttribute('transform', 'rotate(' + deg.toFixed(1) + ' 100 118)');
    }
    $('rpm-big').textContent = Math.round(rpm);
    $('rpm-big').classList.toggle('rec', rpm >= g.alltimeRpm - 1 && rpm > 50);
    $('rps').textContent = (omega / (Math.PI * 2)).toFixed(1);

    const U = omega * PHYS.bladeR;
    $('tip-val').textContent = U.toFixed(2);
    $('bar-tip').style.width = clamp(U / 12, 0, 1) * 100 + '%';

    const amp = AudioEngine.ampApprox;
    $('amp-val').textContent = Math.min(100, Math.round(amp * 100));
    $('bar-amp').style.width = clamp(amp * 100, 0, 100) + '%';

    $('hz-val').textContent = Math.round(AudioEngine.fbpApprox) + '/' +
                              Math.round(AudioEngine.fsApprox);
    $('bar-hz').style.width = clamp(AudioEngine.fsApprox / 2600, 0, 1) * 100 + '%';

    $('score').textContent = Math.round(g.score);
    $('best-rpm').innerHTML = Math.round(g.bestRpmRun) + '<small>rpm</small>';
    $('sing-time').innerHTML = g.singTime.toFixed(1) + '<small>秒</small>';
    $('combo').textContent = '×' + g.combo.toFixed(1);
    $('mode-tag').textContent = s.source === 'gesture' ? '手势隔空搓'
      : s.source === 'pointer' ? '手搓中'
      : s.source === 'shake' ? '摇一摇' : '惯性滑行';
  },

  /* ---------------- 主循环 ---------------- */
  loop() {
    requestAnimationFrame(() => this.loop());
    const dt = Math.min(this.clock.getDelta(), 0.05);
    this.t += dt;

    /* 自适应画质：只降一次，避免来回抖 */
    this.fps = damp(this.fps, 1 / Math.max(dt, 1e-4), 1.5, dt);
    if (!this.qualityDropped && this.t > 3.5 && this.fps < 34) {
      this.qualityDropped = true;
      this.quality = 0.5;
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
      this.useBloom = false;
      this.onResize();
      console.log('[竹知了] 帧率偏低，已自动降画质。fps ≈', Math.round(this.fps));
    }

    if (Gesture.on) Gesture.tick();

    /* 音频侧近似值：常数与公式必须与 DSP 完全一致（见 audio-worklet.js
       updateSlow 里的 speedNorm），否则 HUD 和「是否在鸣叫」的判定会跑偏。 */
    const omega = Math.abs(this.sim.omega);
    const U = omega * PHYS.bladeR;
    const sn = Math.pow(clamp((U - 0.30) / PHYS.refU, 0, 2.2), 3);
    let a = 1.05 * sn;
    a = (a * 5.5) / (1 + 2.2 * a);
    AudioEngine.ampApprox = a;
    AudioEngine.fbpApprox = omega / Math.PI;
    AudioEngine.fsApprox = omega > 0.5
      ? clamp(PHYS.refF * Math.pow(U / PHYS.refU, 1.05), 45, 2600) : 0;

    this.render(dt);
    this.updateGame(dt);
    this.updateHUD(dt);
  },

  onResize() {
    const w = window.innerWidth, h = window.innerHeight;
    /* 拖到不同 DPI 的显示器或缩放浏览器后，像素比会变，这里重新取一次 */
    const dprCap = isTouch ? 1.75 : 2;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, dprCap));
    this.camera.aspect = w / h;
    // 竖屏 / 窄屏稍微拉远，保证竹知了完整入画
    this.camera.fov = 42 * (w / h < 0.85 ? 1.22 : 1.0);
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    if (this.composer) this.composer.setSize(w, h);
    if (this.bloom) this.bloom.resolution.set(w, h);
  }
};

/* ==========================================================================
 * 11. 提示与特效
 * ========================================================================*/

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2000);
}

function flash(strength) {
  const el = $('fx-flash');
  el.style.transition = 'none';
  el.style.opacity = String(clamp(strength, 0, 1));
  requestAnimationFrame(() => {
    el.style.transition = 'opacity .5s ease-out';
    el.style.opacity = '0';
  });
}

let recTimer = null;
function showRecord(msg) {
  const el = $('record-pop');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(recTimer);
  recTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

/* ==========================================================================
 * 12. 启动
 * ========================================================================*/

(async function main() {
  try {
    await App.boot();
    // 触屏设备默认关泛光，省电保帧率
    App.useBloom = !isTouch || (window.devicePixelRatio || 1) < 2.2;
    window.__bootOK = true;
    $('bootmsg').textContent = '3D 场景就绪，点「开始搓」启动声音';
  } catch (e) {
    console.error(e);
    App.bootFailed = true;      // 让遮罩留在屏幕上，别把错误藏起来
    $('bootmsg').textContent = '初始化失败：' + (e && e.message ? e.message : e) +
      '（若提示 WebGL，请换用支持 WebGL2 的浏览器）';
    $('bootmsg').className = 'err';
  }
})();

window.__app = App;
window.__gesture = Gesture;
window.__audio = AudioEngine;
window.__phys = PHYS;
