// Loads the Rust `netproxy` WebAssembly module and exposes a small JSON
// bridge. Works in the MV3 service worker, the popup, and Node (tests).
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
  root.NetproxyWasm = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8');

  let exportsRef = null;
  let initPromise = null;
  let versionText = '';

  function defaultWasmUrl() {
    if (
      typeof chrome !== 'undefined' &&
      chrome.runtime &&
      typeof chrome.runtime.getURL === 'function'
    ) {
      return chrome.runtime.getURL('wasm/netproxy.wasm');
    }
    return 'wasm/netproxy.wasm';
  }

  async function instantiateFromSource(url, source) {
    if (source) {
      const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
      const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const result = await WebAssembly.instantiate(copy, {});
      return result.instance.exports;
    }

    if (typeof WebAssembly.instantiateStreaming === 'function') {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`fetch wasm failed: HTTP ${res.status}`);
        const result = await WebAssembly.instantiateStreaming(res, {});
        return result.instance.exports;
      } catch (_) {
        // Fall back to arrayBuffer below (e.g. wrong MIME type).
      }
    }

    const res = await fetch(url);
    if (!res.ok) throw new Error(`fetch wasm failed: HTTP ${res.status}`);
    const bytes = await res.arrayBuffer();
    const result = await WebAssembly.instantiate(bytes, {});
    return result.instance.exports;
  }

  function readCString(ptr) {
    const mem = exportsRef.memory.buffer;
    const u8 = new Uint8Array(mem);
    let end = ptr;
    while (end < u8.length && u8[end] !== 0) end++;
    return decoder.decode(u8.subarray(ptr, end));
  }

  async function init(options) {
    if (exportsRef) return versionText;
    if (!initPromise) {
      const opts = options || {};
      const url = opts.url || defaultWasmUrl();
      initPromise = (async () => {
        const ex = await instantiateFromSource(url, opts.bytes);
        exportsRef = ex;
        const ptr = ex.core_version();
        try {
          versionText = readCString(ptr);
        } finally {
          ex.free_cstr(ptr);
        }
        return versionText;
      })().catch((err) => {
        initPromise = null;
        throw err;
      });
    }
    return initPromise;
  }

  function callRaw(name, payload) {
    if (!exportsRef) throw new Error('netproxy wasm core is not initialized');
    const ex = exportsRef;
    const input = encoder.encode(JSON.stringify(payload === undefined ? null : payload));
    const ptr = ex.alloc(input.length);
    if (!ptr) throw new Error('wasm alloc failed');
    try {
      new Uint8Array(ex.memory.buffer, ptr, input.length).set(input);
      const outPtr = ex[name](ptr, input.length);
      if (!outPtr) throw new Error(`wasm ${name} returned null`);
      try {
        return readCString(outPtr);
      } finally {
        ex.free_cstr(outPtr);
      }
    } finally {
      ex.dealloc(ptr, input.length);
    }
  }

  function callJson(name, payload) {
    return JSON.parse(callRaw(name, payload));
  }

  async function parseUpstream(input) {
    await init();
    return callJson('parse_upstream', { input: String(input === undefined || input === null ? '' : input) });
  }

  async function updateRule(rules, pattern, action) {
    await init();
    return callJson('update_rule', {
      rules: Array.isArray(rules) ? rules : [],
      pattern: String(pattern || ''),
      action: String(action || ''),
    });
  }

  async function removeRule(rules, id) {
    await init();
    return callJson('remove_rule', {
      rules: Array.isArray(rules) ? rules : [],
      id: Number(id),
    });
  }

  async function findRule(rules, host) {
    await init();
    return callJson('find_rule', {
      rules: Array.isArray(rules) ? rules : [],
      host: String(host || ''),
    });
  }

  async function classifyProbe(input) {
    await init();
    return callJson('classify_probe', input);
  }

  async function buildPac(input) {
    await init();
    return callRaw('build_pac', input);
  }

  async function parseMihomoApi(input) {
    await init();
    return callJson('parse_mihomo_api', {
      input: String(input === undefined || input === null ? '' : input),
    });
  }

  async function pickMihomoNode(input) {
    await init();
    return callJson('pick_mihomo_node', input || {});
  }

  async function matchMihomoRule(input) {
    await init();
    return callJson('match_mihomo_rule', input || {});
  }

  async function version() {
    return init();
  }

  return {
    init,
    version,
    parseUpstream,
    updateRule,
    removeRule,
    findRule,
    classifyProbe,
    buildPac,
    parseMihomoApi,
    pickMihomoNode,
    matchMihomoRule,
    constants: {
      DEFAULT_HTTP_PORT: 7891,
      DEFAULT_SOCKS5_PORT: 7892,
      DEFAULT_UPSTREAM: 'http://127.0.0.1:7891',
      DEFAULT_MIHOMO_API_PORT: 9090,
      DEFAULT_MIHOMO_API: 'http://127.0.0.1:9090',
    },
  };
});
