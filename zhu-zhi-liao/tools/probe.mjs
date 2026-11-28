/* ============================================================================
 *  无头浏览器诊断：用 DevTools 协议打开页面，抓控制台报错、异常、WebGL 信息，
 *  并截一张图。不需要装 puppeteer，直接用 Node 24 自带的 WebSocket。
 *  用法：node tools/probe.mjs <页面地址> [截图输出路径]
 * ==========================================================================*/

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const URL_TARGET = process.argv[2] || 'http://127.0.0.1:5188/';
const SHOT = process.argv[3] || 'tools/_shot.png';
const PORT = 9333;

const CANDIDATES = [
  process.env['ProgramFiles'] + '\\Google\\Chrome\\Application\\chrome.exe',
  process.env['ProgramFiles(x86)'] + '\\Google\\Chrome\\Application\\chrome.exe',
  process.env['LOCALAPPDATA'] + '\\Google\\Chrome\\Application\\chrome.exe',
  process.env['ProgramFiles'] + '\\Microsoft\\Edge\\Application\\msedge.exe',
  process.env['ProgramFiles(x86)'] + '\\Microsoft\\Edge\\Application\\msedge.exe'
].filter((p) => p && fs.existsSync(p));

if (!CANDIDATES.length) { console.error('找不到 Chrome/Edge'); process.exit(1); }
const exe = CANDIDATES[0];
console.log('浏览器: ' + exe);

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'zzl-probe-'));
const child = spawn(exe, [
  '--headless=new',
  '--remote-debugging-port=' + PORT,
  '--user-data-dir=' + profile,
  '--no-first-run', '--no-default-browser-check',
  '--disable-extensions',
  '--enable-unsafe-swiftshader',        // 无显卡时用软件 WebGL，以便复现真实报错
  '--window-size=1280,800',
  'about:blank'
], { stdio: 'ignore' });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* 等 DevTools 端口就绪 */
let wsUrl = null;
for (let i = 0; i < 40 && !wsUrl; i++) {
  await sleep(250);
  try {
    const list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
    const page = list.find((t) => t.type === 'page');
    if (page) wsUrl = page.webSocketDebuggerUrl;
  } catch (e) { /* 还没起来 */ }
}
if (!wsUrl) { console.error('DevTools 端口没起来'); child.kill(); process.exit(1); }

const ws = new WebSocket(wsUrl);
let id = 0;
const pending = new Map();
const logs = [];
const errors = [];

function send(method, params) {
  return new Promise((resolve, reject) => {
    const mid = ++id;
    pending.set(mid, { resolve, reject });
    ws.send(JSON.stringify({ id: mid, method, params: params || {} }));
  });
}

ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(JSON.stringify(msg.error))) : resolve(msg.result);
    return;
  }
  const m = msg.method, p = msg.params || {};
  if (m === 'Runtime.consoleAPICalled') {
    const text = (p.args || []).map((a) => a.value !== undefined ? a.value
      : (a.description || a.type)).join(' ');
    logs.push('[' + p.type + '] ' + text);
    if (p.type === 'error') errors.push('console.error: ' + text);
  } else if (m === 'Runtime.exceptionThrown') {
    const d = p.exceptionDetails || {};
    const desc = (d.exception && (d.exception.description || d.exception.value)) || d.text;
    errors.push('未捕获异常: ' + desc + '   @' + (d.url || '') + ':' + (d.lineNumber || 0));
  } else if (m === 'Log.entryAdded') {
    const e = p.entry || {};
    const line = '[' + e.level + '] ' + e.text + (e.url ? '  (' + e.url + ')' : '');
    logs.push(line);
    if (e.level === 'error') errors.push('日志错误: ' + e.text);
  }
});

await new Promise((r) => ws.addEventListener('open', r));
await send('Runtime.enable');
await send('Log.enable');
await send('Page.enable');

console.log('\n打开: ' + URL_TARGET + '\n');
await send('Page.navigate', { url: URL_TARGET });
await sleep(9000);        // 等看门狗(6s)也跑完

/* 页面内部状态 */
const evalExpr = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: false });
  return r.result && r.result.value;
};
const state = await evalExpr(`JSON.stringify({
  bootOK: window.__bootOK,
  modLoaded: window.__modLoaded,
  bootErrMsg: window.__bootErrMsg,
  bootMsg: (document.getElementById('bootmsg')||{}).textContent,
  appBootFailed: window.__app ? window.__app.bootFailed : 'no-app',
  hasApp: !!window.__app,
  scene: !!(window.__app && window.__app.scene),
  renderer: !!(window.__app && window.__app.renderer),
  running: !!(window.__app && window.__app.running),
  webgl2: (function(){ try{ var c=document.createElement('canvas');
    return !!(c.getContext('webgl2')); }catch(e){ return 'err:'+e.message; } })()
})`);

console.log('页面状态:');
try {
  const o = JSON.parse(state);
  for (const [k, v] of Object.entries(o)) console.log('  ' + k + ': ' + v);
} catch (e) { console.log('  (取不到) ' + state); }

/* 截图 */
try {
  const shot = await send('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'));
  console.log('\n截图已保存: ' + SHOT);
} catch (e) { console.log('截图失败: ' + e.message); }

console.log('\n===== 控制台（' + logs.length + ' 条）=====');
for (const l of logs.slice(0, 60)) console.log('  ' + l);

console.log('\n===== 错误（' + errors.length + ' 条）=====');
if (!errors.length) console.log('  （没有错误）');
for (const e of errors.slice(0, 30)) console.log('  ✗ ' + e);

ws.close();
child.kill();
await sleep(500);
try { fs.rmSync(profile, { recursive: true, force: true }); } catch (e) {}
process.exit(errors.length ? 1 : 0);
