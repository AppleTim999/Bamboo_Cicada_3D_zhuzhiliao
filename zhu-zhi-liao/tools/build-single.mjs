/* ============================================================================
 *  打成单文件：生成一个「竹知了.html」，双击就能玩
 *
 *  为什么需要它：浏览器禁止 file:// 页面加载 ES 模块，所以直接发文件夹给
 *  朋友是打不开的（除非他自己起服务器）。单文件版把 Three.js 和 addons
 *  全部内联进 <script type="module">，而内联模块**不受 file:// 的模块
 *  加载限制**，所以双击就能跑。
 *
 *  做法（不引入任何打包依赖）：
 *    1) three.module.js 整体内联，保留它末尾的 export（供 addons 用）
 *    2) 每个 addon 套一层 IIFE 隔离作用域 —— 官方 addons 内部有辅助变量
 *       可能重名（例如多处都有 _changeEvent），不隔离会直接语法报错
 *    3) 删掉各文件自己的 import / export，最后由我们统一导出一份符号表
 *    4) 把游戏代码里对 vendor 路径的 import 全部去掉（符号已在同一作用域）
 *
 *  用法：node tools/build-single.mjs
 * ==========================================================================*/

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

/* 依赖顺序：被依赖的在前。three.module.js 必须第一个。 */
const ADDONS = [
  ['three', 'vendor/build/three.module.js'],
  ['OrbitControls', 'vendor/examples/jsm/controls/OrbitControls.js'],
  ['Pass', 'vendor/examples/jsm/postprocessing/Pass.js'],
  ['FullScreenQuad', 'vendor/examples/jsm/postprocessing/Pass.js'],
  ['ShaderPass', 'vendor/examples/jsm/postprocessing/ShaderPass.js'],
  ['MaskPass', 'vendor/examples/jsm/postprocessing/MaskPass.js'],
  ['ClearMaskPass', 'vendor/examples/jsm/postprocessing/MaskPass.js'],
  ['CopyShader', 'vendor/examples/jsm/shaders/CopyShader.js'],
  ['LuminosityHighPassShader', 'vendor/examples/jsm/shaders/LuminosityHighPassShader.js'],
  ['EffectComposer', 'vendor/examples/jsm/postprocessing/EffectComposer.js'],
  ['RenderPass', 'vendor/examples/jsm/postprocessing/RenderPass.js'],
  ['UnrealBloomPass', 'vendor/examples/jsm/postprocessing/UnrealBloomPass.js']
];

/* 每个文件只处理一次 */
const files = [...new Set(ADDONS.map(([, f]) => f))];
const exportMap = new Map();      // 文件 → 它导出的名字数组

function stripImports(src) {
  // 去掉所有 import 语句（单行、多行、以及 import 'x' 这种副作用导入）
  src = src.replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?[^\S\n]*$/gm, '');
  src = src.replace(/^\s*import\s*['"][^'"]+['"];?[^\S\n]*$/gm, '');
  return src;
}
function stripExports(src) {
  const names = [];
  // export { A, B as C };  → 收集 A、C
  src = src.replace(/^\s*export\s*\{([^}]*)\};?[^\S\n]*$/gm, (m, inner) => {
    for (const part of inner.split(',')) {
      const t = part.trim();
      if (!t) continue;
      const as = t.split(/\s+as\s+/);
      names.push((as[1] || as[0]).trim());
    }
    return '';
  });
  // export class X / export function X / export const X
  src = src.replace(/^\s*export\s+(class|function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm,
    (m, kind, name) => { names.push(name); return m.replace(/^\s*export\s+/, ''); });
  return { src, names };
}

const threeSrc = read('vendor/build/three.module.js');

let out = '';
out += '/* ===== Three.js r160（本地化副本，原样内联）===== */\n';

/* three.module.js 末尾的 `export { A, B, C };` 列出的就是它的全部公开符号。
   把这条语句原地改写成对象字面量，就能得到 THREE 命名空间。
   （原来是 import * as THREE，单文件里没有模块命名空间，只能这样造。） */
