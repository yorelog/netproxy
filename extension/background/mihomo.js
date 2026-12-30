// mihomo (Clash Meta) external-controller API support
// ---------------------------------------------------------------------------

function emptyMihomoStatus(enabled) {
  return {
    enabled: !!enabled,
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
}

async function refreshMihomoCache() {
  const raw =
    (state && state.config ? String(state.config.mihomo_api || '').trim() : '') ||
    DEFAULT_MIHOMO_API;
  const secret = state && state.config ? String(state.config.mihomo_secret || '') : '';
  const key = `${raw}\n${secret}`;
  if (mihomoCache.raw === key) return mihomoCache.info;
  let parsed = null;
  try {
    const info = await NetproxyWasm.parseMihomoApi(raw);
    if (info && info.ok) parsed = info;
  } catch (_) {
    parsed = null;
  }
  const info = parsed
    ? {
        url: parsed.url,
        host: parsed.host,
        port: parsed.port,
        secret: secret || parsed.secret || '',
      }
    : null;
  mihomoCache = { raw: key, info };
  return info;
}

async function mihomoFetch(path, { method = 'GET', body, timeoutMs = 3000 } = {}) {
  const info = await refreshMihomoCache();
  if (!info) throw new Error('mihomo API 地址无效');
  const controller = new AbortController();
  const limit = Math.max(300, Number(timeoutMs) || 3000);
  const timer = setTimeout(() => controller.abort(), limit);
  try {
    const headers = { Accept: 'application/json' };
    if (info.secret) headers.Authorization = `Bearer ${info.secret}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(`${info.url}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      cache: 'no-store',
      credentials: 'omit',
    });
    const text = await res.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch (_) {
        data = null;
      }
    }
    if (!res.ok) {
      const detail = data && (data.message || data.error) ? `: ${data.message || data.error}` : '';
      throw new Error(`HTTP ${res.status}${detail}`);
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') throw new Error(`请求超时 (${limit}ms)`);
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function listMihomoGroups(proxiesMap) {
  return Object.values(proxiesMap || {})
    .filter((p) => p && typeof p.name === 'string' && Array.isArray(p.all))
    .map((p) => ({ name: p.name, type: p.type || '', now: p.now || '' }));
}

function pickMihomoGroupName(proxiesMap, mode, configured) {
  const groups = Object.values(proxiesMap || {}).filter(
    (p) => p && typeof p.name === 'string' && Array.isArray(p.all)
  );
  const byName = new Map(groups.map((g) => [g.name, g]));
  if (configured) return byName.has(configured) ? configured : '';
  if (mode === 'global' && byName.has('GLOBAL')) return 'GLOBAL';
  const selectors = groups.filter(
    (g) => typeof g.type !== 'string' || /^selector$/i.test(g.type)
  );
  if (selectors.length) return selectors[0].name;
  return groups.length ? groups[0].name : '';
}

function mihomoListenerPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : null;
}

async function ensureMihomoStatus(maxAgeMs = 10000, { force = false } = {}) {
  const enabled = !!(state && state.config && state.config.mihomo_enabled);
  if (!enabled) {
    mihomoStatus = emptyMihomoStatus(false);
    return mihomoStatus;
  }
  const now = Date.now();
  if (
    !force &&
    mihomoStatus.enabled &&
    now - (mihomoStatus.checked_at_ms || 0) < maxAgeMs
  ) {
    return mihomoStatus;
  }
  const key = [
    state.config.mihomo_api || DEFAULT_MIHOMO_API,
    state.config.mihomo_secret || '',
    state.config.mihomo_group || '',
    state.config.mihomo_enabled ? '1' : '0',
  ].join('\n');
  if (mihomoStatusPromise) {
    if (mihomoStatusPromiseKey === key) return mihomoStatusPromise;
    // Config changed mid-flight: wait for the old request, then refresh with
    // the new settings so stale results never overwrite the new status.
    return mihomoStatusPromise
      .catch(() => {})
      .then(() => ensureMihomoStatus(maxAgeMs, { force }));
  }

  mihomoStatusPromiseKey = key;
  const run = (async () => {
    const info = await refreshMihomoCache();
    if (!info) {
      mihomoStatus = {
        ...emptyMihomoStatus(true),
        error: 'mihomo API 地址无效',
        checked_at_ms: Date.now(),
      };
      return mihomoStatus;
    }
    try {
      const [ver, configs, proxiesResp] = await Promise.all([
        mihomoFetch('/version', { timeoutMs: 2500 }),
        mihomoFetch('/configs', { timeoutMs: 2500 }),
        mihomoFetch('/proxies', { timeoutMs: 4000 }),
      ]);
      const proxiesMap = proxiesResp && proxiesResp.proxies ? proxiesResp.proxies : {};
      const mode = configs && configs.mode ? String(configs.mode) : '';
      const group = pickMihomoGroupName(
        proxiesMap,
        mode,
        String(state.config.mihomo_group || '').trim()
      );
      const groupObj = group ? proxiesMap[group] : null;
      const mixedPort = mihomoListenerPort(configs && configs['mixed-port']);
      mihomoStatus = {
        enabled: true,
        ok: true,
        url: info.url,
        version: ver && ver.version ? String(ver.version) : '',
        mode,
        group: group || '',
        node: groupObj && groupObj.now ? String(groupObj.now) : '',
        groups: listMihomoGroups(proxiesMap),
        http_port: mihomoListenerPort(configs && configs.port) || mixedPort,
        socks_port: mihomoListenerPort(configs && configs['socks-port']) || mixedPort,
        error: '',
        checked_at_ms: Date.now(),
      };
    } catch (err) {
      mihomoStatus = {
        ...emptyMihomoStatus(true),
        url: info.url,
        error: err && err.message ? String(err.message) : String(err),
        checked_at_ms: Date.now(),
      };
    }
    return mihomoStatus;
  })();
  mihomoStatusPromise = run;
  run.finally(() => {
    if (mihomoStatusPromise === run) {
      mihomoStatusPromise = null;
      mihomoStatusPromiseKey = '';
    }
  });
  return run;
}

