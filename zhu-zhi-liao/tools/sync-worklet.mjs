/* ============================================================================
 *  把 src/audio-worklet.js 的正文同步进 src/game.js 内嵌的 WORKLET_SRC 字符串。
 *  这样只有一份 DSP 源码，不会出现两份实现漂移。
 *  用法：node tools/sync-worklet.mjs
 * ==========================================================================*/

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workletPath = path.join(root, 'src', 'audio-worklet.js');
const gamePath = path.join(root, 'src', 'game.js');

const src = fs.readFileSync(workletPath, 'utf8');

/* 去掉文件头的说明注释块（game.js 里已有同样的注释），只保留代码 */
const bodyStart = src.indexOf('const WK_TWO_PI');
if (bodyStart < 0) throw new Error('找不到 DSP 正文起点（应为 const WK_TWO_PI）');
let body = src.slice(bodyStart);

/* 内嵌版改名，避免与 game.js 顶层的同名标识符冲突 */
body = body.replace(/class BambooCicadaProcessor/, 'class InlineBambooCicadaProcessor');
body = body.replace(/registerProcessor\('bamboo-cicada', BambooCicadaProcessor\)/,
                    "registerProcessor('bamboo-cicada', InlineBambooCicadaProcessor)");
/* 注：常量本身已经带 WK_ / wk 前缀，这里不能再做全局替换，否则会二次改名 */

/* 模板字符串里不能出现反引号或 ${ */
if (body.includes('`') || body.includes('${')) {
  throw new Error('DSP 正文含有反引号或 ${，无法安全嵌入模板字符串');
}

const game = fs.readFileSync(gamePath, 'utf8');
const A = '/* === DSP-INLINE-BEGIN === */';
const B = '/* === DSP-INLINE-END === */';
const i = game.indexOf(A);
const j = game.indexOf(B);
if (i < 0 || j < 0 || j < i) throw new Error('game.js 里找不到 DSP 内嵌标记');

const next = game.slice(0, i + A.length) + '\n' + body.trimEnd() + '\n' + game.slice(j);
if (next === game) {
  console.log('内嵌 DSP 已是最新，无需改动。');
} else {
  fs.writeFileSync(gamePath, next, 'utf8');
  console.log('已同步：' + body.length + ' 字节的 DSP 正文写入 ' + path.relative(root, gamePath));
}
