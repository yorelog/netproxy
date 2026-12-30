// End-to-end test: loads the MV3 extension in Chromium, exercises the Rust
// WASM core through the popup/background, and verifies direct vs proxied
// requests with local mock servers.
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('/usr/lib/node_modules/@playwright/cli/node_modules/playwright');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const EXTENSION_PATH = path.join(ROOT, 'extension');
const TMP_ROOT = '/tmp/opencode';
fs.mkdirSync(TMP_ROOT, { recursive: true });
const PROFILE_DIR = fs.mkdtempSync(path.join(TMP_ROOT, 'netproxy-e2e-'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const directHits = [];
const proxyHits = [];
const socksHits = [];

// Minimal SOCKS5 mock: accepts CONNECT for any target and answers HTTP itself.
const socksServer = net.createServer((socket) => {
  let stage = 'greeting';
  let buffer = Buffer.alloc(0);
  socket.on('error', () => {});
  socket.on('data', (chunk) => {
    if (stage === 'done') return;
    buffer = Buffer.concat([buffer, chunk]);
    if (stage === 'greeting') {
      if (buffer.length < 2) return;
      const n = buffer[1];
      if (buffer.length < 2 + n) return;
      socket.write(Buffer.from([5, 0]));
      buffer = buffer.subarray(2 + n);
      stage = 'request';
    }
    if (stage === 'request') {
      if (buffer.length < 5) return;
      const atyp = buffer[3];
      let offset = 4;
      let host = '';
      if (atyp === 1) {
        if (buffer.length < offset + 4 + 2) return;
        host = Array.from(buffer.subarray(offset, offset + 4)).join('.');
        offset += 4;
      } else if (atyp === 3) {
        const len = buffer[offset];
        offset += 1;
        if (buffer.length < offset + len + 2) return;
        host = buffer.subarray(offset, offset + len).toString();
        offset += len;
      } else if (atyp === 4) {
        if (buffer.length < offset + 16 + 2) return;
        offset += 16;
      } else {
        socket.destroy();
        return;
      }
      const port = buffer.readUInt16BE(offset);
      offset += 2;
      socksHits.push({ stage: 'connect', host, port });
      socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      buffer = buffer.subarray(offset);
      stage = 'http';
    }
    if (stage === 'http') {
      const text = buffer.toString();
      const idx = text.indexOf('\r\n');
      if (idx < 0) return;
      const line = text.slice(0, idx);
      const method = line.split(' ')[0];
      socksHits.push({ stage: 'http', method, line });
      if (method === 'HEAD') {
        socket.write('HTTP/1.1 200 OK\r\nContent-Length: 0\r\nConnection: close\r\n\r\n');
      } else {
        const body = `SOCKS5 ${line}`;
        socket.write(
          `HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`
        );
      }
      socket.end();
      stage = 'done';
    }
  });
});

function listen(server, port = 0) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
}

// Destination server. /slow delays 1.6s so the default 1200ms threshold marks
// it as poor; /fast responds immediately. /page loads subresources from two
// other hosts (one fast, one slow) to test detection of page-loaded URLs.
let directPort = 0;
const directServer = http.createServer((req, res) => {
  directHits.push({ method: req.method, url: req.url, host: req.headers.host });
  const urlPath = req.url || '/';
  const delay = urlPath.includes('/slow') ? 1600 : 0;
  let contentType = 'text/html; charset=utf-8';
  let body = `<html><body>DIRECT ${urlPath}</body></html>`;
  if (urlPath === '/page') {
    body = `<!doctype html><html><body><h1>page</h1><script src="http://res.test:${directPort}/app.js"></script><img src="http://slowres.test:${directPort}/slow-asset.svg" alt="x"></body></html>`;
  } else if (urlPath.startsWith('/app.js')) {
    contentType = 'application/javascript';
    body = 'window.__subresourceLoaded = true;';
  } else if (urlPath.startsWith('/slow-asset.svg')) {
    contentType = 'image/svg+xml';
    body = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>';
  }
  setTimeout(() => {
    res.writeHead(200, { 'Content-Type': contentType });
    if (req.method === 'HEAD') {
      res.end();
    } else {
      res.end(body);
    }
  }, delay);
});

// Mock HTTP proxy. Default HTTP upstream port is 7891.
const proxyServer = http.createServer((req, res) => {
  proxyHits.push({ method: req.method, url: req.url });
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  if (req.method === 'HEAD') {
    res.end();
  } else {
    res.end(`<html><body>PROXIED ${req.url}</body></html>`);
  }
});
proxyServer.on('connect', (req, socket) => {
  proxyHits.push({ method: 'CONNECT', url: req.url });
  socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
  socket.end();
});

// Minimal mihomo (Clash Meta) external-controller mock with Bearer auth.
const mihomo = {
  requests: [],
  puts: [],
  node: 'slow-node',
  mode: 'global',
  version: 'v1.19.31',
  secret: 's3cr3t',
  delays: { 'slow-node': 850, 'fast-node': 30, DIRECT: 1, REJECT: 1 },
};
const mihomoServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const rawBody = Buffer.concat(chunks).toString();
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    mihomo.requests.push({ method: req.method, path: parsed.pathname, auth });
    const json = (status, data) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(data === undefined ? '' : JSON.stringify(data));
    };
    if (mihomo.secret && auth !== `Bearer ${mihomo.secret}`) {
      json(401, { message: 'Unauthorized' });
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/version') {
      json(200, { meta: true, version: mihomo.version });
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/configs') {
      json(200, { mode: mihomo.mode, port: 7891, 'socks-port': 7892, 'mixed-port': 7890 });
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/proxies') {
      const proxies = {
        GLOBAL: {
          name: 'GLOBAL',
          type: 'Selector',
          all: ['slow-node', 'fast-node', 'DIRECT', 'REJECT'],
          now: mihomo.node,
          alive: true,
        },
        '节点选择': {
          name: '节点选择',
          type: 'Selector',
          all: ['slow-node', 'fast-node', 'DIRECT'],
          now: mihomo.node,
          alive: true,
        },
        '🛑 全球拦截': {
          name: '🛑 全球拦截',
          type: 'Selector',
          all: ['REJECT', 'DIRECT'],
          now: 'REJECT',
          alive: true,
        },
        '🐟 漏网之鱼': {
          name: '🐟 漏网之鱼',
          type: 'Selector',
          all: ['slow-node', 'fast-node', 'DIRECT'],
          now: mihomo.node,
          alive: true,
        },
        'slow-node': { name: 'slow-node', type: 'Shadowsocks', alive: true },
        'fast-node': { name: 'fast-node', type: 'Vmess', alive: true },
        DIRECT: { name: 'DIRECT', type: 'Direct', alive: true },
        REJECT: { name: 'REJECT', type: 'Reject', alive: true },
      };
      json(200, { proxies });
      return;
    }
    if (req.method === 'GET' && parsed.pathname === '/rules') {
      const rules = [
        {
          index: 0,
          type: 'DomainSuffix',
          payload: 'ad.test',
          proxy: 'DIRECT',
          size: -1,
          extra: { disabled: true },
        },
        {
          index: 1,
          type: 'DomainSuffix',
          payload: 'ad.test',
          proxy: '🛑 全球拦截',
          size: -1,
          extra: { disabled: false },
        },
        {
          index: 2,
          type: 'DomainSuffix',
          payload: 'slow.test',
          proxy: '节点选择',
          size: -1,
          extra: { disabled: false },
        },
        {
          index: 3,
          type: 'DomainKeyword',
          payload: 'tracking',
          proxy: 'REJECT',
          size: -1,
          extra: { disabled: false },
        },
        {
          index: 4,
          type: 'IPCIDR',
          payload: '10.0.0.0/8',
          proxy: 'DIRECT',
          size: -1,
          extra: { disabled: false },
        },
        {
          index: 5,
          type: 'Match',
          payload: '',
          proxy: '🐟 漏网之鱼',
          size: -1,
          extra: { disabled: false },
        },
      ];
      json(200, { rules });
      return;
    }
    const groupDelay = parsed.pathname.match(/^\/group\/([^/]+)\/delay$/);
    if (req.method === 'GET' && groupDelay) {
      const group = decodeURIComponent(groupDelay[1]);
      if (group !== 'GLOBAL' && group !== '节点选择') {
        json(404, { message: 'group not found' });
        return;
      }
      if (!parsed.searchParams.get('url')) {
        json(400, { message: 'missing url' });
        return;
      }
      json(200, mihomo.delays);
      return;
    }
    const nodeDelay = parsed.pathname.match(/^\/proxies\/([^/]+)\/delay$/);
    if (req.method === 'GET' && nodeDelay) {
      const name = decodeURIComponent(nodeDelay[1]);
      if (!(name in mihomo.delays)) {
        json(404, { message: 'proxy not found' });
        return;
      }
      json(200, { delay: mihomo.delays[name] });
      return;
    }
    const putProxy = parsed.pathname.match(/^\/proxies\/([^/]+)$/);
    if (req.method === 'PUT' && putProxy) {
      const name = decodeURIComponent(putProxy[1]);
      let body = {};
      try {
        body = JSON.parse(rawBody || '{}');
      } catch (_) {}
      if (name !== 'GLOBAL' && name !== '节点选择') {
        json(404, { message: 'group not found' });
        return;
      }
      if (!body.name) {
        json(400, { message: 'missing name' });
        return;
      }
      mihomo.node = String(body.name);
      mihomo.puts.push({ group: name, name: String(body.name), auth });
      res.writeHead(204);
      res.end();
      return;
    }
    json(404, { message: `not found: ${req.method} ${parsed.pathname}` });
  });
});

