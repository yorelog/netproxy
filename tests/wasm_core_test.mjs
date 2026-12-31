// Tests the Rust WASM core through the same bridge the extension uses.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const NetproxyWasm = require('../extension/wasm-bridge.js');

const wasmBytes = fs.readFileSync(new URL('../extension/wasm/netproxy.wasm', import.meta.url));
const version = await NetproxyWasm.init({ bytes: wasmBytes });
console.log('core:', version);
assert.match(version, /netproxy 0\.4\.0 \(wasm\)/);

// --- upstream parsing ---
{
  const http = await NetproxyWasm.parseUpstream('http://127.0.0.1:24001');
  assert.equal(http.ok, true);
  assert.equal(http.scheme, 'http');
  assert.equal(http.port, 24001);
  assert.equal(http.url, 'http://127.0.0.1:24001');

  const socks = await NetproxyWasm.parseUpstream('socks5://127.0.0.1:24002');
  assert.equal(socks.ok, true);
  assert.equal(socks.scheme, 'socks5');
  assert.equal(socks.port, 24002);
  assert.equal(socks.url, 'socks5://127.0.0.1:24002');

  const socksh = await NetproxyWasm.parseUpstream('socks5h://127.0.0.1:1080');
  assert.equal(socksh.ok, true);
  assert.equal(socksh.scheme, 'socks5');
  assert.equal(socksh.port, 1080);

  const auth = await NetproxyWasm.parseUpstream('http://user:pass@127.0.0.1:24001');
  assert.equal(auth.ok, true);
  assert.equal(auth.username, 'user');
  assert.equal(auth.password, 'pass');
  assert.equal(auth.host, '127.0.0.1');

  const bad = await NetproxyWasm.parseUpstream('ftp://127.0.0.1');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /仅支持/);

  const missingPort = await NetproxyWasm.parseUpstream('http://127.0.0.1');
  assert.equal(missingPort.ok, false);
  assert.match(missingPort.error, /必须包含端口/);

  const badPort = await NetproxyWasm.parseUpstream('http://127.0.0.1:99999');
  assert.equal(badPort.ok, false);
}

// --- rules ---
{
  let res = await NetproxyWasm.updateRule([], 'https://Example.com/path', 'proxy');
  assert.equal(res.ok, true);
  assert.equal(res.rules.length, 1);
  assert.equal(res.rules[0].pattern, 'example.com');
  assert.equal(res.rules[0].action, 'proxy');
  assert.equal(res.rules[0].id, 1);

  res = await NetproxyWasm.updateRule(res.rules, 'slow.example.com', 'direct');
  assert.equal(res.rules.length, 2);

  const best = await NetproxyWasm.findRule(res.rules, 'slow.example.com');
  assert.equal(best.action, 'direct');
  const parent = await NetproxyWasm.findRule(res.rules, 'www.example.com');
  assert.equal(parent.pattern, 'example.com');

  res = await NetproxyWasm.updateRule(res.rules, 'example.com', 'auto');
  assert.equal(res.removed, 1);
  assert.equal(res.rules.length, 1);

  const removed = await NetproxyWasm.removeRule(res.rules, 2);
  assert.equal(removed.removed, true);
  assert.equal(removed.rules.length, 0);

  const invalid = await NetproxyWasm.updateRule([], 'bad<script>', 'proxy');
  assert.equal(invalid.ok, false);
}

// --- probe classification ---
{
  const slow = await NetproxyWasm.classifyProbe({
    host: 'slow.test',
    url: 'https://slow.test/',
    direct: { ok: true, rttMs: 2500, status: 200, error: null },
    proxy: { ok: true, rttMs: 120, status: 200, error: null },
    thresholdMs: 1200,
    upstreamConfigured: true,
  });
  assert.equal(slow.poor, true);
  assert.equal(slow.recommended, 'proxy');

  const fast = await NetproxyWasm.classifyProbe({
    host: 'fast.test',
    url: 'https://fast.test/',
    direct: { ok: true, rttMs: 80, status: 200, error: null },
    proxy: null,
    thresholdMs: 1200,
    upstreamConfigured: true,
  });
  assert.equal(fast.poor, false);
  assert.equal(fast.recommended, 'direct');

  const failedBoth = await NetproxyWasm.classifyProbe({
    host: 'down.test',
    url: 'https://down.test/',
    direct: { ok: false, rttMs: null, status: null, error: 'timeout' },
    proxy: { ok: false, rttMs: null, status: null, error: 'refused' },
    thresholdMs: 1200,
    upstreamConfigured: true,
  });
  assert.equal(failedBoth.poor, true);
  assert.equal(failedBoth.recommended, 'direct');
}

