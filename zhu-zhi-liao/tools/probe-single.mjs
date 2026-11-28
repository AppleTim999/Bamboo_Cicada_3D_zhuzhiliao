/* ============================================================================
 *  验证单文件版：用真实浏览器以 file:// 打开「竹知了.html」
 *  （这正是朋友拿到文件后双击的场景）
 *  用法：node tools/probe-single.mjs
 * ==========================================================================*/

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILE = process.env.ZZL_TEST || path.join(root, '竹知了.html');
if (!fs.existsSync(FILE)) { console.error('找不到 竹知了.html，先跑 build-single.mjs'); process.exit(1); }
const url = 'file:///' + FILE.replace(/\\/g, '/');
console.log('打开: ' + url + '\n');

const exe = [
  process.env['ProgramFiles'] + '\\Google\\Chrome\\Application\\chrome.exe',
  process.env['ProgramFiles(x86)'] + '\\Google\\Chrome\\Application\\chrome.exe',
  process.env['ProgramFiles(x86)'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
  process.env['ProgramFiles'] + '\\Microsoft\\Edge\\Application\\msedge.exe'
].find((p) => p && fs.existsSync(p));

const PORT = 9350;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'zzl-single-'));
const child = spawn(exe, [
  '--headless=new', '--remote-debugging-port=' + PORT, '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check', '--disable-extensions',
  '--enable-unsafe-swiftshader', '--window-size=1280,800', 'about:blank'
], { stdio: 'ignore' });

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
if (!wsUrl) { console.error('DevTools 起不来'); child.kill(); process.exit(1); }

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
  if (m.method === 'Runtime.consoleAPICalled') {
    const t = (m.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
    logs.push('[' + m.params.type + '] ' + t);
    if (m.params.type === 'error') errors.push('console.error: ' + t);
  }
  if (m.method === 'Runtime.exceptionThrown') {
    const d = m.params.exceptionDetails || {};
    errors.push('异常: ' + ((d.exception && d.exception.description) || d.text));
  }
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
    errors.push('日志: ' + m.params.entry.text);
  }
});
await new Promise((r) => ws.addEventListener('open', r));
await send('Runtime.enable'); await send('Log.enable'); await send('Page.enable');

await send('Page.navigate', { url });
await sleep(9000);

const q = async (e) => (await send('Runtime.evaluate', { expression: e, returnByValue: true })).result.value;

console.log('页面状态:');
for (const [k, expr] of [
  ['协议', 'location.protocol'],
  ['bootOK', 'window.__bootOK'],
  ['app 存在', '!!window.__app'],
  ['renderer 存在', '!!(window.__app && window.__app.renderer)'],
  ['场景已建', '!!(window.__app && window.__app.scene)'],
  ['主循环在跑', '!!(window.__app && window.__app.running)'],
  ['WebGL2 可用', '(function(){try{return !!document.createElement("canvas").getContext("webgl2")}catch(e){return "err"}})()'],
  ['启动信息', '(document.getElementById("bootmsg")||{}).textContent']
]) {
  console.log('  ' + k + ': ' + await q(expr));
}

/* 用**真实鼠标事件**点「开始搓」——
   合成点击 ()click 不算用户手势，浏览器不会解锁音频。 */
const btn = JSON.parse(await q('JSON.stringify((function(){var r=document.getElementById("startbtn").getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height/2};})())'));
for (const type of ['mousePressed', 'mouseReleased']) {
  await send('Input.dispatchMouseEvent', { type, x: btn.x, y: btn.y, button: 'left', clickCount: 1, buttons: type === 'mousePressed' ? 1 : 0 });
  await sleep(60);
}
await sleep(3000);
console.log('\n点击「开始搓」之后:');
console.log('  音频 ready: ' + await q('window.__audio && window.__audio.ready'));
console.log('  用 AudioWorklet: ' + await q('window.__audio && window.__audio.useWorklet'));
console.log('  上下文状态: ' + await q('window.__audio && window.__audio.ctx ? window.__audio.ctx.state : "无"'));

/* 搓一下，确认物理与音频联动 */
await q('window.__app.sim.omega = 190');
await sleep(800);
console.log('\n注入 omega=190 之后:');
console.log('  转速显示: ' + await q('document.getElementById("rpm-big").textContent'));
console.log('  鸣叫中: ' + await q('document.getElementById("singing").classList.contains("active")'));

try {
  const s = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(root, 'tools', '_single.png'), Buffer.from(s.data, 'base64'));
  console.log('\n截图 → tools/_single.png');
} catch (e) {}

console.log('\n===== 错误（' + errors.length + '）=====');
for (const e of errors.slice(0, 15)) console.log('  ✗ ' + e);
if (!errors.length) console.log('  ✓ 无错误 —— file:// 下可以直接玩');

ws.close(); child.kill(); await sleep(500);
try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
process.exit(errors.length ? 1 : 0);
