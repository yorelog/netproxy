const DEFAULT_MIHOMO_API = 'http://127.0.0.1:9090';


const ui = {
  online: false,
  data: null,
  enabled: true,
  tab: null,
  tabUrl: '',
  tabHost: null,
  tabPath: '',
  probing: false,
  upstreamDirty: false,
  thresholdDirty: false,
  autoRouteDirty: false,
  mihomoDirty: false,
  mihomoRefreshing: false,
  mihomoRuleTesting: false,
  mihomoRuleDirty: false,
  mihomoRuleAutoUrl: '',
  mihomoRuleResult: null,
  mihomoRuleError: '',
  onlineError: '',
  toastTimer: null,
  busy: false,
};

async function refreshState() {
  try {
    const data = await rpc('get-state', {}, 3000);
    ui.online = true;
    ui.data = data;
    if (typeof data.enabled === 'boolean') ui.enabled = data.enabled;
    renderAll();
  } catch (err) {
    ui.online = false;
    ui.data = null;
    ui.onlineError = err && err.message ? err.message : String(err);
    renderAll();
  }
}

async function refreshTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    ui.tab = tab || null;
    ui.tabUrl = tab && tab.url ? tab.url : '';
    ui.tabHost = null;
    ui.tabPath = '';
    if (/^https?:\/\//i.test(ui.tabUrl)) {
      try {
        const u = new URL(ui.tabUrl);
        ui.tabHost = u.hostname.toLowerCase();
        ui.tabPath = (u.pathname || '/') + (u.search || '');
      } catch (_) {
        ui.tabHost = null;
      }
    }
  } catch (_) {
    ui.tabHost = null;
    ui.tabUrl = '';
    ui.tabPath = '';
  }
  renderCurrentPage();
}



async function probeCurrentTab() {
  if (!ui.tabHost || !ui.tabUrl || ui.probing) return;
  if (!ui.enabled) {
    showToast('代理已停用，请先开启', 'error');
    return;
  }
  ui.probing = true;
  renderCurrentPage();
  try {
    const res = await rpc('probe', { url: ui.tabUrl }, 18000);
    if (res && res.state) ui.data = res.state;
    ui.online = true;
    const probe = res && res.probe;
    if (probe) {
      showToast(
        probe.poor
          ? probe.recommended === 'proxy'
            ? '检测完成：直连不佳，已自动走代理'
            : '检测完成：直连不佳'
          : '检测完成：直连良好',
        probe.poor ? '' : 'ok'
      );
    }
  } catch (err) {
    showToast(`检测失败：${err.message || err}`, 'error');
  } finally {
    ui.probing = false;
    renderAll();
    sendBadgeRefresh();
  }
}

async function setRuleForHost(host, action) {
  if (!host) return;
  try {
    if (action === 'proxy' && !(ui.data && ui.data.config && ui.data.config.upstream)) {
      showToast('请先填写并保存上游代理地址', 'error');
      return;
    }
    const res = await rpc('set-rule', { pattern: host, action }, 8000);
    if (res && res.state) ui.data = res.state;
    if (action === 'auto') {
      if (res && res.removed === 0) {
        showToast('该域名当前已是自动模式');
      } else {
        showToast('已切换为自动模式', 'ok');
      }
    } else {
      showToast(action === 'proxy' ? `已设置 ${host} 走代理` : `已设置 ${host} 直连`, 'ok');
    }
    renderAll();
    sendBadgeRefresh();
  } catch (err) {
    showToast(`设置规则失败：${err.message || err}`, 'error');
  }
}


