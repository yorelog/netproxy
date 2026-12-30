// Probing (direct + upstream, serialized because chrome.proxy is global)
// ---------------------------------------------------------------------------

async function measureFetch(url, timeoutMs) {
  const limit = Math.max(300, Number(timeoutMs) || 5000);
  const started = performance.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), limit);
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'manual',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: controller.signal,
    });
    const rtt = Math.max(0, Math.round(performance.now() - started));
    return {
      ok: true,
      rtt_ms: rtt,
      status: res.status || null,
      error: null,
      at_ms: Date.now(),
    };
  } catch (err) {
    const aborted = !!(err && (err.name === 'AbortError' || controller.signal.aborted));
    const message = aborted
      ? `超时 (${limit}ms)`
      : err && err.message
        ? String(err.message)
        : '网络错误';
    return {
      ok: false,
      rtt_ms: null,
      status: null,
      error: message,
      at_ms: Date.now(),
    };
  } finally {
    clearTimeout(timer);
  }
}

function wasmOutcome(outcome) {
  if (!outcome) return null;
  return {
    ok: !!outcome.ok,
    rttMs: outcome.rtt_ms === null || outcome.rtt_ms === undefined ? null : outcome.rtt_ms,
    status: outcome.status === undefined ? null : outcome.status,
    error: outcome.error === undefined ? null : outcome.error,
  };
}

function trimProbes() {
  const entries = Object.values(state.probes).filter(Boolean);
  if (entries.length <= 300) return;
  entries.sort((a, b) => (b.last_checked_ms || 0) - (a.last_checked_ms || 0));
  const keep = new Set(entries.slice(0, 300).map((p) => p.host));
  for (const host of Object.keys(state.probes)) {
    if (!keep.has(host)) delete state.probes[host];
  }
}

async function doProbe(host, url) {
  return withProbeLock(async () => {
    const cfg = { ...state.config };
    const info = await refreshUpstreamCache();
    let rec = null;
    try {
      // 1) Measure direct connectivity by temporarily setting Chrome to DIRECT.
      await setProxySetting({ mode: 'direct' });
      const direct = await measureFetch(url, cfg.probe_timeout_ms);
      let proxy = null;
      let mihomo = null;
      let mihomoRule = null;
      const directGood =
        direct.ok && typeof direct.rtt_ms === 'number' && direct.rtt_ms < cfg.bad_rtt_ms;

      // 2) Only when direct is poor: in mihomo mode ask the mihomo API to pick
      //    the fastest node for this URL, then measure through the upstream.
      if (!directGood && cfg.mihomo_enabled && info) {
        mihomo = await optimizeMihomoForProbe(url, cfg);
      }

      // 3) In mihomo mode also evaluate the URL against mihomo's /rules config
      //    (all domain rules + Match) while the browser proxy is still DIRECT,
      //    so API calls to the local controller are not routed through itself.
      if (cfg.mihomo_enabled) {
        try {
          const mihomoSt = await ensureMihomoStatus(30000, { force: false });
          if (mihomoSt && mihomoSt.ok) {
            mihomoRule = compactMihomoRule(await evaluateMihomoUrlRule(url));
          }
        } catch (_) {
          mihomoRule = null;
        }
      }

      if (!directGood && info) {
        await setProxySetting({
          mode: 'fixed_servers',
          rules: {
            singleProxy: { scheme: info.scheme, host: info.host, port: info.port },
            bypassList: [],
          },
        });
        proxy = await measureFetch(url, cfg.probe_timeout_ms);
      }

      const cls = await NetproxyWasm.classifyProbe({
        host,
        url,
        direct: wasmOutcome(direct),
        proxy: wasmOutcome(proxy),
        thresholdMs: cfg.bad_rtt_ms,
        upstreamConfigured: !!info,
      });

      rec = {
        host,
        url,
        direct,
        proxy,
        mihomo,
        mihomo_rule: mihomoRule,
        poor: !!(cls && cls.poor),
        recommended: (cls && cls.recommended) || 'direct',
        reason: (cls && cls.reason) || '',
        last_checked_ms: Date.now(),
      };
      state.probes[host] = rec;
      state.stats.checks_total = (state.stats.checks_total || 0) + 1;
      if (rec.poor) state.stats.checks_poor = (state.stats.checks_poor || 0) + 1;
      trimProbes();
    } finally {
      // Always restore the real PAC (which now includes this probe) before
      // releasing the lock so other browser traffic is routed correctly.
      await applyProxyNow();
      if (rec) await saveState();
    }
    return rec;
  });
}

