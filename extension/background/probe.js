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

function probeTargetUrl(url, mode) {
  try {
    const target = new URL(url);
    target.hash = '';
    // PAC matches this marker and routes only this probe request to DIRECT or
    // PROXY_ONLY; the rest of the browser keeps its normal routing.
    target.searchParams.set('__netproxy_probe', `${PROBE_TOKEN}${mode === 'proxy' ? 'p' : 'd'}`);
    return target.href;
  } catch (_) {
    return url;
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
      // 1) Measure direct connectivity. The probe URL carries a session token
      //    so the current PAC routes only this request to DIRECT without
      //    changing the browser-wide proxy setting (other pages keep working).
      const direct = await measureFetch(probeTargetUrl(url, 'direct'), cfg.probe_timeout_ms);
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
      //    while the browser proxy keeps its normal PAC routing.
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
        proxy = await measureFetch(probeTargetUrl(url, 'proxy'), cfg.probe_timeout_ms);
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
    if (rec) await recoverPendingNavigationFor(h, rec);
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

function urlHostKey(url) {
  try {
    return normalizeHost(new URL(url).hostname);
  } catch (_) {
    return '';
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
    const pageUrl = isMainFrame ? pageUrlKey(details.url) : (record && record.page_url) || '';
    // Keep discovered hosts on reloads / same-site navigations so subresources
    // do not fall back to DIRECT on every reload; reset when the site changes.
    const keepHosts =
      isMainFrame && !!record && !!record.page_url && urlHostKey(record.page_url) === urlHostKey(pageUrl);
    record = {
      page_url: pageUrl,
      hosts: isMainFrame && !keepHosts ? [] : (record && record.hosts) || [],
      truncated: isMainFrame && !keepHosts ? false : !!(record && record.truncated),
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
    const keepHosts = !!record && !!record.page_url && urlHostKey(record.page_url) === urlHostKey(pageUrl);
    record = {
      page_url: pageUrl,
      hosts: keepHosts ? record.hosts : [],
      truncated: keepHosts ? !!record.truncated : false,
      last_seen_ms: Date.now(),
    };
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
// Navigation recovery: the first main-frame request to a newly seen host is
// sent before the PAC knows the host, so it may go DIRECT and fail. Once the
// host is forced through the proxy, retry the navigation instead of leaving
// the user on an error page (or waiting on a hanging direct connection).
// ---------------------------------------------------------------------------

const NAV_RECOVERY_COOLDOWN_MS = 60000;

function shouldRecoverNavigationError(error) {
  const e = String(error || '');
  if (!e) return true;
  if (e === 'net::ERR_ABORTED') return false;
  if (e.startsWith('net::ERR_BLOCKED_BY_')) return false;
  if (e.startsWith('net::ERR_CERT_')) return false;
  if (/(PROXY|TUNNEL|SOCKS)/.test(e)) return false;
  return true;
}

function trimNavigationRecovery() {
  while (navigationRecoveryAt.size > 200) {
    const oldest = navigationRecoveryAt.keys().next().value;
    navigationRecoveryAt.delete(oldest);
  }
}

async function recoverTabViaProxy(tabId, host, url) {
  await loadState();
  if (!state.enabled) return false;
  const info = await refreshUpstreamCache();
  if (!info) return false;
  const rule = await NetproxyWasm.findRule(state.rules, host);
  if (rule && rule.action === 'direct') return false;
  const key = `${tabId}:${host}`;
  const now = Date.now();
  if (now - (navigationRecoveryAt.get(key) || 0) < NAV_RECOVERY_COOLDOWN_MS) return false;
  navigationRecoveryAt.set(key, now);
  trimNavigationRecovery();
  await observePageRequest({ tabId, url, type: 'main_frame' });
  await refreshProxy();
  try {
    await chrome.tabs.update(tabId, { url });
    return true;
  } catch (_) {
    return false;
  }
}

async function recoverFailedNavigation(details) {
  if (!details || details.frameId !== 0) return;
  if (!Number.isInteger(details.tabId) || details.tabId < 0) return;
  if (!details.url || !/^https?:\/\//i.test(details.url)) return;
  if (!shouldRecoverNavigationError(details.error)) return;
  let parsed;
  try {
    parsed = new URL(details.url);
  } catch (_) {
    return;
  }
  const host = normalizeHost(parsed.hostname);
  if (!shouldProbeHost(host)) return;
  try {
    const tab = await chrome.tabs.get(details.tabId);
    if (!tab || !tab.active) return;
    activeTabId = details.tabId;
  } catch (_) {
    return;
  }
  await recoverTabViaProxy(details.tabId, host, details.url);
}

async function recoverPendingNavigationFor(host, rec) {
  if (!rec || !rec.poor || rec.recommended !== 'proxy') return;
  if (activeTabId === null) return;
  let tab;
  try {
    tab = await chrome.tabs.get(activeTabId);
  } catch (_) {
    return;
  }
  if (!tab || !tab.active || tab.status !== 'loading') return;
  const currentUrl = tab.pendingUrl || tab.url || '';
  let parsed;
  try {
    parsed = new URL(currentUrl);
  } catch (_) {
    return;
  }
  if (normalizeHost(parsed.hostname) !== host) return;
  await recoverTabViaProxy(activeTabId, host, currentUrl);
}

// ---------------------------------------------------------------------------