let context;
const pageErrors = [];

async function rpc(page, payload) {
  return page.evaluate(async (msg) => {
    return await chrome.runtime.sendMessage(msg);
  }, payload);
}

async function getProxySettings(page) {
  return page.evaluate(async () => {
    return await chrome.proxy.settings.get({ incognito: false });
  });
}

async function waitFor(fn, { timeout = 8000, interval = 100, label = 'condition' } = {}) {
  const start = Date.now();
  let lastErr;
  while (Date.now() - start < timeout) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(interval);
  }
  throw new Error(`timeout waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

try {
  directPort = await listen(directServer);
  // Port 7891 may be occupied by the user's real proxy (e.g. mihomo); the
  // mocks use ephemeral ports and the test configures them explicitly.
  const proxyPort = await listen(proxyServer);
  const socksPort = await new Promise((resolve, reject) => {
    socksServer.once('error', reject);
    socksServer.listen(0, '127.0.0.1', () => resolve(socksServer.address().port));
  });
  const mihomoPort = await listen(mihomoServer);
  console.log(
    `mock direct on ${directPort}, mock proxy on ${proxyPort}, mock socks5 on ${socksPort}, mock mihomo api on ${mihomoPort}`
  );

  context = await chromium.launchPersistentContext(PROFILE_DIR, {
    headless: true,
    executablePath: '/usr/bin/chromium',
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      '--host-resolver-rules=MAP slow.test 127.0.0.1, MAP slow2.test 127.0.0.1, MAP slow3.test 127.0.0.1, MAP fast.test 127.0.0.1, MAP manual.test 127.0.0.1, MAP sockslow.test 127.0.0.1, MAP page.test 127.0.0.1, MAP res.test 127.0.0.1, MAP slowres.test 127.0.0.1',
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--no-first-run',
      '--no-default-browser-check',
    ],
  });

  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20000 });
  const extensionId = new URL(sw.url()).host;
  console.log('extension id:', extensionId);

  const extPage = await context.newPage();
  extPage.on('pageerror', (err) => pageErrors.push(`pageerror: ${err.message}`));
  extPage.on('console', (msg) => {
    if (msg.type() === 'error') pageErrors.push(`console: ${msg.text()}`);
  });
  await extPage.goto(`chrome-extension://${extensionId}/popup.html`);

  // Popup loads, Rust WASM core initializes, and defaults are shown.
  await waitFor(async () => (await extPage.locator('#daemonText').textContent()) === 'WASM 就绪', {
    label: 'WASM ready pill',
  });
  assert.equal(await extPage.locator('#upstreamInput').inputValue(), 'http://127.0.0.1:7891');
  const footer = await extPage.locator('#addrText').textContent();
  assert.match(footer, /WASM 0\.4\.0/);
  console.log('popup loaded, defaults:', await extPage.locator('#upstreamInput').inputValue(), footer);

  // Default state: only the current-page card is expanded; the others are collapsed.
  const currentCard = extPage.locator('#currentCard');
  const configCard = extPage.locator('#configCard');
  const probesCard = extPage.locator('#probesCard');
  const rulesCard = extPage.locator('#rulesCard');
  assert.doesNotMatch(await currentCard.getAttribute('class'), /collapsed/);
  assert.match(await configCard.getAttribute('class'), /collapsed/);
  assert.match(await probesCard.getAttribute('class'), /collapsed/);
  assert.match(await rulesCard.getAttribute('class'), /collapsed/);
  assert.equal(await extPage.locator('#upstreamInput').isVisible(), false);

  // Cards collapse/expand by clicking the header or chevron, and state persists.
  await currentCard.locator('.collapse-toggle').click();
  assert.match(await currentCard.getAttribute('class'), /collapsed/);
  assert.equal(await extPage.locator('#tabHost').isVisible(), false);
  await currentCard.locator('.collapsible-head .label').click();
  assert.doesNotMatch(await currentCard.getAttribute('class'), /collapsed/);
  assert.equal(await extPage.locator('#tabHost').isVisible(), true);

  await configCard.locator('.collapsible-head .label').click();
  assert.doesNotMatch(await configCard.getAttribute('class'), /collapsed/);
  assert.equal(await extPage.locator('#upstreamInput').isVisible(), true);
  await configCard.locator('.collapse-toggle').click();
  assert.match(await configCard.getAttribute('class'), /collapsed/);
  await extPage.reload();
  await waitFor(async () => (await extPage.locator('#daemonText').textContent()) === 'WASM 就绪', {
    label: 'WASM ready after reload',
  });
  assert.match(await extPage.locator('#configCard').getAttribute('class'), /collapsed/);
  await extPage.locator('#configCard .collapse-toggle').click();
  assert.doesNotMatch(await extPage.locator('#configCard').getAttribute('class'), /collapsed/);
  console.log('card collapse/expand + defaults + persistence ok');

  // SOCKS5 default port 7892 (omitted port gets normalized by Rust/WASM).
  await extPage.locator('#upstreamInput').fill('socks5://127.0.0.1');
  await extPage.locator('#saveConfigBtn').click();
  await waitFor(async () => (await extPage.locator('#upstreamInput').inputValue()) === 'socks5://127.0.0.1:7892', {
    label: 'socks5 default port normalized',
  });
  const storedSocks = await extPage.evaluate(async () => {
    const all = await chrome.storage.local.get('netproxy_state');
    return all.netproxy_state.config.upstream;
  });
  assert.equal(storedSocks, 'socks5://127.0.0.1:7892');
  console.log('socks5 default normalized to', storedSocks);

  // Preset buttons switch back to HTTP 7891.
  await extPage.locator('#presetHttp').click();
  assert.equal(await extPage.locator('#upstreamInput').inputValue(), 'http://127.0.0.1:7891');
  await extPage.locator('#saveConfigBtn').click();
  await waitFor(async () => (await extPage.locator('#upstreamInput').inputValue()) === 'http://127.0.0.1:7891', {
    label: 'http preset saved',
  });
  await waitFor(async () => (await extPage.locator('#configMsg').textContent()) === '已保存', {
    label: 'config saved message',
  });

  // Point upstream at the local mock proxy for deterministic routing checks.
  const mockUpstream = `http://127.0.0.1:${proxyPort}`;
  await extPage.locator('#upstreamInput').fill(mockUpstream);
  await extPage.locator('#saveConfigBtn').click();
  await waitFor(async () => (await extPage.locator('#upstreamInput').inputValue()) === mockUpstream, {
    label: 'mock upstream saved',
  });

  // Enable mihomo mode with the mock external-controller API (default port 9090
  // is used when omitted; test port is explicit and scheme-less to exercise
  // Rust/WASM normalization).
  assert.equal(await extPage.locator('#mihomoState').textContent(), '未启用');
  // The preset enables mihomo mode and fills the default 9090 API address.
  await extPage.locator('#presetMihomo').click();
  assert.equal(await extPage.locator('#mihomoToggle').isChecked(), true);
  assert.equal(await extPage.locator('#mihomoApiInput').inputValue(), 'http://127.0.0.1:9090');
  await extPage.locator('#mihomoApiInput').fill(`127.0.0.1:${mihomoPort}`);
  await extPage.locator('#mihomoSecretInput').fill(mihomo.secret);
  await extPage.locator('#saveConfigBtn').click();
  const normalizedMihomoApi = `http://127.0.0.1:${mihomoPort}`;
  await waitFor(
    async () => (await extPage.locator('#mihomoApiInput').inputValue()) === normalizedMihomoApi,
    { label: 'mihomo api normalized + saved' }
  );
  await waitFor(
    async () => (await extPage.locator('#mihomoStatusText').textContent()).includes('v1.19.31'),
    { timeout: 8000, label: 'mihomo status connected' }
  );
  const mihomoStatusText = await extPage.locator('#mihomoStatusText').textContent();
  assert.match(mihomoStatusText, /模式 global/);
  assert.match(mihomoStatusText, /分组 GLOBAL/);
  assert.match(mihomoStatusText, /当前节点 slow-node/);
  assert.equal(await extPage.locator('#mihomoState').textContent(), '已连接');
  const mihomoGroupOptions = await extPage.locator('#mihomoGroupSelect option').allTextContents();
  assert.ok(mihomoGroupOptions.includes('GLOBAL'), `group options: ${mihomoGroupOptions}`);
  assert.ok(mihomoGroupOptions.includes('节点选择'), `group options: ${mihomoGroupOptions}`);
  const mihomoCfg = await extPage.evaluate(async () => {
    const all = await chrome.storage.local.get('netproxy_state');
    return all.netproxy_state.config;
  });
  assert.equal(mihomoCfg.mihomo_enabled, true);
  assert.equal(mihomoCfg.mihomo_api, normalizedMihomoApi);
  assert.equal(mihomoCfg.mihomo_secret, mihomo.secret);
  assert.match(mihomoCfg.mihomo_group, /^$/);
  assert.ok(
    mihomo.requests.length >= 3 &&
      mihomo.requests.every((r) => r.auth === `Bearer ${mihomo.secret}`),
    `mihomo API mock did not receive authenticated requests: ${JSON.stringify(mihomo.requests)}`
  );
  // Explicit refresh RPC also works.
  const mihomoRefreshRes = await rpc(extPage, { type: 'mihomo-refresh' });
  assert.equal(mihomoRefreshRes.ok, true);
  assert.equal(mihomoRefreshRes.mihomo.ok, true);
  assert.equal(mihomoRefreshRes.mihomo.group, 'GLOBAL');
  assert.equal(mihomoRefreshRes.mihomo.node, 'slow-node');
  console.log('mihomo status:', mihomoStatusText);

  // Test mihomo /rules via the popup: an ad domain resolves through the ad
  // group to REJECT, a normal domain matches its suffix rule, and a keyword
  // rule hits REJECT directly. Input without a scheme is normalized.
  assert.equal(await extPage.locator('#mihomoRuleBtn').isDisabled(), false);
  await extPage.locator('#mihomoRuleInput').fill('ad.test/banner');
  await extPage.locator('#mihomoRuleBtn').click();
  await waitFor(async () => {
    const text = await extPage.locator('#mihomoRuleResult').textContent();
    return text.includes('DomainSuffix ad.test') && text.includes('🛑 全球拦截') && text.includes('REJECT');
  }, { label: 'mihomo ad rule result' });
  const adRuleText = await extPage.locator('#mihomoRuleResult').textContent();
  assert.match(adRuleText, /命中规则 #1/);
  assert.match(adRuleText, /广告规则 · 已拦截/);
  assert.match(await extPage.locator('#mihomoRuleResult').getAttribute('class'), /ad/);
  console.log('mihomo ad rule test:', adRuleText);

  const normalRule = await rpc(extPage, {
    type: 'mihomo-test-rule',
    url: 'https://slow.test/page',
  });
  assert.equal(normalRule.ok, true, normalRule.error);
  assert.equal(normalRule.result.host, 'slow.test');
  assert.equal(normalRule.result.matched.index, 2);
  assert.equal(normalRule.result.matched.payload, 'slow.test');
  assert.equal(normalRule.result.matched.target, '节点选择');
  assert.deepEqual(normalRule.result.matched.chain, ['节点选择', 'slow-node']);
  assert.equal(normalRule.result.matched.action, 'slow-node');
  assert.equal(normalRule.result.matched.ad, false);

  const keywordRule = await rpc(extPage, {
    type: 'mihomo-test-rule',
    url: 'https://sub.tracking.example/x',
  });
  assert.equal(keywordRule.ok, true, keywordRule.error);
  assert.equal(keywordRule.result.matched.type, 'DomainKeyword');
  assert.equal(keywordRule.result.matched.action, 'REJECT');
  assert.equal(keywordRule.result.matched.ad, true);
  console.log('mihomo rule tests:', JSON.stringify({
    normal: normalRule.result.matched,
    keyword: keywordRule.result.matched,
  }));

  // Probe a slow URL: direct should be marked poor, upstream proxy good, and
  // mihomo mode should switch GLOBAL from slow-node to fast-node via the API.
  const slowUrl = `http://slow.test:${directPort}/slow`;
  const slowRes = await rpc(extPage, { type: 'probe', url: slowUrl });
  assert.equal(slowRes.ok, true, `probe failed: ${slowRes.error || ''}`);
  assert.equal(slowRes.probe.poor, true);
  assert.equal(slowRes.probe.recommended, 'proxy');
  assert.equal(slowRes.probe.proxy.ok, true);
  assert.ok(slowRes.probe.direct.rtt_ms >= 1500, `direct rtt ${slowRes.probe.direct.rtt_ms}`);
  assert.ok(slowRes.probe.proxy.rtt_ms < 1000, `proxy rtt ${slowRes.probe.proxy.rtt_ms}`);
  assert.ok(slowRes.probe.mihomo, 'probe did not include mihomo info');
  assert.equal(slowRes.probe.mihomo.ok, true, slowRes.probe.mihomo.error);
  assert.equal(slowRes.probe.mihomo.group, 'GLOBAL');
  assert.equal(slowRes.probe.mihomo.previous, 'slow-node');
  assert.equal(slowRes.probe.mihomo.node, 'fast-node');
  assert.equal(slowRes.probe.mihomo.switched, true);
  assert.equal(slowRes.probe.mihomo.delay_ms, 30);
  assert.ok(slowRes.probe.mihomo_rule, 'probe did not include mihomo rule info');
  assert.equal(slowRes.probe.mihomo_rule.matched.index, 2);
  assert.equal(slowRes.probe.mihomo_rule.matched.payload, 'slow.test');
  assert.equal(slowRes.probe.mihomo_rule.matched.ad, false);
  assert.equal(slowRes.probe.mihomo_rule.matched.action, 'fast-node');
  assert.equal(mihomo.node, 'fast-node');
  assert.equal(mihomo.puts.length, 1);
  assert.equal(mihomo.puts[0].group, 'GLOBAL');
  assert.equal(mihomo.puts[0].name, 'fast-node');
  assert.ok(
    mihomo.requests.some((r) => r.method === 'GET' && r.path === '/group/GLOBAL/delay'),
    'mihomo group delay endpoint was not used'
  );
  console.log('slow probe:', JSON.stringify({
    poor: slowRes.probe.poor,
    direct: slowRes.probe.direct.rtt_ms,
    proxy: slowRes.probe.proxy.rtt_ms,
    reason: slowRes.probe.reason,
    mihomo: slowRes.probe.mihomo,
  }));

  assert.ok(
    proxyHits.some((h) => h.method === 'HEAD' && String(h.url).includes('slow.test')),
    `proxy did not see HEAD probe: ${JSON.stringify(proxyHits)}`
  );

  // PAC now routes slow.test through HTTP 127.0.0.1:7891.
  const settings = await getProxySettings(extPage);
  assert.equal(settings.value.mode, 'pac_script');
  const pac = settings.value.pacScript.data;
  assert.match(pac, new RegExp(`PROXY 127\\.0\\.0\\.1:${proxyPort}; DIRECT`));
  assert.match(pac, /"slow\.test"/);

  // Navigating to slow.test goes through the proxy.
  const navPage = await context.newPage();
  await navPage.goto(slowUrl, { waitUntil: 'domcontentloaded' });
  const slowBody = await navPage.locator('body').textContent();
  assert.match(slowBody, /PROXIED/, `slow navigation not proxied: ${slowBody}`);
  assert.ok(proxyHits.some((h) => h.method === 'GET' && String(h.url).includes('slow.test')));
  console.log('slow navigation:', slowBody);
  await navPage.close();

  // Probe a fast URL: direct good, no proxy probe, no mihomo node delay/PUT
  // (only rule evaluation), and not added to PAC.
  const mihomoRequestsBeforeFast = mihomo.requests.length;
  const fastUrl = `http://fast.test:${directPort}/fast`;
  const fastRes = await rpc(extPage, { type: 'probe', url: fastUrl });
  assert.equal(fastRes.ok, true);
  assert.equal(fastRes.probe.poor, false);
  assert.equal(fastRes.probe.recommended, 'direct');
  assert.equal(fastRes.probe.proxy, null);
  assert.equal(fastRes.probe.mihomo, null);
  assert.equal(fastRes.probe.mihomo_rule.matched.index, 5);
  assert.equal(fastRes.probe.mihomo_rule.matched.action, 'fast-node');
  const fastMihomoRequests = mihomo.requests.slice(mihomoRequestsBeforeFast);
  assert.ok(
    !fastMihomoRequests.some((r) => r.method === 'PUT' || r.path.includes('/delay')),
    `fast host should not trigger mihomo node switching: ${JSON.stringify(fastMihomoRequests)}`
  );
  console.log('fast probe:', JSON.stringify({ poor: fastRes.probe.poor, direct: fastRes.probe.direct.rtt_ms }));

  // Second slow host: current node is already the fastest, so mihomo must keep
  // it and not issue another PUT.
  const slow2Url = `http://slow2.test:${directPort}/slow`;
  const slow2Res = await rpc(extPage, { type: 'probe', url: slow2Url });
  assert.equal(slow2Res.ok, true, slow2Res.error);
  assert.equal(slow2Res.probe.poor, true);
  assert.equal(slow2Res.probe.mihomo.ok, true, slow2Res.probe.mihomo.error);
  assert.equal(slow2Res.probe.mihomo.node, 'fast-node');
  assert.equal(slow2Res.probe.mihomo.switched, false);
  assert.equal(mihomo.puts.length, 1);
  assert.equal(mihomo.node, 'fast-node');
  console.log('second slow probe kept node:', JSON.stringify(slow2Res.probe.mihomo));

  // Wrong secret: popup shows mihomo disconnected and the probe records the
  // API error, but routing through the upstream proxy still works.
  await extPage.locator('#mihomoSecretInput').fill('wrong-secret');
  await extPage.locator('#saveConfigBtn').click();
  await waitFor(
    async () => (await extPage.locator('#mihomoState').textContent()) === '未连接',
    { timeout: 8000, label: 'mihomo auth failure state' }
  );
  const deniedRes = await rpc(extPage, { type: 'probe', url: `http://slow3.test:${directPort}/slow` });
  assert.equal(deniedRes.ok, true);
  assert.equal(deniedRes.probe.poor, true);
  assert.equal(deniedRes.probe.recommended, 'proxy');
  assert.equal(deniedRes.probe.proxy.ok, true);
  assert.equal(deniedRes.probe.mihomo.ok, false);
  assert.match(deniedRes.probe.mihomo.error, /401/);
  assert.equal(deniedRes.probe.mihomo_rule, null);
  assert.equal(mihomo.puts.length, 1);
  await extPage.locator('#mihomoSecretInput').fill(mihomo.secret);
  await extPage.locator('#saveConfigBtn').click();
  await waitFor(
    async () => (await extPage.locator('#mihomoState').textContent()) === '已连接',
    { timeout: 8000, label: 'mihomo reconnected' }
  );
  console.log('mihomo auth failure handled + reconnected');
  const settings2 = await getProxySettings(extPage);
  const pac2 = settings2.value.pacScript.data;
  assert.ok(!pac2.includes('"fast.test"'));

  const navFast = await context.newPage();
  await navFast.goto(fastUrl, { waitUntil: 'domcontentloaded' });
  const fastBody = await navFast.locator('body').textContent();
  assert.match(fastBody, /DIRECT/, `fast navigation should be direct: ${fastBody}`);
  console.log('fast navigation:', fastBody);
  await navFast.close();

  // Detect URLs loaded by a page itself (script + image subresources on
  // different hosts), not just the main page host.
  const pageUrl = `http://page.test:${directPort}/page`;
  const navSubPage = await context.newPage();
  await navSubPage.goto(pageUrl, { waitUntil: 'domcontentloaded' });
  const subState = await waitFor(async () => {
    const st = await rpc(extPage, { type: 'get-state' });
    const byHost = new Map((st.probes || []).map((p) => [p.host, p]));
    const resProbe = byHost.get('res.test');
    const slowResProbe = byHost.get('slowres.test');
    if (!resProbe || !slowResProbe || !slowResProbe.proxy) return null;
    return { resProbe, slowResProbe };
  }, { timeout: 20000, interval: 300, label: 'subresource probes' });
  assert.equal(subState.resProbe.poor, false);
  assert.equal(subState.resProbe.recommended, 'direct');
  assert.equal(subState.slowResProbe.poor, true);
  assert.equal(subState.slowResProbe.recommended, 'proxy');
  assert.equal(subState.slowResProbe.proxy.ok, true);
  assert.ok(
    proxyHits.some((h) => h.method === 'HEAD' && String(h.url).includes('slowres.test')),
    'proxy did not probe slowres subresource'
  );
  const pacSub = (await getProxySettings(extPage)).value.pacScript.data;
  assert.match(pacSub, /"slowres\.test"/);
  assert.ok(!pacSub.includes('"res.test"'));

  // Popup "检测到的 URL" list shows the subresource hosts too.
  await extPage.locator('#probesCard .collapse-toggle').click();
  await waitFor(async () => {
    const text = await extPage.locator('#probeList').textContent();
    return (
      text.includes('slowres.test') &&
      text.includes('res.test') &&
      text.includes('mihomo: fast-node (已切换)') &&
      text.includes('mihomo 规则: #5 Match → 🐟 漏网之鱼 → fast-node')
    );
  }, { timeout: 6000, interval: 200, label: 'popup subresource list' });
  await extPage.locator('#probesCard .collapse-toggle').click();
  console.log('subresource detection:', JSON.stringify({
    fast: subState.resProbe.direct.rtt_ms,
    slow: subState.slowResProbe.direct.rtt_ms,
    slowProxy: subState.slowResProbe.proxy.rtt_ms,
  }));

  // Navigation to the poor subresource host is routed through the proxy.
  const navSlowRes = await context.newPage();
  await navSlowRes.goto(`http://slowres.test:${directPort}/slow-asset.svg`, { waitUntil: 'domcontentloaded' });
  const slowResBody = await navSlowRes.locator('body').textContent();
  assert.match(slowResBody, /PROXIED/, `subresource host navigation not proxied: ${slowResBody}`);
  await navSlowRes.close();
  await navSubPage.close();

  // Manual proxy rule for a fast host routes it through the proxy.
  const manualUrl = `http://manual.test:${directPort}/fast`;
  const ruleRes = await rpc(extPage, { type: 'set-rule', pattern: 'manual.test', action: 'proxy' });
  assert.equal(ruleRes.ok, true, ruleRes.error);
  const manualRule = ruleRes.state.rules.find((r) => r.pattern === 'manual.test');
  assert.ok(manualRule);
  const settings3 = await getProxySettings(extPage);
  assert.match(settings3.value.pacScript.data, /\["manual\.test", "proxy"\]/);
  const navManual = await context.newPage();
  await navManual.goto(manualUrl, { waitUntil: 'domcontentloaded' });
  const manualBody = await navManual.locator('body').textContent();
  assert.match(manualBody, /PROXIED/, `manual rule navigation not proxied: ${manualBody}`);
  console.log('manual rule navigation:', manualBody);
  await navManual.close();

  // Delete the manual rule and verify PAC generated by WASM no longer has it.
  const delRes = await rpc(extPage, { type: 'delete-rule', id: manualRule.id });
  assert.equal(delRes.ok, true);
  assert.equal(delRes.removed, true);
  const settings4 = await getProxySettings(extPage);
  assert.ok(!settings4.value.pacScript.data.includes('"manual.test"'));

  // Switch upstream to SOCKS5 and verify probing + PAC + navigation work.
  const socksUpstream = `socks5://127.0.0.1:${socksPort}`;
  await extPage.locator('#upstreamInput').fill(socksUpstream);
  await extPage.locator('#saveConfigBtn').click();
  await waitFor(async () => (await extPage.locator('#upstreamInput').inputValue()) === socksUpstream, {
    label: 'socks5 mock upstream saved',
  });
  const socksSlowUrl = `http://sockslow.test:${directPort}/slow`;
  const socksRes = await rpc(extPage, { type: 'probe', url: socksSlowUrl });
  assert.equal(socksRes.ok, true, socksRes.error);
  assert.equal(socksRes.probe.poor, true);
  assert.equal(socksRes.probe.recommended, 'proxy');
  assert.equal(socksRes.probe.proxy.ok, true);
  assert.ok(
    socksHits.some((h) => h.stage === 'connect' && h.host === 'sockslow.test' && h.port === directPort),
    `socks did not see CONNECT: ${JSON.stringify(socksHits)}`
  );
  const settingsSocks = await getProxySettings(extPage);
  const pacSocks = settingsSocks.value.pacScript.data;
  assert.match(pacSocks, new RegExp(`SOCKS5 127\\.0\\.0\\.1:${socksPort}; DIRECT`));
  assert.match(pacSocks, /"sockslow\.test"/);

  const navSocks = await context.newPage();
  await navSocks.goto(socksSlowUrl, { waitUntil: 'domcontentloaded' });
  const socksBody = await navSocks.locator('body').textContent();
  assert.match(socksBody, /SOCKS5/, `socks5 navigation not proxied: ${socksBody}`);
  console.log('socks5 probe + navigation:', socksBody);
  await navSocks.close();

  // All mihomo API calls used Bearer auth and the expected endpoints.
  const mihomoPaths = new Set(mihomo.requests.map((r) => `${r.method} ${r.path}`));
  for (const expected of [
    'GET /version',
    'GET /configs',
    'GET /proxies',
    'GET /rules',
    'GET /group/GLOBAL/delay',
    'PUT /proxies/GLOBAL',
  ]) {
    assert.ok(mihomoPaths.has(expected), `mihomo API call missing: ${expected}`);
  }

  // Badge reflects poor host count.
  const badgeText = await extPage.evaluate(async () => await chrome.action.getBadgeText({}));
  console.log('badge:', JSON.stringify(badgeText));
  if (badgeText !== undefined) assert.match(String(badgeText), /[1-9]/);

  // Toggle off clears browser proxy, toggle on restores the PAC.
  await extPage.locator('.switch .slider').click();
  await waitFor(async () => {
    const s = await getProxySettings(extPage);
    return !s.value || s.value.mode !== 'pac_script';
  }, { label: 'proxy cleared when disabled' });
  assert.equal(await extPage.evaluate(async () => {
    const all = await chrome.storage.local.get('netproxy_state');
    return all.netproxy_state.enabled;
  }), false);

  await extPage.locator('.switch .slider').click();
  await waitFor(async () => {
    const s = await getProxySettings(extPage);
    return s.value && s.value.mode === 'pac_script' && /"slow\.test"/.test(s.value.pacScript.data || '');
  }, { label: 'proxy restored when enabled' });
  assert.equal(await extPage.evaluate(async () => {
    const all = await chrome.storage.local.get('netproxy_state');
    return all.netproxy_state.enabled;
  }), true);
  console.log('enable/disable toggle ok');

  assert.deepEqual(pageErrors, [], `page errors: ${pageErrors.join('; ')}`);
  console.log('extension_e2e_test: all passed');
} finally {
  if (context) await context.close().catch(() => {});
  directServer.close();
  proxyServer.close();
  socksServer.close();
  mihomoServer.close();
  fs.rmSync(PROFILE_DIR, { recursive: true, force: true });
}
