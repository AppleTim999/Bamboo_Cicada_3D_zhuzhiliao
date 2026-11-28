/* ============================================================================
 *  模块图自检：完全按浏览器的方式走一遍
 *  读 index.html 的 importmap → 沿 import/export-from 递归解析 →
 *  用 HTTP 真取一遍每个文件 → 断言状态码与 MIME 类型。
 *  用法：先起服务器，再 node tools/check-modules.mjs [端口]
 *
 *  这个脚本就是为了防止再犯「importmap 指向的文件其实不存在」这种错：
 *  浏览器在这种情况下只会静默失败，什么都不报。
 * ==========================================================================*/

const port = parseInt(process.argv[2], 10) || 5188;
const base = 'http://127.0.0.1:' + port + '/';

const html = await (await fetch(base)).text();

/* --- 解析 importmap --- */
const m = html.match(/<script[^>]*type=["']importmap["'][^>]*>([\s\S]*?)<\/script>/);
if (!m) { console.error('✗ index.html 里找不到 importmap'); process.exit(1); }
const map = JSON.parse(m[1]).imports || {};
console.log('importmap:');
for (const [k, v] of Object.entries(map)) console.log('  ' + JSON.stringify(k) + ' → ' + v);

/* --- 找到模块入口 --- */
const entryM = html.match(/<script[^>]*type=["']module["'][^>]*src=["']([^"']+)["']/);
if (!entryM) { console.error('✗ 找不到 type=module 的入口'); process.exit(1); }
const entry = entryM[1].replace(/^\.\//, '');
console.log('\n入口: ' + entry);

/* --- 裸模块说明符 → URL --- */
function resolve(spec, fromUrl) {
  if (spec.startsWith('./') || spec.startsWith('../')) return new URL(spec, fromUrl).href;
  if (spec.startsWith('/')) return new URL(spec, base).href;
  if (/^https?:/.test(spec)) return spec;
  for (const [k, v] of Object.entries(map)) {
    if (k.endsWith('/') && spec.startsWith(k)) {
      return new URL(v + spec.slice(k.length), base).href;
    }
    if (spec === k) return new URL(v, base).href;
  }
  return null;
}

const seen = new Set();
const problems = [];
const okTypes = ['javascript', 'ecmascript', 'text/plain'];

async function walk(url, from) {
  if (seen.has(url)) return;
  seen.add(url);

  let res;
  try { res = await fetch(url); }
  catch (e) { problems.push('取不到: ' + url + '  (' + e.message + ')'); return; }

  if (!res.ok) {
    problems.push('HTTP ' + res.status + ': ' + url + '   ← 被 ' + (from || '入口') + ' 引用');
    return;
  }
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (!okTypes.some((t) => ct.includes(t))) {
    problems.push('MIME 不对 (' + ct + '): ' + url + '   ← 浏览器会拒绝执行');
  }
  const text = await res.text();

  /* 收集该文件里的静态导入与再导出 */
  const specs = new Set();
  for (const r of text.matchAll(/from\s*['"]([^'"]+)['"]/g)) specs.add(r[1]);
  for (const r of text.matchAll(/import\s*['"]([^'"]+)['"]/g)) specs.add(r[1]);
  for (const r of text.matchAll(/import\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) specs.add(r[1]);

  for (const spec of specs) {
    if (/^https?:/.test(spec)) continue;        // 外部 CDN（MediaPipe）单独看
    const next = resolve(spec, url);
    if (!next) { problems.push('无法解析的说明符 "' + spec + '" 于 ' + url); continue; }
    await walk(next, url);
  }
}

await walk(new URL(entry, base).href, null);

console.log('\n实际加载的模块图（' + seen.size + ' 个）：');
for (const u of seen) console.log('  ' + u.replace(base, ''));

if (problems.length) {
  console.log('\n发现 ' + problems.length + ' 个问题：');
  for (const p of problems) console.log('  ✗ ' + p);
  process.exit(1);
}
console.log('\n✓ 模块图完整可用：所有 importmap 目标都能取到，MIME 正确');