// --- PAC generation + execution ---
{
  const rules = [
    { id: 1, pattern: 'manual-proxy.test', action: 'proxy' },
    { id: 2, pattern: 'manual-direct.test', action: 'direct' },
    { id: 3, pattern: '*.wild.test', action: 'proxy' },
    { id: 4, pattern: 'manual-proxy.test', action: 'proxy' },
  ];
  // Remove duplicate pattern ids for a realistic list.
  const uniqueRules = [rules[0], rules[1], rules[2]];

  const pacHttp = await NetproxyWasm.buildPac({
    rules: uniqueRules,
    poorHosts: ['bad.test'],
    forcedHosts: ['resource.test'],
    autoRoute: true,
    proxyType: 'http',
    proxyHost: '127.0.0.1',
    proxyPort: 24001,
    probeToken: 'tok123',
  });
  assert.match(pacHttp, /var PROXY_FALLBACK = "PROXY 127\.0\.0\.1:24001; DIRECT";/);

  const findProxy = vm.runInNewContext(`${pacHttp}\nFindProxyForURL`, {});
  assert.equal(findProxy('https://manual-proxy.test/', 'manual-proxy.test'), 'PROXY 127.0.0.1:24001; DIRECT');
  assert.equal(findProxy('https://manual-direct.test/', 'manual-direct.test'), 'DIRECT');
  assert.equal(findProxy('https://a.wild.test/', 'a.wild.test'), 'PROXY 127.0.0.1:24001; DIRECT');
  assert.equal(findProxy('https://bad.test/', 'bad.test'), 'PROXY 127.0.0.1:24001; DIRECT');
  assert.equal(findProxy('https://resource.test/', 'resource.test'), 'PROXY 127.0.0.1:24001');
  assert.equal(findProxy('https://good.test/', 'good.test'), 'DIRECT');
  assert.equal(findProxy('http://localhost/', 'localhost'), 'DIRECT');
  assert.equal(findProxy('http://printer.local/', 'printer.local'), 'DIRECT');
  // Probe token overrides normal routing for that request only.
  assert.equal(
    findProxy('https://resource.test/?__netproxy_probe=tok123d', 'resource.test'),
    'DIRECT'
  );
  assert.equal(
    findProxy('https://good.test/?__netproxy_probe=tok123p', 'good.test'),
    'PROXY 127.0.0.1:24001'
  );
  assert.equal(
    findProxy('https://resource.test/?__netproxy_probe=wrongd', 'resource.test'),
    'PROXY 127.0.0.1:24001'
  );

  const pacNoUpstream = await NetproxyWasm.buildPac({
    poorHosts: ['slow.test'],
    autoRoute: true,
  });
  const findProxyNoUpstream = vm.runInNewContext(`${pacNoUpstream}\nFindProxyForURL`, {});
  assert.equal(findProxyNoUpstream('https://slow.test/', 'slow.test'), 'DIRECT');

  const pacSocks = await NetproxyWasm.buildPac({
    rules: [],
    poorHosts: ['bad.test'],
    autoRoute: true,
    proxyType: 'socks5',
    proxyHost: '127.0.0.1',
    proxyPort: 24002,
  });
  assert.match(pacSocks, /SOCKS5 127\.0\.0\.1:24002/);

  const pacDisabledAuto = await NetproxyWasm.buildPac({
    rules: [],
    poorHosts: ['bad.test'],
    autoRoute: false,
    proxyType: 'socks5',
    proxyHost: '127.0.0.1',
    proxyPort: 24002,
  });
  const findProxy2 = vm.runInNewContext(`${pacDisabledAuto}\nFindProxyForURL`, {});
  assert.equal(findProxy2('https://bad.test/', 'bad.test'), 'DIRECT');
}

// --- mihomo API parsing ---
{
  const bare = await NetproxyWasm.parseMihomoApi('127.0.0.1');
  assert.equal(bare.ok, true);
  assert.equal(bare.url, 'http://127.0.0.1:9090');
  assert.equal(bare.host, '127.0.0.1');
  assert.equal(bare.port, 9090);
  assert.equal(bare.secret, undefined);

  const full = await NetproxyWasm.parseMihomoApi('http://127.0.0.1:9090');
  assert.equal(full.ok, true);
  assert.equal(full.url, 'http://127.0.0.1:9090');

  const withSecret = await NetproxyWasm.parseMihomoApi('http://:s3cr3t@127.0.0.1:9090');
  assert.equal(withSecret.ok, true);
  assert.equal(withSecret.url, 'http://127.0.0.1:9090');
  assert.equal(withSecret.secret, 's3cr3t');

  const userSecret = await NetproxyWasm.parseMihomoApi('http://s3cr3t@localhost');
  assert.equal(userSecret.ok, true);
  assert.equal(userSecret.url, 'http://localhost:9090');
  assert.equal(userSecret.secret, 's3cr3t');

  const customPort = await NetproxyWasm.parseMihomoApi('https://mihomo.lan:9443/');
  assert.equal(customPort.ok, true);
  assert.equal(customPort.url, 'https://mihomo.lan:9443');

  const badScheme = await NetproxyWasm.parseMihomoApi('ftp://127.0.0.1:9090');
  assert.equal(badScheme.ok, false);
  assert.equal((await NetproxyWasm.parseMihomoApi('')).ok, false);
  assert.equal((await NetproxyWasm.parseMihomoApi('http://127.0.0.1:99999')).ok, false);
}