const exportMatch = threeSrc.match(/export\s*\{([\s\S]*?)\};?[^\S\n]*\s*$/);
if (!exportMatch) throw new Error('three.module.js 里找不到末尾的 export 语句');
const threeNames = exportMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
for (const n of threeNames) {
  if (!/^[A-Za-z_$][\w$]*$/.test(n)) {
    throw new Error('export 列表里有非简单标识符：' + n + '（需要换个解析方式）');
  }
}
const threeBody = threeSrc.slice(0, exportMatch.index);
out += threeBody;
out += '\n/* 把 export 清单变成命名空间对象 */\n';
out += 'const THREE = {\n' +
  threeNames.map((n) => '  ' + n).join(',\n') + '\n};\n';
console.log('  THREE 命名空间：' + threeNames.length + ' 个符号');

for (const f of files) {
  if (f.endsWith('three.module.js')) continue;
  const raw = read(f);
  const { src, names } = stripExports(stripImports(raw));
  exportMap.set(f, names);
  out += '\n/* ===== ' + f.replace('vendor/examples/jsm/', '') + ' ===== */\n';
  /* 用 IIFE 隔离作用域：官方 addons 内部的辅助变量会重名，
     不隔离直接拼会语法报错（Identifier already declared）。 */
  out += '(function(){\n' + src + '\n';
  out += '  globalThis.__THREE_ADDONS__ = globalThis.__THREE_ADDONS__ || {};\n';
  for (const n of names) out += '  globalThis.__THREE_ADDONS__.' + n + ' = ' + n + ';\n';
  out += '})();\n';
  /* 取符号必须紧跟在 IIFE 后面。
     放到文件末尾会出错：IIFE 是立即执行的，而 const 有暂时性死区，
     后面依赖 Pass 的模块会拿到未初始化的绑定
     （实测报错 Cannot access 'Pass' before initialization）。 */
  for (const n of names) {
    out += 'const ' + n + ' = globalThis.__THREE_ADDONS__.' + n + ';\n';
  }
}

/* 汇总一下，供最后核对 */
const addonNames = [...new Set([...exportMap.values()].flat())];

/* ===== 游戏代码：去掉 import ===== */
let game = read('src/game.js');
game = game.replace(/^\s*import\s+[\s\S]*?\s+from\s+['"][^'"]+['"];?[^\S\n]*$/gm, '');
out += '\n/* ===== 竹知了主程序 ===== */\n';
out += '(function(){\n' + game + '\n})();\n';

/* ===== HTML 骨架：直接复用 index.html，只换掉脚本部分 ===== */
let html = read('index.html');

/* 去掉 importmap（单文件不需要） */
html = html.replace(/<script type="importmap">[\s\S]*?<\/script>\s*/, '');

/* 用打包好的模块替换原来的启动脚本 + 外链脚本 */
const bootStart = html.indexOf('<script>\n/* ---------------------------------------------------------------------------\n   启动兜底提示');
const bootEnd = html.indexOf('</body>');
if (bootStart < 0 || bootEnd < 0) throw new Error('找不到要替换的脚本区（index.html 结构可能变了）');

const single = html.slice(0, bootStart) +
  '<script type="module">\n' + out + '\n</script>\n' +
  html.slice(bootEnd);

const sizeMB = (Buffer.byteLength(single) / 1024 / 1024).toFixed(2);
fs.writeFileSync(path.join(root, '竹知了.html'), single, 'utf8');

console.log('\n✓ 已生成 竹知了.html   ' + sizeMB + ' MB');
console.log('  内联了 ' + files.length + ' 个模块，导出 ' + addonNames.length + ' 个 addon 符号');
console.log('  这个文件双击就能玩，不需要 Node、不需要服务器。');
console.log('  注意：带源码时体积较大，属正常（Three.js 本体就有 1.2MB）。\n');
