// Lifecycle & events
// ---------------------------------------------------------------------------

async function ensureAlarm() {
  try {
    const existing = await chrome.alarms.get('poll');
    if (!existing) {
      await chrome.alarms.create('poll', { periodInMinutes: 0.5 });
    }
  } catch (_) {
    // ignore
  }
}

async function probeActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tabs && tabs[0]) {
      await activateTabPage(tabs[0]);
      handleTab(tabs[0]);
    }
  } catch (_) {
    // ignore
  }
}

function ensureBootstrap() {
  if (!bootstrapPromise) {
    bootstrapPromise = (async () => {
      await loadState();
      if (state.config.mihomo_enabled) {
        void ensureMihomoStatus(0, { force: true });
      }
      if (state.enabled) {
        await refreshProxy();
      } else {
        await updateBadge();
      }
      await ensureAlarm();
    })().catch((err) => {
      bootstrapPromise = null;
      console.warn('[netproxy] bootstrap failed:', err);
    });
  }
  return bootstrapPromise;
}

chrome.runtime.onInstalled.addListener(() => {
  ensureBootstrap().then(() => probeActiveTab());
});

chrome.runtime.onStartup.addListener(() => {
  ensureBootstrap().then(() => probeActiveTab());
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== 'poll') return;
  (async () => {
    await loadState();
    if (state.enabled) {
      await refreshProbes(false);
    }
    await updateBadge();
  })().catch((err) => console.warn('[netproxy] alarm failed:', err));
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    await activateTabPage(tab);
    handleTab(tab);
  } catch (_) {
    // ignore
  }
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (!tab || !tab.active) return;
  if (changeInfo.url || changeInfo.status === 'complete') {
    activateTabPage(tab)
      .then(() => handleTab(tab))
      .catch((err) => console.warn('[netproxy] active tab update failed:', err));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  (async () => {
    await loadState();
    delete state.page_hosts[String(tabId)];
    await saveState();
  })().catch((err) => console.warn('[netproxy] tab host cleanup failed:', err));
});

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    observePageRequest(details).catch((err) =>
      console.warn('[netproxy] page host tracking failed:', err)
    );
  },
  { urls: ['http://*/*', 'https://*/*'] }
);

if (chrome.webNavigation && chrome.webNavigation.onErrorOccurred) {
  chrome.webNavigation.onErrorOccurred.addListener((details) => {
    recoverFailedNavigation(details).catch((err) =>
      console.warn('[netproxy] navigation recovery failed:', err)
    );
  });
}