function probeHost(host, url) {
  const h = normalizeHost(host);
  if (!h) return Promise.resolve(null);
  if (inflightProbes.has(h)) return inflightProbes.get(h);
  const p = (async () => {
    const rec = await doProbe(h, url);
    await updateBadge();
    return rec;
  })()
    .catch((err) => {
      console.warn('[netproxy] probe failed:', err);
      return null;
    })
    .finally(() => {
      inflightProbes.delete(h);
    });
  inflightProbes.set(h, p);
  return p;
}

function pageUrlKey(url) {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    return parsed.href;
  } catch (_) {
    return String(url || '');
  }
}

function schedulePageHostsSave() {
  if (pageHostsSaveTimer) return;
  pageHostsSaveTimer = setTimeout(() => {
    pageHostsSaveTimer = null;
    if (state) saveState();
  }, 250);
}

function scheduleActivePageProxyRefresh() {
  if (proxyRefreshTimer) return;
  proxyRefreshTimer = setTimeout(() => {
    proxyRefreshTimer = null;
    if (state && state.enabled) {
      refreshProxy().catch((err) => console.warn('[netproxy] page host routing failed:', err));
    }
  }, 50);
}

async function observePageRequest(details) {
  if (!details || !Number.isInteger(details.tabId) || details.tabId < 0) return;
  if (!details.url || !/^https?:\/\//i.test(details.url)) return;
  let parsed;
  try {
    parsed = new URL(details.url);
  } catch (_) {
    return;
  }
  const host = normalizeHost(parsed.hostname);
  if (!host) return;

  await loadState();
  const key = String(details.tabId);
  const isMainFrame = details.type === 'main_frame';
  let record = state.page_hosts[key];
  let changed = false;
  if (isMainFrame || !record) {
    record = {
      page_url: isMainFrame ? pageUrlKey(details.url) : (record && record.page_url) || '',
      hosts: isMainFrame ? [] : (record && record.hosts) || [],
      truncated: isMainFrame ? false : !!(record && record.truncated),
      last_seen_ms: Date.now(),
    };
    state.page_hosts[key] = record;
    changed = true;
  }
  record.last_seen_ms = Date.now();
  changed = addPageHost(record, host) || changed;

  if (!changed) return;
  trimPageHostRecords();
  schedulePageHostsSave();
  if (details.tabId === activeTabId) scheduleActivePageProxyRefresh();
}

async function activateTabPage(tab) {
  if (!tab || !Number.isInteger(tab.id)) return;
  await loadState();
  const previousTabId = activeTabId;
  activeTabId = tab.id;
  const key = String(tab.id);
  const pageUrl = pageUrlKey(tab.url);
  const previous = state.page_hosts[key];
  let record = previous;
  let changed = false;
  if (!record || (record.page_url && record.page_url !== pageUrl)) {
    record = { page_url: pageUrl, hosts: [], truncated: false, last_seen_ms: Date.now() };
    state.page_hosts[key] = record;
    changed = true;
  } else if (!record.page_url && pageUrl) {
    record.page_url = pageUrl;
    changed = true;
  }
  let host = '';
  try {
    host = normalizeHost(new URL(tab.url).hostname);
  } catch (_) {}
  changed = addPageHost(record, host) || changed;
  record.last_seen_ms = Date.now();

  trimPageHostRecords();
  if (changed) schedulePageHostsSave();
  if (state.enabled && (changed || previousTabId !== tab.id)) await refreshProxy();
}

async function handleTab(tab) {
  if (!tab || !tab.url || !/^https?:\/\//i.test(tab.url)) return;
  await loadState();
  if (!state.enabled) return;
  let parsed;
  try {
    parsed = new URL(tab.url);
  } catch (_) {
    return;
  }
  const host = normalizeHost(parsed.hostname);
  if (!shouldProbeHost(host)) return;

  const now = Date.now();
  const existing = state.probes[host];
  const intervalMs = Math.max(10, state.config.probe_interval_secs || 45) * 1000;
  if (inflightProbes.has(host)) return;
  if (
    existing &&
    existing.url === tab.url &&
    now - (existing.last_checked_ms || 0) < intervalMs
  ) {
    return;
  }
  probeHost(host, tab.url);
}

async function refreshProbes(force) {
  await loadState();
  if (!state.enabled) return 0;
  const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const tab = tabs && tabs[0];
  if (!tab || !tab.url || !/^https?:\/\//i.test(tab.url)) return 0;

  let parsed;
  try {
    parsed = new URL(tab.url);
  } catch (_) {
    return 0;
  }
  const host = normalizeHost(parsed.hostname);
  if (!shouldProbeHost(host)) return 0;

  if (force) {
    await probeHost(host, tab.url);
  } else {
    await handleTab(tab);
  }
  return 1;
}

// ---------------------------------------------------------------------------
