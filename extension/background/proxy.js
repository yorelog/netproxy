// Proxy configuration (PAC from WASM)
// ---------------------------------------------------------------------------

async function setProxySetting(value) {
  try {
    if (value === null) {
      await chrome.proxy.settings.clear({ scope: 'regular' });
    } else {
      await chrome.proxy.settings.set({ value, scope: 'regular' });
    }
    proxyError = '';
  } catch (err) {
    proxyError = `代理设置失败: ${err && err.message ? err.message : err}`;
    console.warn('[netproxy]', proxyError);
  }
}

async function buildPacScript() {
  const info = await refreshUpstreamCache();
  const poorHosts = [];
  const activePage = activeTabId === null ? null : state.page_hosts[String(activeTabId)];
  const forcedHosts = info && state.enabled && activePage ? activePage.hosts : [];
  if (state.config.auto_route && info) {
    for (const rec of Object.values(state.probes)) {
      if (rec && rec.poor && rec.recommended === 'proxy' && rec.proxy && rec.proxy.ok) {
        poorHosts.push(rec.host);
      }
    }
  }
  // Without a configured upstream proxy, manual "proxy" rules cannot be used.
  const rules = info
    ? state.rules
    : state.rules.map((r) => (r.action === 'proxy' ? { ...r, action: 'direct' } : r));

  return NetproxyWasm.buildPac({
    rules,
    poorHosts,
    forcedHosts,
    autoRoute: state.config.auto_route !== false,
    proxyType: info ? info.scheme : 'http',
    proxyHost: info ? info.host : '127.0.0.1',
    proxyPort: info ? info.port : 0,
    probeToken: PROBE_TOKEN,
  });
}

async function applyProxyNowUnlocked() {
  if (!state) return;
  if (!state.enabled) {
    await setProxySetting(null);
    return;
  }
  try {
    const pac = await buildPacScript();
    await setProxySetting({ mode: 'pac_script', pacScript: { data: pac } });
  } catch (err) {
    proxyError = `PAC 生成失败: ${err && err.message ? err.message : err}`;
    console.warn('[netproxy]', proxyError);
  }
}

function withApplyLock(fn) {
  const run = applyChain.then(fn, fn);
  applyChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

function applyProxyNow() {
  return withApplyLock(applyProxyNowUnlocked);
}

function withProbeLock(fn) {
  const run = probeChain.then(fn, fn);
  probeChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

async function refreshProxy() {
  await applyProxyNow();
  await updateBadge();
}

// ---------------------------------------------------------------------------
// Badge & snapshot
// ---------------------------------------------------------------------------

async function updateBadge() {
  try {
    if (!state) return;
    if (proxyError) {
      await chrome.action.setBadgeText({ text: '!' });
      if (chrome.action.setBadgeBackgroundColor) {
        await chrome.action.setBadgeBackgroundColor({ color: '#6b7280' });
      }
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ color: '#ffffff' });
      }
      return;
    }
    if (!state.enabled) {
      await chrome.action.setBadgeText({ text: '' });
      return;
    }
    const poor = Object.values(state.probes).filter((p) => p && p.poor).length;
    if (poor > 0) {
      await chrome.action.setBadgeText({ text: poor > 99 ? '99+' : String(poor) });
      if (chrome.action.setBadgeBackgroundColor) {
        await chrome.action.setBadgeBackgroundColor({ color: '#e5534b' });
      }
      if (chrome.action.setBadgeTextColor) {
        await chrome.action.setBadgeTextColor({ color: '#ffffff' });
      }
    } else {
      await chrome.action.setBadgeText({ text: '' });
    }
  } catch (err) {
    console.warn('[netproxy] updateBadge failed:', err);
  }
}

function publicState() {
  const probes = Object.values(state.probes || {})
    .filter(Boolean)
    .sort(
      (a, b) =>
        (b.poor ? 1 : 0) - (a.poor ? 1 : 0) ||
        (b.last_checked_ms || 0) - (a.last_checked_ms || 0)
    );
  const info = upstreamCache.info;
  return {
    enabled: state.enabled,
    config: state.config,
    rules: state.rules,
    probes,
    page_url:
      activeTabId === null || !state.page_hosts[String(activeTabId)]
        ? ''
        : state.page_hosts[String(activeTabId)].page_url,
    page_hosts:
      activeTabId === null || !state.page_hosts[String(activeTabId)]
        ? []
        : state.page_hosts[String(activeTabId)].hosts,
    page_hosts_truncated:
      activeTabId !== null && !!(state.page_hosts[String(activeTabId)] || {}).truncated,
    stats: state.stats,
    started_at_ms: state.started_at_ms,
    wasm_version: wasmVersion,
    proxy_error: proxyError,
    upstream_summary: info ? `${info.scheme.toUpperCase()} ${info.host}:${info.port}` : '未配置',
    mihomo: {
      enabled: state.config.mihomo_enabled === true,
      ok: mihomoStatus.enabled && mihomoStatus.ok,
      url: mihomoStatus.url || state.config.mihomo_api || DEFAULT_MIHOMO_API,
      version: mihomoStatus.version || '',
      mode: mihomoStatus.mode || '',
      group: mihomoStatus.group || '',
      node: mihomoStatus.node || '',
      error: mihomoStatus.enabled ? mihomoStatus.error || '' : '',
      groups:
        mihomoStatus.enabled && Array.isArray(mihomoStatus.groups) ? mihomoStatus.groups : [],
      http_port: mihomoStatus.http_port || null,
      socks_port: mihomoStatus.socks_port || null,
      checked_at_ms: mihomoStatus.checked_at_ms || 0,
    },
  };
}

// ---------------------------------------------------------------------------