chrome.webRequest.onAuthRequired.addListener(
  (details, callback) => {
    if (!details || !details.isProxy) {
      callback({});
      return;
    }
    (async () => {
      try {
        await loadState();
        const info = await refreshUpstreamCache();
        if (!info || !info.username) {
          callback({});
          return;
        }
        const ch = details.challenger;
        if (
          ch &&
          ch.host &&
          (normalizeHost(ch.host) !== normalizeHost(info.host) ||
            (ch.port && Number(ch.port) !== Number(info.port)))
        ) {
          callback({});
          return;
        }
        callback({
          authCredentials: {
            username: info.username || '',
            password: info.password || '',
          },
        });
      } catch (_) {
        callback({});
      }
    })();
  },
  { urls: ['<all_urls>'] },
  ['asyncBlocking']
);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return false;

  const handle = async () => {
    await loadState();
    switch (msg.type) {
      case 'get-state': {
        if (state.config.mihomo_enabled) {
          const age = Date.now() - (mihomoStatus.checked_at_ms || 0);
          if (!mihomoStatus.enabled || age > 8000) {
            ensureMihomoStatus(8000, { force: false }).catch(() => {});
          }
        } else if (mihomoStatus.enabled) {
          ensureMihomoStatus(0, { force: false }).catch(() => {});
        }
        return { ok: true, ...publicState() };
      }

      case 'mihomo-refresh': {
        await ensureMihomoStatus(0, { force: true });
        return { ok: true, mihomo: publicState().mihomo };
      }

      case 'mihomo-test-rule': {
        if (!state.config.mihomo_enabled) {
          throw new Error('请先开启并保存 mihomo 模式');
        }
        const status = await ensureMihomoStatus(5000, { force: false });
        if (!status.ok) {
          throw new Error(status.error || 'mihomo API 不可用');
        }
        const result = await evaluateMihomoUrlRule(msg.url, { forceRules: !!msg.force });
        return { ok: true, result };
      }

      case 'probe': {
        if (!state.enabled) throw new Error('代理已停用，请先开启');
        const url = String(msg.url || '');
        let parsed;
        try {
          parsed = new URL(url);
        } catch (_) {
          throw new Error('URL 无效');
        }
        if (!/^https?:$/.test(parsed.protocol)) throw new Error('仅支持 http/https URL');
        const host = normalizeHost(parsed.hostname);
        if (!shouldProbeHost(host)) throw new Error('本地地址无需检测');
        const rec = await probeHost(host, url);
        return { ok: true, probe: rec, state: publicState() };
      }

      case 'update-config': {
        const patch = msg.config || {};
        let upstream = state.config.upstream;
        if (Object.prototype.hasOwnProperty.call(patch, 'upstream')) {
          const raw = String(patch.upstream === undefined || patch.upstream === null ? '' : patch.upstream).trim();
          if (raw === '') {
            upstream = '';
          } else {
            const info = await NetproxyWasm.parseUpstream(raw);
            if (!info || !info.ok) {
              throw new Error((info && info.error) || '上游代理地址无效');
            }
            upstream = info.url;
          }
        }
        let badRtt = state.config.bad_rtt_ms;
        if (patch.bad_rtt_ms !== undefined) {
          const n = Number(patch.bad_rtt_ms);
          if (!Number.isFinite(n) || n < 100 || n > 60000) {
            throw new Error('慢速阈值需在 100 ~ 60000 ms 之间');
          }
          badRtt = Math.round(n);
        }
        const autoRoute =
          patch.auto_route !== undefined ? !!patch.auto_route : state.config.auto_route;

        let mihomoEnabled = state.config.mihomo_enabled === true;
        if (patch.mihomo_enabled !== undefined) mihomoEnabled = !!patch.mihomo_enabled;
        let mihomoApi = state.config.mihomo_api || DEFAULT_MIHOMO_API;
        let mihomoSecret =
          typeof state.config.mihomo_secret === 'string' ? state.config.mihomo_secret : '';
        let mihomoGroup =
          typeof state.config.mihomo_group === 'string' ? state.config.mihomo_group : '';
        let mihomoChanged = false;
        if (Object.prototype.hasOwnProperty.call(patch, 'mihomo_api')) {
          const raw =
            String(
              patch.mihomo_api === undefined || patch.mihomo_api === null
                ? ''
                : patch.mihomo_api
            ).trim() || DEFAULT_MIHOMO_API;
          const parsed = await NetproxyWasm.parseMihomoApi(raw);
          if (!parsed || !parsed.ok) {
            throw new Error((parsed && parsed.error) || 'mihomo API 地址无效');
          }
          mihomoApi = parsed.url;
          if (parsed.secret) mihomoSecret = parsed.secret;
          mihomoChanged = true;
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'mihomo_secret')) {
          mihomoSecret = String(
            patch.mihomo_secret === undefined || patch.mihomo_secret === null
              ? ''
              : patch.mihomo_secret
          ).trim();
          mihomoChanged = true;
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'mihomo_group')) {
          mihomoGroup = String(
            patch.mihomo_group === undefined || patch.mihomo_group === null
              ? ''
              : patch.mihomo_group
          ).trim();
          mihomoChanged = true;
        }
        if (mihomoEnabled !== (state.config.mihomo_enabled === true)) mihomoChanged = true;

        state.config = {
          ...state.config,
          upstream,
          auto_route: autoRoute,
          bad_rtt_ms: badRtt,
          mihomo_enabled: mihomoEnabled,
          mihomo_api: mihomoApi,
          mihomo_secret: mihomoSecret,
          mihomo_group: mihomoGroup,
        };
        await refreshUpstreamCache();
        await saveState();
        if (mihomoChanged) {
          mihomoRulesCache = { key: '', at_ms: 0, rules: [] };
          // Don't block saving on an unreachable mihomo API; status is polled
          // by the popup and updated asynchronously.
          ensureMihomoStatus(0, { force: true }).catch(() => {});
        }
        await refreshProxy();
        return { ok: true, state: publicState() };
      }

      case 'set-rule': {
        const action = String(msg.action || '').toLowerCase();
        if (action === 'proxy' && !String(state.config.upstream || '').trim()) {
          throw new Error('请先配置上游代理地址');
        }
        const result = await NetproxyWasm.updateRule(state.rules, msg.pattern, action);
        if (!result || !result.ok) {
          throw new Error((result && result.error) || '规则无效');
        }
        state.rules = result.rules || [];
        await saveState();
        await refreshProxy();
        return { ok: true, state: publicState(), removed: result.removed ?? null };
      }

      case 'delete-rule': {
        const result = await NetproxyWasm.removeRule(state.rules, msg.id);
        state.rules = (result && result.rules) || [];
        await saveState();
        await refreshProxy();
        return { ok: true, state: publicState(), removed: !!(result && result.removed) };
      }

      case 'refresh': {
        if (!state.enabled) throw new Error('代理已停用，请先开启');
        const scheduled = await refreshProbes(true);
        return { ok: true, scheduled, state: publicState() };
      }

      case 'set-enabled': {
        state.enabled = !!msg.enabled;
        await saveState();
        await refreshProxy();
        if (state.enabled) probeActiveTab();
        return { ok: true, enabled: state.enabled, state: publicState() };
      }

      case 'refresh-badge': {
        await updateBadge();
        return { ok: true };
      }

      default:
        throw new Error(`未知操作: ${msg.type}`);
    }
  };

  handle()
    .then((res) => sendResponse(res))
    .catch((err) =>
      sendResponse({ ok: false, error: err && err.message ? String(err.message) : String(err) })
    );
  return true;
});

ensureBootstrap();
