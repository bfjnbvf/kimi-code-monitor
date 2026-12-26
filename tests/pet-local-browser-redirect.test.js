import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function findChrome() {
  const candidates = [
    process.env.KCM_TEST_CHROME,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    process.env.PROGRAMFILES && path.join(process.env.PROGRAMFILES, 'Google', 'Chrome', 'Application', 'chrome.exe')
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || '';
}

function hasOpenssl() {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

test('浏览器回归：popup 安装路径在真实 Chrome 中识别 opaqueredirect 并中止，不请求未校验跳点', async (t) => {
  const chrome = findChrome();
  if (!chrome || !hasOpenssl()) {
    t.skip('需要本机 Chrome/Chromium 与 openssl 运行真实浏览器重定向回归');
    return;
  }

  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kcm-pet-browser-'));
  const profile = path.join(work, 'profile');
  const keyPath = path.join(work, 'key.pem');
  const certPath = path.join(work, 'cert.pem');
  const hits = [];
  let server;
  try {
    await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=petdex.dev']);
    const installSrc = fs.readFileSync(path.join(ROOT, 'src', 'pet', 'install.js'), 'utf8');
    let port = 0;
    // --dump-dom 在 load 后取快照。让图片请求等到页面完成异步断言数据的收集。
    let finish;
    const ready = new Promise(resolve => { finish = resolve; });
    server = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (req, res) => {
      hits.push(req.url);
      if (req.url === '/harness.html') {
        res.setHeader('content-type', 'text/html');
        res.end(`<!doctype html><html><body><img hidden src="/wait-for-result"><pre id="out">pending</pre><script type="module">
          import { fetchPetData, parseInput } from '/install.js';
          const out = {};
          const localHostOption = { allowedHosts: ['petdex.dev:${port}'], requireHttps: true };
          try {
            const r = await fetchPetData(parseInput('https://petdex.dev:${port}/gallery/demo'), '', localHostOption);
            out.ok = r.info.name;
          } catch (e) { out.okErr = e.message; }
          for (const [key, p] of [['redirInternal', '/redir-internal'], ['redirOfficial', '/redir-official']]) {
            try {
              await fetchPetData(parseInput('https://petdex.dev:${port}' + p), '', localHostOption);
              out[key] = 'unexpected-success';
            } catch (e) { out[key] = e.message; }
          }
          try {
            await fetchPetData(parseInput('https://petdex.dev:${port}/gallery/demo'), '', { allowedHosts: ['petdex.dev'], requireHttps: true });
            out.bareHostPort = 'unexpected-success';
          } catch (e) { out.bareHostPort = e.message; }
          document.getElementById('out').textContent = JSON.stringify(out);
          await fetch('/result-ready', { method: 'POST' });
        </script></body></html>`);
      } else if (req.url === '/wait-for-result') {
        const timer = setTimeout(finish, 15000);
        ready.then(() => {
          clearTimeout(timer);
          res.writeHead(204).end();
        });
      } else if (req.url === '/result-ready' && req.method === 'POST') {
        finish();
        res.writeHead(204).end();
      } else if (req.url === '/install.js') {
        res.setHeader('content-type', 'text/javascript');
        res.end(installSrc);
      } else if (req.url === '/gallery/demo') {
        res.setHeader('content-type', 'text/html');
        res.end('<a href="/meta/pet.json">meta</a><img src="/images/spritesheet.webp">');
      } else if (req.url === '/meta/pet.json') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'browser-demo', display_name: 'BrowserPet' }));
      } else if (req.url === '/images/spritesheet.webp') {
        const webp = Buffer.alloc(30);
        webp.write('RIFF', 0);
        webp.write('WEBP', 8);
        res.setHeader('content-type', 'image/webp');
        res.end(webp);
      } else if (req.url === '/redir-internal') {
        res.writeHead(302, { location: `http://127.0.0.1:${port}/internal-secret` });
        res.end();
      } else if (req.url === '/redir-official') {
        res.writeHead(302, { location: '/meta/pet.json' });
        res.end();
      } else {
        res.statusCode = 404;
        res.end('not found');
      }
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;

    const { stdout: dom } = await run(chrome, [
      '--headless=new',
      '--use-mock-keychain',
      '--disable-gpu',
      '--no-first-run',
      '--no-proxy-server',
      '--disable-background-networking',
      '--ignore-certificate-errors',
      `--user-data-dir=${profile}`,
      '--host-resolver-rules=MAP petdex.dev 127.0.0.1',
      '--dump-dom',
      `https://petdex.dev:${port}/harness.html`
    ], { encoding: 'utf8', timeout: 30000 });

    const match = dom.match(/<pre id="out">([^<]*)<\/pre>/);
    assert.ok(match, `未找到浏览器测试输出：${dom.slice(0, 500)}`);
    assert.notEqual(match[1], 'pending', '浏览器未在 15 秒内完成请求');
    const result = JSON.parse(match[1]);
    assert.equal(result.ok, 'BrowserPet', `官方直连安装应成功：${JSON.stringify(result)}`);
    assert.match(result.redirInternal, /无法校验重定向目标/);
    assert.match(result.redirOfficial, /无法校验重定向目标/);
    assert.match(result.bareHostPort, /不允许的宠物下载主机/, '不带端口的白名单条目不得放行高端口');
    assert.equal(hits.filter((u) => u === '/meta/pet.json').length, 1, '浏览器不得盲目跟随重定向再次请求 /meta/pet.json');
    assert.ok(!hits.includes('/internal-secret'), '浏览器不得请求重定向到的内网地址');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    fs.rmSync(work, { recursive: true, force: true });
  }
});
