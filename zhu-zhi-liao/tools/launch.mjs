/* ============================================================================
 *  一键启动：起本地服务器 + 自动打开浏览器
 *  用法：node tools/launch.mjs   （Windows 可直接双击「启动竹知了.cmd」）
 *
 *  为什么必须用服务器：浏览器禁止 file:// 页面加载 ES 模块（CORS），
 *  而本项目的 Three.js 与其 addons 就是 ES 模块，所以写进服务器最稳。
 * ==========================================================================*/

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const startPort = parseInt(process.env.PORT || process.argv[2], 10) || 5188;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.task': 'application/octet-stream',
  '.map': 'application/json; charset=utf-8'
};

function createServer() {
  return http.createServer((req, res) => {
    let urlPath;
    try {
      urlPath = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    } catch (e) {
      res.writeHead(400); res.end('bad request'); return;
    }
    if (urlPath === '/') urlPath = '/index.html';

    const filePath = path.join(root, urlPath);
    if (!filePath.startsWith(root)) {       // 目录穿越保护
      res.writeHead(403); res.end('forbidden'); return;
    }
    fs.stat(filePath, (err, st) => {
      if (err || !st.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 未找到：' + urlPath);
        return;
      }
      res.writeHead(200, {
        'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        'Content-Length': st.size,
        'Cache-Control': 'no-cache'
      });
      fs.createReadStream(filePath).pipe(res);
    });
  });
}

/** 端口被占就自动 +1，最多试 20 个 */
function listen(port, tries) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', (err) => {
      if (err.code === 'EADDRINUSE' && tries > 0) {
        resolve(listen(port + 1, tries - 1));
      } else {
        reject(err);
      }
    });
    server.listen(port, '127.0.0.1', () => resolve({ server, port }));
  });
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]]
    : ['xdg-open', [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch (e) {
    /* 打不开就算了，用户手点也行 */
  }
}

const { port } = await listen(startPort, 20);
const url = 'http://127.0.0.1:' + port + '/';

console.log('');
console.log('  ┌──────────────────────────────────────────────┐');
console.log('  │   竹知了 · 3D 仿真  已启动                   │');
console.log('  └──────────────────────────────────────────────┘');
console.log('');
console.log('   请在浏览器打开：  ' + url);
console.log('');
console.log('   · 按住画面快速画圈搓动，竹片就会「哇呜——」地叫起来');
console.log('   · 摄像头手势 / 摇一摇需要授权，且手势模式建议用本地址访问');
console.log('   · 关闭本窗口即停止服务');
console.log('');

openBrowser(url);

process.on('SIGINT', () => { console.log('\n  已停止。\n'); process.exit(0); });