async function saveConfig() {
  const thresholdRaw = $('thresholdInput').value.trim();
  const threshold = Number(thresholdRaw);
  if (!Number.isFinite(threshold) || threshold < 100 || threshold > 60000) {
    showToast('慢速阈值需在 100 ~ 60000 ms 之间', 'error');
    return;
  }
  const autoRoute = $('autoRouteToggle').checked;
  let upstream = $('upstreamInput').value.trim();
  const mihomoEnabled = $('mihomoToggle').checked;
  const mihomoGroup = $('mihomoGroupSelect').value;
  let mihomoSecret = $('mihomoSecretInput').value.trim();
  const btn = $('saveConfigBtn');
  btn.disabled = true;
  $('configMsg').textContent = '保存中…';
  try {
    if (upstream) {
      const parsed = await NetproxyWasm.parseUpstream(upstream);
      if (!parsed || !parsed.ok) {
        throw new Error((parsed && parsed.error) || '上游代理地址无效');
      }
      upstream = parsed.url;
    }
    let mihomoApi = $('mihomoApiInput').value.trim() || DEFAULT_MIHOMO_API;
    const parsedMihomo = await NetproxyWasm.parseMihomoApi(mihomoApi);
    if (!parsedMihomo || !parsedMihomo.ok) {
      throw new Error((parsedMihomo && parsedMihomo.error) || 'mihomo API 地址无效');
    }
    mihomoApi = parsedMihomo.url;
    if (parsedMihomo.secret) mihomoSecret = parsedMihomo.secret;
    const res = await rpc(
      'update-config',
      {
        config: {
          upstream,
          auto_route: autoRoute,
          bad_rtt_ms: Math.round(threshold),
          mihomo_enabled: mihomoEnabled,
          mihomo_api: mihomoApi,
          mihomo_secret: mihomoSecret,
          mihomo_group: mihomoGroup,
        },
      },
      8000
    );
    if (res && res.state) ui.data = res.state;
    ui.upstreamDirty = false;
    ui.thresholdDirty = false;
    ui.autoRouteDirty = false;
    ui.mihomoDirty = false;
    ui.mihomoRuleResult = null;
    ui.mihomoRuleError = '';
    $('configMsg').textContent = '已保存';
    showToast('配置已保存', 'ok');
    renderAll();
    sendBadgeRefresh();
  } catch (err) {
    $('configMsg').textContent = '';
    showToast(`保存失败：${err.message || err}`, 'error');
  } finally {
    btn.disabled = false;
  }
}


function sendBadgeRefresh() {
  try {
    chrome.runtime.sendMessage({ type: 'refresh-badge' }).catch(() => {});
  } catch (_) {
    // ignore
  }
}

async function deleteRuleById(id) {
  try {
    const res = await rpc('delete-rule', { id: Number(id) }, 8000);
    if (res && res.state) ui.data = res.state;
    showToast('已删除规则', 'ok');
    renderAll();
    sendBadgeRefresh();
  } catch (err) {
    showToast(`删除失败：${err.message || err}`, 'error');
  }
}

