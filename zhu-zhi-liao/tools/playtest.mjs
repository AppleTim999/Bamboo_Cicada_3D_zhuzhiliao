/* ============================================================================
 *  交互探针：无头浏览器里真正玩一下
 *    1) 点「开始搓」关掉启动遮罩
 *    2) 截图看 3D 场景本身
 *    3) 用 DevTools 输入事件模拟"画圈搓动"，把竹片搓起来
 *    4) 再截图，检查运动模糊/残影、HUD 读数、有无报错
 *  用法：node tools/playtest.mjs [地址]
 * ==========================================================================*/

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL_TARGET = process.argv[2] || 'http://127.0.0.1:5188/';
const PORT = 9336;
const exe = [
  process.env['ProgramFiles'] + '\\Google\\Chrome\\Application\\chrome.exe',
  process.env['ProgramFiles(x86)'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
  process.env['ProgramFiles'] + '\\Microsoft\\Edge\\Application\\msedge.exe'
].find((p) => p && fs.existsSync(p));

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'zzl-play-'));
const child = spawn(exe, ['--headless=new', '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check',
  '--enable-unsafe-swiftshader', '--window-size=1280,800', '--autoplay-policy=no-user-gesture-required',
  'about:blank'], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let wsUrl = null;
for (let i = 0; i < 40 && !wsUrl; i++) {
  await sleep(250);
  try {
    const l = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
    const p = l.find((t) => t.type === 'page');
    if (p) wsUrl = p.webSocketDebuggerUrl;
  } catch (e) {}
}
if (!wsUrl) { console.error('DevTools 起不来'); process.exit(1); }

const ws = new WebSocket(wsUrl);
let id = 0;
const pend = new Map();
const errors = [];
const logs = [];
const send = (m, p) => new Promise((res, rej) => {
  const i = ++id; pend.set(i, { res, rej });
  ws.send(JSON.stringify({ id: i, method: m, params: p || {} }));
});
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pend.has(m.id)) {
    const { res, rej } = pend.get(m.id); pend.delete(m.id);
    m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    return;
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('console.error: ' + (m.params.args || []).map((a) => a.value || a.description).join(' '));
  }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails || {};
    errors.push('异常: ' + ((d.exception && d.exception.description) || d.text));
  }
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' &&
      !/favicon/.test(m.params.entry.text)) {
    errors.push('日志: ' + m.params.entry.text);
  }
});
await new Promise((r) => ws.addEventListener('open', r));
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');

const q = async (e) => (await send('Runtime.evaluate',
  { expression: e, returnByValue: true })).result.value;
const shot = async (name) => {
  const s = await send('Page.captureScreenshot', { format: 'png' });
  const f = 'tools/_' + name + '.png';
  fs.writeFileSync(f, Buffer.from(s.data, 'base64'));
  console.log('  截图 → ' + f);
};

await send('Page.navigate', { url: URL_TARGET });
await sleep(6000);
console.log('页面已加载，bootOK=' + await q('window.__bootOK'));

/* ---- 1. 点开始 ---- */
await q('document.getElementById("startbtn").click()');
await sleep(2500);
console.log('已点「开始搓」');
console.log('  遮罩已隐藏: ' + await q('document.getElementById("overlay").classList.contains("gone")'));
console.log('  音频引擎: ready=' + await q('window.__audio.ready') +
            ' worklet=' + await q('window.__audio.useWorklet') +
            ' ctxState=' + await q('window.__audio.ctx ? window.__audio.ctx.state : "无"'));
await shot('scene_idle');

/* ---- 2. 模拟画圈搓动 ---- */
const box = await q('JSON.stringify((function(){var r=document.getElementById("scene").getBoundingClientRect();return {l:r.left,t:r.top,w:r.width,h:r.height,cx:r.left+r.width/2,cy:r.top+r.height/2};})())');
const rect = JSON.parse(box);
const cx = rect.cx, cy = rect.cy;
const radius = Math.min(rect.w, rect.h) * 0.30;

console.log('\n模拟画圈搓动（圆心 ' + Math.round(cx) + ',' + Math.round(cy) +
            '，半径 ' + Math.round(radius) + '）…');

await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx + radius, y: cy, button: 'left', clickCount: 1, buttons: 1 });
const TURNS = 6, STEPS = 90;
for (let t = 0; t < TURNS; t++) {
  for (let i = 0; i < STEPS; i++) {
    const a = (i / STEPS) * Math.PI * 2;
    await send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', button: 'left', buttons: 1,
      x: cx + Math.cos(a) * radius, y: cy + Math.sin(a) * radius
    });
    await sleep(8);
  }
}
console.log('  搓动中读数: rpm=' + await q('window.__app ? Math.round(Math.abs(window.__app.sim.omega)*60/(2*Math.PI)) : "?"') +
            '  omega=' + await q('window.__app ? window.__app.sim.omega.toFixed(1) : "?"'));
await shot('scene_spinning_drag');

/* 松手，看惯性 */
await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx + radius, y: cy, button: 'left', buttons: 0 });
const rpmAtRelease = await q('Math.round(Math.abs(window.__app.sim.omega)*60/(2*Math.PI))');
console.log('\n松手瞬间 rpm=' + rpmAtRelease);
await sleep(400);
await shot('scene_inertia');
console.log('  0.4s 后 rpm=' + await q('Math.round(Math.abs(window.__app.sim.omega)*60/(2*Math.PI))'));

/* 直接注入角速度，确保能看到高速模糊 */
await q('window.__app.sim.omega = 190');
await sleep(700);
console.log('\n注入 omega=190 后:');
console.log('  rpm 显示: ' + await q('document.getElementById("rpm-big").textContent'));
console.log('  鸣叫中: ' + await q('document.getElementById("singing").classList.contains("active")'));
console.log('  分数: ' + await q('document.getElementById("score").textContent'));
console.log('  音高/拍频: ' + await q('document.getElementById("hz-val").textContent'));
console.log('  残影层可见: ' + await q('JSON.stringify([window.__app.blurA.shadeQuad.visible, window.__app.blurB.shadeQuad.visible])'));
console.log('  uSweep: ' + await q('window.__app.blurA.shadeMat.uniforms.uSweep.value.toFixed(4)'));
console.log('  uCover: ' + await q('window.__app.blurA.shadeMat.uniforms.uCover.value.toFixed(3)'));
await shot('scene_spinning_fast');

await q('window.__app.sim.omega = 0');
await sleep(900);
console.log('\n归零后 rpm=' + await q('document.getElementById("rpm-big").textContent'));

console.log('\n===== 错误（' + errors.length + '）=====');
for (const e of errors.slice(0, 20)) console.log('  ✗ ' + e);
if (!errors.length) console.log('  ✓ 全程无报错');

ws.close(); child.kill(); await sleep(500);
try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
process.exit(errors.length ? 1 : 0);
