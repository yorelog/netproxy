// netproxy background service worker.
// Browser event coordination and network probes; Rust/WASM handles host rules
// and PAC generation.

importScripts('wasm-bridge.js');

const STORAGE_KEY = 'netproxy_state';
const DEFAULT_MIHOMO_API = 'http://127.0.0.1:9090';
const DEFAULT_CONFIG = {
  upstream: '',
  auto_route: true,
  bad_rtt_ms: 1200,
  probe_timeout_ms: 5000,
  probe_interval_secs: 45,
  mihomo_enabled: false,
  mihomo_api: DEFAULT_MIHOMO_API,
  mihomo_secret: '',
  mihomo_group: '',
};

let state = null;
let stateReady = null;
let bootstrapPromise = null;
let wasmVersion = '';
let proxyError = '';
let upstreamCache = { raw: null, info: null };
let mihomoCache = { raw: null, info: null };
let mihomoStatus = {
  enabled: false,
  ok: false,
  url: '',
  version: '',
  mode: '',
  group: '',
  node: '',
  groups: [],
  http_port: null,
  socks_port: null,
  error: '',
  checked_at_ms: 0,
};
let mihomoStatusPromise = null;
let mihomoStatusPromiseKey = '';
let mihomoRulesCache = { key: '', at_ms: 0, rules: [] };
const MIHOMO_RULES_TTL_MS = 60000;
const MAX_PAGE_HOSTS = 500;
const MAX_TRACKED_PAGES = 30;

let saveChain = Promise.resolve();
let probeChain = Promise.resolve();
let applyChain = Promise.resolve();
const inflightProbes = new Map();
let activeTabId = null;
let pageHostsSaveTimer = null;
let proxyRefreshTimer = null;
const navigationRecoveryAt = new Map();

// Probe requests carry this token in their query string; the PAC routes only
// those requests to DIRECT / PROXY_ONLY while all other traffic keeps the
// normal routing. Generated per service-worker session.
function makeProbeToken() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '');
    }
  } catch (_) {
    // fall through
  }
  return (
    Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2) + Date.now().toString(36)
  );
}
const PROBE_TOKEN = makeProbeToken();

function defaultState() {
  return {
    enabled: true,
    config: { ...DEFAULT_CONFIG },
    rules: [],
    probes: {},
    page_hosts: {},
    stats: { checks_total: 0, checks_poor: 0 },
    started_at_ms: Date.now(),
  };
}

function normalizeHost(input) {
  return String(input || '')
    .trim()
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.$/, '');
}

function shouldProbeHost(host) {
  if (!host) return false;
  const h = normalizeHost(host);
  if (!h) return false;
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0') return false;
  if (h.startsWith('127.')) return false;
  if (h.endsWith('.local')) return false;
  return true;
}

function normalizePageHostRecords(records) {
  const entries = Object.entries(records || {})
    .filter(([tabId]) => /^\d+$/.test(tabId))
    .map(([tabId, record]) => {
      const allHosts = Array.isArray(record && record.hosts)
        ? Array.from(new Set(record.hosts.map(normalizeHost).filter(Boolean)))
        : [];
      return [
        tabId,
        {
          page_url: typeof (record && record.page_url) === 'string' ? record.page_url : '',
          hosts: allHosts.slice(0, MAX_PAGE_HOSTS),
          truncated: !!(record && record.truncated) || allHosts.length > MAX_PAGE_HOSTS,
          last_seen_ms: Number(record && record.last_seen_ms) || 0,
        },
      ];
    })
    .sort((a, b) => b[1].last_seen_ms - a[1].last_seen_ms)
    .slice(0, MAX_TRACKED_PAGES);
  return Object.fromEntries(entries);
}

function trimPageHostRecords() {
  const entries = Object.entries(state.page_hosts)
    .sort((a, b) => b[1].last_seen_ms - a[1].last_seen_ms)
    .slice(0, MAX_TRACKED_PAGES);
  state.page_hosts = Object.fromEntries(entries);
}

function addPageHost(record, host) {
  if (!host || record.hosts.includes(host)) return false;
  if (record.hosts.length >= MAX_PAGE_HOSTS) {
    if (record.truncated) return false;
    record.truncated = true;
    return true;
  }
  record.hosts.push(host);
  return true;
}

async function loadState() {
  if (state) return state;
  if (!stateReady) {
    stateReady = (async () => {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      const base = defaultState();
      const s = stored[STORAGE_KEY];
      if (s && typeof s === 'object') {
        state = {
          ...base,
          ...s,
          config: { ...base.config, ...(s.config || {}) },
          rules: Array.isArray(s.rules)
            ? s.rules.filter(
                (r) =>
                  r &&
                  typeof r.pattern === 'string' &&
                  (r.action === 'proxy' || r.action === 'direct')
              )
            : [],
          probes: s.probes && typeof s.probes === 'object' ? s.probes : {},
          page_hosts: normalizePageHostRecords(s.page_hosts),
          stats: { ...base.stats, ...(s.stats || {}) },
        };
      } else {
        state = base;
      }
      if (typeof state.enabled !== 'boolean') state.enabled = true;
      state.config = { ...base.config, ...state.config };
      if (typeof state.config.upstream !== 'string') state.config.upstream = '';
      if (typeof state.config.mihomo_enabled !== 'boolean') {
        state.config.mihomo_enabled = false;
      }
      if (
        typeof state.config.mihomo_api !== 'string' ||
        !state.config.mihomo_api.trim()
      ) {
        state.config.mihomo_api = DEFAULT_MIHOMO_API;
      }
      if (typeof state.config.mihomo_secret !== 'string') {
        state.config.mihomo_secret = '';
      }
      if (typeof state.config.mihomo_group !== 'string') {
        state.config.mihomo_group = '';
      }

      try {
        wasmVersion = await NetproxyWasm.init();
      } catch (err) {
        proxyError = `WASM 加载失败: ${err && err.message ? err.message : err}`;
        console.warn('[netproxy]', proxyError);
      }
      await refreshUpstreamCache();
      return state;
    })().catch((err) => {
      stateReady = null;
      throw err;
    });
  }
  return stateReady;
}

function saveState() {
  const snapshot = JSON.parse(JSON.stringify(state));
  saveChain = saveChain
    .then(() => chrome.storage.local.set({ [STORAGE_KEY]: snapshot }))
    .catch((err) => console.warn('[netproxy] save state failed:', err));
  return saveChain;
}

async function parseUpstreamSafe(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;
  try {
    const info = await NetproxyWasm.parseUpstream(trimmed);
    return info && info.ok ? info : null;
  } catch (_) {
    return null;
  }
}

async function refreshUpstreamCache() {
  const raw = state && state.config ? String(state.config.upstream || '').trim() : '';
  if (upstreamCache.raw === raw) return upstreamCache.info;
  const info = await parseUpstreamSafe(raw);
  upstreamCache = { raw, info };
  return info;
}

// ---------------------------------------------------------------------------

importScripts(
  'background/mihomo.js',
  'background/mihomo-rules.js',
  'background/proxy.js',
  'background/probe.js',
  'background/lifecycle.js'
);