function wireEvents() {
  $('probeBtn').addEventListener('click', probeCurrentTab);
  $('saveConfigBtn').addEventListener('click', saveConfig);
  $('refreshBtn').addEventListener('click', probeCurrentTab);

  $('upstreamInput').addEventListener('input', () => {
    ui.upstreamDirty = true;
    $('configMsg').textContent = '有未保存的修改';
  });
  $('thresholdInput').addEventListener('input', () => {
    ui.thresholdDirty = true;
    $('configMsg').textContent = '有未保存的修改';
  });
  $('autoRouteToggle').addEventListener('change', () => {
    ui.autoRouteDirty = true;
    $('configMsg').textContent = '有未保存的修改';
  });

  const useMihomoListener = (scheme) => {
    const m = ui.data && ui.data.mihomo;
    const port = scheme === 'http' ? m && m.http_port : m && m.socks_port;
    const upstream = mihomoListenerUrl(scheme, port, m && m.url);
    if (!upstream) {
      showToast('请先启用 mihomo 模式并检测连接，以获取监听端口', 'error');
      return;
    }
    $('upstreamInput').value = upstream;
    ui.upstreamDirty = true;
    $('configMsg').textContent = '有未保存的修改';
  };
  $('presetHttp').addEventListener('click', () => useMihomoListener('http'));
  $('presetSocks').addEventListener('click', () => useMihomoListener('socks5'));
  $('presetMihomo').addEventListener('click', () => {
    $('mihomoToggle').checked = true;
    $('mihomoApiInput').value = DEFAULT_MIHOMO_API;
    ui.mihomoDirty = true;
    $('configMsg').textContent = '有未保存的修改';
    renderMihomoRule();
  });

  const markMihomoDirty = () => {
    ui.mihomoDirty = true;
    $('configMsg').textContent = '有未保存的修改';
    renderMihomoRule();
  };
  $('mihomoToggle').addEventListener('change', markMihomoDirty);
  $('mihomoApiInput').addEventListener('input', markMihomoDirty);
  $('mihomoSecretInput').addEventListener('input', markMihomoDirty);
  $('mihomoGroupSelect').addEventListener('change', markMihomoDirty);
  $('mihomoRefreshBtn').addEventListener('click', refreshMihomo);
  $('mihomoRuleBtn').addEventListener('click', testMihomoRule);
  $('mihomoRuleInput').addEventListener('input', () => {
    ui.mihomoRuleDirty = true;
  });
  $('mihomoRuleInput').addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter') {
      ev.preventDefault();
      testMihomoRule();
    }
  });

  $('routeSeg').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-action]');
    if (!btn || btn.disabled) return;
    if (!ui.tabHost) return;
    setRuleForHost(ui.tabHost, btn.dataset.action);
  });

  $('probeList').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-host]');
    if (!btn) return;
    setRuleForHost(btn.dataset.host, btn.dataset.action);
  });

  $('pageHostList').addEventListener('click', (ev) => {
    const ruleButton = ev.target.closest('button[data-host]');
    if (ruleButton) {
      setRuleForHost(ruleButton.dataset.host, ruleButton.dataset.action);
      return;
    }
    const mihomoButton = ev.target.closest('button[data-mihomo-host]');
    if (mihomoButton) copyMihomoRule(mihomoButton.dataset.mihomoHost);
  });

  $('rulesList').addEventListener('click', (ev) => {
    const btn = ev.target.closest('button[data-id]');
    if (!btn) return;
    deleteRuleById(btn.dataset.id);
  });

  $('enabledToggle').addEventListener('change', async (ev) => {
    const enabled = ev.target.checked;
    ui.enabled = enabled;
    try {
      const res = await rpc('set-enabled', { enabled }, 8000);
      ui.enabled = res.enabled !== false;
      if (res && res.state) ui.data = res.state;
      showToast(enabled ? '已启用代理' : '已停用代理，恢复浏览器代理设置', 'ok');
      renderAll();
    } catch (err) {
      ui.enabled = !enabled;
      ev.target.checked = ui.enabled;
      showToast(`切换失败：${err.message || err}`, 'error');
    }
  });
}


let tabPollBusy = false;

async function init() {
  try {
    await NetproxyWasm.init();
  } catch (err) {
    ui.wasmError = err && err.message ? err.message : String(err);
  }
  try {
    const state = await rpc('get-state', {}, 3000);
    ui.enabled = state.enabled !== false;
  } catch (_) {
    // refreshState below will update ui.online/error
  }
  wireEvents();
  wireCollapsibleCards();
  await refreshTab();
  await refreshState();

  setInterval(async () => {
    if (ui.busy) return;
    ui.busy = true;
    try {
      await refreshState();
    } finally {
      ui.busy = false;
    }
  }, 1500);

  setInterval(async () => {
    if (tabPollBusy) return;
    tabPollBusy = true;
    try {
      await refreshTab();
    } finally {
      tabPollBusy = false;
    }
  }, 2500);
}

document.addEventListener('DOMContentLoaded', init);
