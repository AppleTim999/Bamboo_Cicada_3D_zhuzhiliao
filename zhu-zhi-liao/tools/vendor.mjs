/* ============================================================================
 *  把 Three.js 及其 addons 下载到本地 vendor/，并改写其中的裸导入。
 *  这样游戏完全不依赖 CDN，断网也能玩（只有摄像头手势还需要联网下模型）。
 *  用法：node tools/vendor.mjs
 * ==========================================================================*/

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(root, 'vendor');
const VER = '0.160.0';
const BASES = [
  'https://cdn.jsdelivr.net/npm/three@' + VER + '/',
  'https://unpkg.com/three@' + VER + '/'
];

/* 需要本地化的文件（相对包根目录） */
const FILES = [
  'build/three.module.js',
  'examples/jsm/controls/OrbitControls.js',
  'examples/jsm/postprocessing/EffectComposer.js',
  'examples/jsm/postprocessing/RenderPass.js',
  'examples/jsm/postprocessing/ShaderPass.js',
  'examples/jsm/postprocessing/MaskPass.js',
  'examples/jsm/postprocessing/Pass.js',
  'examples/jsm/postprocessing/UnrealBloomPass.js',
  'examples/jsm/shaders/CopyShader.js',
  'examples/jsm/shaders/LuminosityHighPassShader.js'
];

async function fetchText(rel) {
  const errs = [];
  for (const base of BASES) {
    try {
      const r = await fetch(base + rel, { redirect: 'follow' });
      if (!r.ok) { errs.push(base + rel + ' → HTTP ' + r.status); continue; }
      const t = await r.text();
      if (t.length < 100) { errs.push(base + rel + ' → 内容过短'); continue; }
      return { text: t, from: base };
    } catch (e) {
      errs.push(base + rel + ' → ' + e.message);
    }
  }
  throw new Error('全部源都失败:\n    ' + errs.join('\n    '));
}

fs.mkdirSync(VENDOR, { recursive: true });

let totalBytes = 0;
const manifest = [];

for (const rel of FILES) {
  const { text, from } = await fetchText(rel);
  /* 保留裸导入 'three' 不动：由 index.html 的 importmap 指向 ./vendor/three.module.js。
     不要在这里手算相对层级 —— 一旦算错，addons 就找不到 three。 */
  const out = text;

  const dest = path.join(VENDOR, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, out, 'utf8');
  totalBytes += Buffer.byteLength(out);
  manifest.push({ rel, from, bytes: Buffer.byteLength(out) });
  console.log('  ✓ ' + rel.padEnd(48) + (Buffer.byteLength(out) / 1024).toFixed(0) + ' KB');
}

/* 记一份来源信息，方便以后核对版本 */
fs.writeFileSync(path.join(VENDOR, 'VENDOR-INFO.json'), JSON.stringify({
  three: VER,
  vendoredAt: new Date().toISOString(),
  totalKB: Math.round(totalBytes / 1024),
  files: manifest
}, null, 2), 'utf8');

/* 自检：确认每个用到 three 的文件都保留了裸导入（由 importmap 负责解析） */
console.log('\n裸导入检查：');
let bad = 0;
for (const rel of FILES) {
  if (rel.endsWith('three.module.js')) continue;
  const t = fs.readFileSync(path.join(VENDOR, rel), 'utf8');
  const hits = [...t.matchAll(/from\s*['"]three['"]/g)].length;
  const wrong = [...t.matchAll(/from\s*['"][^'"]*three\.module\.js['"]/g)].length;
  if (wrong) { bad++; console.log('  ✗ ' + rel + ' 里出现了相对路径形式的 three 引用'); }
  else console.log('  ✓ ' + rel.padEnd(48) + (hits ? hits + " 处 from 'three'" : '（不引用 three）'));
}
console.log(bad ? '  有 ' + bad + ' 个文件异常' : '  ✓ 全部正常，交给 importmap 解析');

console.log('\n完成：' + FILES.length + ' 个文件，共 ' +
            (totalBytes / 1024).toFixed(0) + ' KB 写入 vendor/');
console.log('现在整个游戏不再依赖 CDN。');