// --- mihomo node selection ---
{
  const switched = await NetproxyWasm.pickMihomoNode({
    delays: { DIRECT: 1, REJECT: 1, 'slow-node': 900, 'fast-node': 40, dead: null },
    current: 'slow-node',
    minImproveRatio: 0.15,
  });
  assert.equal(switched.ok, true);
  assert.equal(switched.switch, true);
  assert.equal(switched.node, 'fast-node');
  assert.equal(switched.delay_ms, 40);
  assert.equal(switched.current_delay_ms, 900);

  const kept = await NetproxyWasm.pickMihomoNode({
    delays: { a: 110, b: 100 },
    current: 'a',
    minImproveRatio: 0.15,
  });
  assert.equal(kept.ok, true);
  assert.equal(kept.switch, false);
  assert.equal(kept.node, 'a');
  assert.equal(kept.delay_ms, 110);

  const fresh = await NetproxyWasm.pickMihomoNode({
    delays: { a: 110, b: 100 },
    current: '',
    minImproveRatio: 0.15,
  });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.switch, true);
  assert.equal(fresh.node, 'b');

  const none = await NetproxyWasm.pickMihomoNode({
    delays: { DIRECT: 5, REJECT: 6, dead: null, zero: 0 },
    current: 'old',
    minImproveRatio: 0.15,
  });
  assert.equal(none.ok, false);
  assert.equal(none.switch, false);
}

// --- mihomo rules config matching (/rules) ---
{
  const rules = [
    { index: 0, type: 'DomainSuffix', payload: 'ad.test', proxy: 'DIRECT', extra: { disabled: true } },
    { index: 1, type: 'DomainSuffix', payload: 'ad.test', proxy: '🛑 全球拦截' },
    { index: 2, type: 'DomainKeyword', payload: 'tracking', proxy: 'REJECT' },
    { index: 3, type: 'IPCIDR', payload: '10.0.0.0/8', proxy: 'DIRECT' },
    { index: 4, type: 'DomainWildcard', payload: '*.wild.test', proxy: 'DIRECT' },
    { index: 5, type: 'ProcessName', payload: 'curl', proxy: 'DIRECT' },
    { index: 6, type: 'Match', payload: '', proxy: '🐟 漏网之鱼' },
  ];

  const ad = await NetproxyWasm.matchMihomoRule({
    url: 'https://api.ad.test/banner',
    rules,
  });
  assert.equal(ad.ok, true);
  assert.equal(ad.host, 'api.ad.test');
  assert.equal(ad.rules_count, rules.length);
  assert.equal(ad.matched.index, 1);
  assert.equal(ad.matched.type, 'DomainSuffix');
  assert.equal(ad.matched.payload, 'ad.test');
  assert.equal(ad.matched.target, '🛑 全球拦截');

  const keyword = await NetproxyWasm.matchMihomoRule({
    url: 'https://my-tracking-host.example/x',
    rules,
  });
  assert.equal(keyword.matched.index, 2);
  assert.equal(keyword.matched.target, 'REJECT');

  const wildcard = await NetproxyWasm.matchMihomoRule({ host: 'a.wild.test', rules });
  assert.equal(wildcard.matched.index, 4);

  const ip = await NetproxyWasm.matchMihomoRule({ host: '10.1.2.3', rules });
  assert.equal(ip.matched.index, 3);
  assert.equal(ip.skipped, 0);

  const fallback = await NetproxyWasm.matchMihomoRule({ host: 'unknown.example', rules });
  assert.equal(fallback.matched.index, 6);
  assert.equal(fallback.skipped, 2);

  const empty = await NetproxyWasm.matchMihomoRule({ host: 'unknown.example', rules: [] });
  assert.equal(empty.ok, true);
  assert.equal(empty.matched, null);

  const invalid = await NetproxyWasm.matchMihomoRule({ url: '', host: '', rules: [] });
  assert.equal(invalid.ok, false);
}

console.log('wasm_core_test: all passed');