function isBuiltinMihomoNode(name) {
  return /^(DIRECT|REJECT|REJECT-DROP|PASS|COMPATIBLE)$/i.test(String(name || '').trim());
}

// Ask mihomo to latency-test every node in the group against the target URL.
async function testMihomoGroupDelays(group, url, timeoutMs) {
  const timeout = Math.max(1000, Number(timeoutMs) || 5000);
  const qs = `url=${encodeURIComponent(url)}&timeout=${timeout}`;
  try {
    const delays = await mihomoFetch(`/group/${encodeURIComponent(group)}/delay?${qs}`, {
      timeoutMs: timeout + 2000,
    });
    if (delays && typeof delays === 'object') return delays;
  } catch (err) {
    // Older builds may not expose /group/{name}/delay; fall back to per-node tests.
    if (!/HTTP 40[45]/.test(String(err && err.message ? err.message : err))) throw err;
  }
  const proxiesResp = await mihomoFetch('/proxies', { timeoutMs: 3000 });
  const proxiesMap = (proxiesResp && proxiesResp.proxies) || {};
  const groupObj = proxiesMap[group];
  const all = groupObj && Array.isArray(groupObj.all) ? groupObj.all : [];
  const names = all.filter(
    (n) => typeof n === 'string' && n && !isBuiltinMihomoNode(n)
  );
  if (!names.length) throw new Error('mihomo 分组内没有可选节点');
  const delays = {};
  for (const name of names) {
    try {
      const r = await mihomoFetch(
        `/proxies/${encodeURIComponent(name)}/delay?${qs}`,
        { timeoutMs: timeout + 2000 }
      );
      if (r && typeof r.delay === 'number' && r.delay > 0) delays[name] = r.delay;
    } catch (_) {
      // ignore unreachable node in fallback mode
    }
  }
  return delays;
}

// When direct connectivity is poor and mihomo mode is enabled, let mihomo
// latency-test the nodes of the selected group for this URL and switch to the
// fastest one. Rust/WASM decides whether the improvement is worth switching.
async function optimizeMihomoForProbe(url, cfg) {
  const result = {
    ok: false,
    group: '',
    node: '',
    previous: '',
    delay_ms: null,
    switched: false,
    error: '',
  };
  const status = await ensureMihomoStatus(0, { force: true });
  if (!status.ok) {
    result.error = status.error || 'mihomo API 不可用';
    return result;
  }
  if (!status.group) {
    const wanted = String(cfg.mihomo_group || '').trim();
    result.error = wanted ? `mihomo 分组不存在: ${wanted}` : '未找到可切换的 mihomo 分组';
    return result;
  }
  result.group = status.group;
  result.previous = status.node || '';
  try {
    const delays = await testMihomoGroupDelays(status.group, url, cfg.probe_timeout_ms);
    const pick = await NetproxyWasm.pickMihomoNode({
      delays: delays || {},
      current: status.node || '',
      minImproveRatio: 0.15,
    });
    if (!pick || !pick.ok) {
      throw new Error((pick && pick.error) || '没有可用的 mihomo 节点');
    }
    result.node = pick.node || '';
    result.delay_ms = pick.delay_ms === undefined ? null : pick.delay_ms;
    if (pick.switch && pick.node && pick.node !== status.node) {
      await mihomoFetch(`/proxies/${encodeURIComponent(status.group)}`, {
        method: 'PUT',
        body: { name: pick.node },
        timeoutMs: 3000,
      });
      result.switched = true;
    }
    result.ok = true;
    if (result.switched) {
      await ensureMihomoStatus(0, { force: true });
    }
  } catch (err) {
    result.error = err && err.message ? String(err.message) : String(err);
    await ensureMihomoStatus(0, { force: true });
  }
  return result;
}

// ---------------------------------------------------------------------------
// mihomo rules config testing (/rules + /proxies API)
// ---------------------------------------------------------------------------
