const DEFAULT_HTTP_UPSTREAM = 'http://127.0.0.1:7891';
const DEFAULT_SOCKS5_UPSTREAM = 'socks5://127.0.0.1:7892';
const DEFAULT_MIHOMO_API = 'http://127.0.0.1:9090';

const $ = (id) => document.getElementById(id);

const ui = {
  online: false,
  data: null,
  enabled: true,
  tab: null,
  tabUrl: '',
  tabHost: null,
  tabPath: '',
  probing: false,
  refreshing: false,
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

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function rpc(type, payload = {}, timeout = 15000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('请求超时'));
    }, timeout);
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    try {
      chrome.runtime
        .sendMessage({ type, ...payload })
        .then((res) => {
          if (!res) {
            finish(reject, new Error('后台未响应'));
            return;
          }
          if (res.ok === false) {
            finish(reject, new Error(res.error || '操作失败'));
            return;
          }
          finish(resolve, res);
        })
        .catch((err) => finish(reject, err instanceof Error ? err : new Error(String(err))));
    } catch (err) {
      finish(reject, err instanceof Error ? err : new Error(String(err)));
    }
  });
}

function showToast(message, kind = '') {
  const t = $('toast');
  t.textContent = message;
  t.className = `toast show ${kind}`;
  clearTimeout(ui.toastTimer);
  ui.toastTimer = setTimeout(() => {
    t.className = 'toast';
  }, 2200);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function ruleMatches(pattern, host) {
  pattern = String(pattern || '').toLowerCase();
  host = String(host || '').toLowerCase();
  if (!pattern || !host) return false;
  if (pattern === '*') return true;
  if (pattern.includes('*')) {
    const re = new RegExp('^' + pattern.split('*').map(escapeRegExp).join('.*') + '$');
    return re.test(host);
  }
  if (pattern.startsWith('.')) {
    const s = pattern.slice(1);
    return host === s || host.endsWith('.' + s);
  }
  return host === pattern || host.endsWith('.' + pattern);
}

function bestRuleForHost(rules, host) {
  if (!host || !Array.isArray(rules)) return null;
  let best = null;
  let bestSpec = -1;
  let bestId = -1;
  for (const r of rules) {
    if (!ruleMatches(r.pattern, host)) continue;
    const spec = r.pattern.replace(/\*/g, '').length;
    if (spec > bestSpec || (spec === bestSpec && r.id > bestId)) {
      best = r;
      bestSpec = spec;
      bestId = r.id;
    }
  }
  return best;
}

function fmtMs(v) {
  if (v === null || v === undefined) return '—';
  return `${Math.round(v)} ms`;
}

function outcomeLabel(o) {
  if (!o) return '未检测';
  if (o.ok) {
    const extras = o.status ? `HTTP ${o.status}` : '';
    return extras;
  }
  return o.error || '失败';
}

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

function findProbe(host) {
  if (!host || !ui.data) return null;
  return (ui.data.probes || []).find((p) => p.host === host) || null;
}

function renderAll() {
  renderStatus();
  renderCurrentPage();
  renderConfig();
  renderMihomoStatus();
  renderMihomoRule();
  renderProbes();
  renderRules();
  renderFooter();
}

function renderStatus() {
  const pill = $('daemonPill');
  const text = $('daemonText');
  const proxyError = ui.data && ui.data.proxy_error ? ui.data.proxy_error : '';
  const healthy = ui.online && !proxyError;
  if (healthy) {
    pill.className = 'pill pill-online';
    text.textContent = 'WASM 就绪';
  } else {
    pill.className = 'pill pill-offline';
    text.textContent = ui.online ? '代理异常' : '离线';
  }

  const banner = $('offlineBanner');
  const showBanner = !ui.online || !!proxyError;
  banner.classList.toggle('hidden', !showBanner);
  if (showBanner) {
    const title = banner.querySelector('.banner-title');
    const detail = $('offlineDetail');
    if (!ui.online) {
      if (title) title.textContent = '扩展后台未就绪';
      detail.textContent = ui.onlineError
        ? `无法连接后台：${ui.onlineError}`
        : '无法初始化 Rust/WASM 核心，请重新加载扩展。';
    } else {
      if (title) title.textContent = '浏览器代理设置失败';
      detail.textContent = proxyError;
    }
  }
  const toggle = $('enabledToggle');
  toggle.checked = ui.enabled;
}

function renderCurrentPage() {
  const host = ui.tabHost;
  const hasHost = !!host;
  const hostEl = $('tabHost');
  const pathEl = $('tabPath');
  const probeBtn = $('probeBtn');
  const segButtons = Array.from(document.querySelectorAll('#routeSeg .seg'));

  if (!ui.tabUrl) {
    hostEl.textContent = '—';
    pathEl.textContent = '未获取到当前标签页';
  } else if (!hasHost) {
    hostEl.textContent = '非网页页面';
    pathEl.textContent = ui.tabUrl;
  } else {
    hostEl.textContent = host;
    pathEl.textContent = ui.tabPath || '/';
  }

  const probe = findProbe(host);
  const cfg = ui.data && ui.data.config ? ui.data.config : null;
  const upstreamConfigured = !!(cfg && cfg.upstream);
  const rules = ui.data && ui.data.rules ? ui.data.rules : [];
  const manualRule = bestRuleForHost(rules, host);

  // Metrics
  const dMetric = $('directMetric');
  const pMetric = $('proxyMetric');
  dMetric.className = 'metric';
  pMetric.className = 'metric';

  if (probe && probe.direct) {
    const d = probe.direct;
    $('directRtt').textContent = d.ok ? fmtMs(d.rtt_ms) : '失败';
    $('directSub').textContent = outcomeLabel(d);
    if (!d.ok || probe.poor) dMetric.classList.add('bad');
    else dMetric.classList.add('good');
  } else {
    $('directRtt').textContent = '—';
    $('directSub').textContent = '未检测';
  }

  if (probe && probe.proxy) {
    const p = probe.proxy;
    $('proxyRtt').textContent = p.ok ? fmtMs(p.rtt_ms) : '失败';
    let sub = outcomeLabel(p);
    if (probe.mihomo && probe.mihomo.ok && probe.mihomo.node) {
      sub = `${sub} · ${probe.mihomo.node}${probe.mihomo.switched ? ' (已切换)' : ''}`;
    }
    $('proxySub').textContent = sub;
    pMetric.classList.add(p.ok ? 'good' : 'bad');
  } else {
    $('proxyRtt').textContent = '—';
    let sub = upstreamConfigured ? '未检测' : '未配置';
    if (upstreamConfigured && probe && probe.mihomo) {
      if (probe.mihomo.ok && probe.mihomo.node) {
        sub = `${probe.mihomo.node}${probe.mihomo.switched ? ' (已切换)' : ''}`;
      } else if (probe.mihomo.error) {
        sub = 'mihomo 不可用';
      }
    }
    $('proxySub').textContent = sub;
  }

  // Verdict
  const verdict = $('verdict');
  verdict.className = 'verdict';
  if (!hasHost) {
    verdict.textContent = '打开一个 http/https 网页后即可检测网络质量。';
  } else if (ui.probing) {
    verdict.textContent = '正在检测直连与上游代理延迟…';
  } else if (!ui.online) {
    verdict.textContent = '扩展后台未就绪，无法检测与路由。';
  } else if (!ui.enabled) {
    verdict.textContent = '代理已停用；开启后才会检测并接管浏览器代理设置。';
  } else if (!probe) {
    verdict.textContent = '尚未检测。点击“检测当前页面”，访问该页面时也会自动检测。';
  } else if (probe.poor) {
    verdict.classList.add(probe.recommended === 'proxy' ? 'bad' : 'warn');
    let extra = '';
    if (probe.mihomo) {
      if (probe.mihomo.ok && probe.mihomo.node) {
        extra = ` · mihomo 节点 ${probe.mihomo.node}${probe.mihomo.switched ? '（已切换）' : ''}`;
      } else if (probe.mihomo.error) {
        extra = ` · mihomo: ${probe.mihomo.error}`;
      }
    }
    verdict.textContent = `网络不佳：${probe.reason || '直连延迟过高'}${extra}`;
  } else {
    verdict.classList.add('good');
    verdict.textContent = probe.reason || '直连网络良好';
  }

  // Route badge
  const badge = $('routeBadge');
  badge.className = 'tag';
  if (!ui.enabled) {
    badge.classList.add('tag-muted');
    badge.textContent = '代理已停用';
  } else if (!ui.online) {
    badge.classList.add('tag-muted');
    badge.textContent = '后台未就绪';
  } else if (manualRule) {
    if (manualRule.action === 'proxy') {
      badge.classList.add('tag-accent');
      badge.textContent = '手动 · 走代理';
    } else {
      badge.classList.add('tag-muted');
      badge.textContent = '手动 · 直连';
    }
  } else if (probe && probe.poor && probe.proxy && probe.proxy.ok && cfg && cfg.auto_route) {
    badge.classList.add('tag-warn');
    badge.textContent = '自动 · 走代理';
  } else {
    badge.classList.add('tag-good');
    badge.textContent = '自动 · 直连';
  }

  // Actions
  const canProbe = hasHost && ui.online && ui.enabled && !ui.probing;
  probeBtn.disabled = !canProbe;
  probeBtn.textContent = ui.probing ? '检测中…' : '检测当前页面';

  const activeAction = manualRule ? manualRule.action : 'auto';
  for (const b of segButtons) {
    b.classList.toggle('active', b.dataset.action === activeAction);
    b.disabled = !hasHost || !ui.online || !ui.enabled;
  }
}

function renderConfig() {
  const cfg = ui.data && ui.data.config;
  if (!cfg) return;
  const up = $('upstreamInput');
  if (document.activeElement !== up && !ui.upstreamDirty) {
    const next = cfg.upstream || '';
    if (up.value !== next) up.value = next;
  }
  const th = $('thresholdInput');
  if (document.activeElement !== th && !ui.thresholdDirty) {
    const next = String(cfg.bad_rtt_ms ?? 1200);
    if (th.value !== next) th.value = next;
  }
  const auto = $('autoRouteToggle');
  if (document.activeElement !== auto && !ui.autoRouteDirty) {
    auto.checked = cfg.auto_route !== false;
  }

  if (!ui.mihomoDirty) {
    const mToggle = $('mihomoToggle');
    const mApi = $('mihomoApiInput');
    const mSecret = $('mihomoSecretInput');
    if (document.activeElement !== mToggle) {
      mToggle.checked = cfg.mihomo_enabled === true;
    }
    if (document.activeElement !== mApi && mApi.value !== (cfg.mihomo_api || '')) {
      mApi.value = cfg.mihomo_api || '';
    }
    if (document.activeElement !== mSecret && mSecret.value !== (cfg.mihomo_secret || '')) {
      mSecret.value = cfg.mihomo_secret || '';
    }
    syncMihomoGroupOptions(ui.data.mihomo && ui.data.mihomo.groups, cfg.mihomo_group || '');
  }
}

function syncMihomoGroupOptions(groups, selected) {
  const sel = $('mihomoGroupSelect');
  if (!sel) return;
  const names = [];
  for (const g of groups || []) {
    const name = typeof g === 'string' ? g : g && g.name;
    if (name && !names.includes(name)) names.push(name);
  }
  if (selected && !names.includes(selected)) names.unshift(selected);
  const key = names.join('\n') + '\n--\n' + (selected || '');
  if (sel.dataset.key === key) return;
  sel.dataset.key = key;
  sel.textContent = '';
  const auto = el('option', '', '自动选择分组');
  auto.value = '';
  sel.appendChild(auto);
  for (const n of names) {
    const o = el('option', '', n);
    o.value = n;
    sel.appendChild(o);
  }
  sel.value = selected || '';
}

function renderMihomoStatus() {
  const pill = $('mihomoState');
  const text = $('mihomoStatusText');
  const refreshBtn = $('mihomoRefreshBtn');
  if (!pill || !text) return;
  const m = ui.data && ui.data.mihomo ? ui.data.mihomo : null;
  const enabled = !!(ui.data && ui.data.config && ui.data.config.mihomo_enabled === true);
  if (refreshBtn) {
    refreshBtn.disabled = !ui.online || !enabled || ui.mihomoRefreshing;
    refreshBtn.textContent = ui.mihomoRefreshing ? '检测中…' : '检测连接';
  }
  if (!enabled) {
    pill.className = 'mihomo-state';
    pill.textContent = '未启用';
    text.textContent = 'mihomo 模式未启用；开启后直连不佳时会通过 mihomo API 自动切换到最快节点。';
    return;
  }
  if (m && m.ok) {
    pill.className = 'mihomo-state ok';
    pill.textContent = '已连接';
    const parts = [];
    if (m.version) parts.push(`mihomo ${m.version}`);
    if (m.mode) parts.push(`模式 ${m.mode}`);
    if (m.group) parts.push(`分组 ${m.group}`);
    if (m.node) parts.push(`当前节点 ${m.node}`);
    text.textContent = parts.join(' · ') || 'mihomo 已连接';
    return;
  }
  if (m && m.error) {
    pill.className = 'mihomo-state bad';
    pill.textContent = '未连接';
    text.textContent = `无法连接 mihomo API：${m.error}`;
    return;
  }
  pill.className = 'mihomo-state';
  pill.textContent = '检测中';
  text.textContent = '正在连接 mihomo API…';
}

function syncMihomoRuleInput() {
  const input = $('mihomoRuleInput');
  if (!input) return;
  if (document.activeElement === input || ui.mihomoRuleDirty) return;
  const tabUrl = ui.tabUrl && /^https?:\/\//i.test(ui.tabUrl) ? ui.tabUrl : '';
  if (!tabUrl) return;
  if (!input.value || input.value === ui.mihomoRuleAutoUrl) {
    if (input.value !== tabUrl) input.value = tabUrl;
    ui.mihomoRuleAutoUrl = tabUrl;
  }
}

function renderMihomoRule() {
  syncMihomoRuleInput();
  const btn = $('mihomoRuleBtn');
  const box = $('mihomoRuleResult');
  if (!btn || !box) return;
  const enabled = !!(ui.data && ui.data.config && ui.data.config.mihomo_enabled === true);
  btn.disabled = !ui.online || !enabled || ui.mihomoDirty || ui.mihomoRuleTesting;
  btn.textContent = ui.mihomoRuleTesting ? '测试中…' : '测试规则';

  if (ui.mihomoRuleTesting) {
    box.className = 'mihomo-rule-result';
    box.textContent = '正在通过 mihomo API 测试规则…';
    return;
  }
  if (ui.mihomoRuleError) {
    box.className = 'mihomo-rule-result error';
    box.textContent = `规则测试失败：${ui.mihomoRuleError}`;
    return;
  }
  const res = ui.mihomoRuleResult;
  if (!res) {
    box.className = 'mihomo-rule-result';
    box.textContent = enabled
      ? '输入 URL 后点击“测试规则”，查看命中的 mihomo 规则与广告规则。'
      : '—';
    return;
  }
  if (!res.matched) {
    box.className = 'mihomo-rule-result';
    box.textContent = `未命中可判定的 mihomo 规则（共 ${res.rules_count} 条，跳过 ${res.skipped} 条 IP/进程等规则）`;
    return;
  }
  const m = res.matched;
  box.textContent = '';
  box.className = 'mihomo-rule-result matched' + (m.ad ? ' ad' : '');
  box.appendChild(
    el(
      'div',
      'mihomo-rule-title',
      `命中规则 #${m.index} · ${m.type}${m.payload ? ` ${m.payload}` : ''}`
    )
  );
  const chain = (m.chain && m.chain.length ? m.chain : [m.target || m.action]).join(' → ');
  box.appendChild(el('div', 'mihomo-rule-chain', chain));
  const tags = el('div', 'mihomo-rule-tags');
  tags.appendChild(
    el('span', 'tag ' + (m.ad ? 'tag-bad' : 'tag-muted'), m.ad ? '广告规则 · 已拦截' : `最终动作 ${m.action || '—'}`)
  );
  tags.appendChild(el('span', 'hint', `共 ${res.rules_count} 条规则，跳过 ${res.skipped} 条`));
  box.appendChild(tags);
}

function renderProbes() {
  const list = $('probeList');
  list.textContent = '';
  const probes = (ui.data && ui.data.probes) || [];
  const poorCount = probes.filter((p) => p.poor).length;
  $('probeCount').textContent = String(probes.length);
  $('probeCount').style.color = poorCount > 0 ? 'var(--bad)' : '';

  if (!probes.length) {
    list.appendChild(
      el(
        'div',
        'empty',
        ui.online ? '暂无检测结果。访问网页或点击“检测当前页面”。' : '后台未就绪，无法显示检测结果'
      )
    );
    return;
  }

  const rules = (ui.data && ui.data.rules) || [];
  for (const p of probes.slice(0, 40)) {
    const row = el('div', 'probe-row' + (p.poor ? ' poor' : ''));

    const main = el('div', 'probe-main');
    const hostLine = el('div', 'probe-host');
    hostLine.appendChild(el('span', 'hostname', p.host));
    if (p.poor) {
      const tag = el('span', 'tag tag-bad', p.proxy && p.proxy.ok ? '不佳' : '不佳 · 无代理');
      hostLine.appendChild(tag);
    } else {
      hostLine.appendChild(el('span', 'tag tag-good', '良好'));
    }
    main.appendChild(hostLine);
    main.appendChild(el('div', 'probe-url', p.url || ''));
    if (p.mihomo && p.mihomo.ok && p.mihomo.node) {
      main.appendChild(
        el(
          'div',
          'probe-mihomo',
          `mihomo: ${p.mihomo.node}${p.mihomo.switched ? ' (已切换)' : ''} · ${fmtMs(p.mihomo.delay_ms)}`
        )
      );
    }
    const matchedRule = p.mihomo_rule && p.mihomo_rule.matched;
    if (matchedRule) {
      const chain = (matchedRule.chain && matchedRule.chain.length
        ? matchedRule.chain
        : [matchedRule.target || matchedRule.action]
      ).join(' → ');
      const ruleText = `${matchedRule.ad ? '广告规则' : 'mihomo 规则'}: #${matchedRule.index} ${matchedRule.type}${matchedRule.payload ? ` ${matchedRule.payload}` : ''} → ${chain}`;
      const ruleLine = el('div', 'probe-rule' + (matchedRule.ad ? ' ad' : ''), ruleText);
      ruleLine.title = ruleText;
      main.appendChild(ruleLine);
    }
    row.appendChild(main);

    const rtts = el('div', 'probe-rtts');
    const dLine = el('div');
    dLine.appendChild(document.createTextNode('直连 '));
    const dB = el('b', p.poor ? 'direct-bad' : '', p.direct && p.direct.ok ? fmtMs(p.direct.rtt_ms) : '失败');
    dLine.appendChild(dB);
    rtts.appendChild(dLine);
    const pLine = el('div');
    pLine.appendChild(document.createTextNode('代理 '));
    const pB = el('b', '', p.proxy ? (p.proxy.ok ? fmtMs(p.proxy.rtt_ms) : '失败') : '—');
    pLine.appendChild(pB);
    rtts.appendChild(pLine);
    row.appendChild(rtts);

    const manual = bestRuleForHost(rules, p.host);
    const action = manual && manual.action === 'proxy' ? 'direct' : 'proxy';
    const btn = el('button', 'btn probe-action', action === 'proxy' ? '走代理' : '直连');
    btn.type = 'button';
    btn.dataset.host = p.host;
    btn.dataset.action = action;
    btn.title = action === 'proxy' ? '为该域名添加代理规则' : '取消代理，直连该域名';
    row.appendChild(btn);

    list.appendChild(row);
  }
}

function renderRules() {
  const list = $('rulesList');
  list.textContent = '';
  const rules = (ui.data && ui.data.rules) || [];
  $('rulesHint').textContent = rules.length ? `${rules.length} 条` : '';
  if (!rules.length) {
    list.appendChild(el('div', 'empty', '暂无手动规则。可在当前页面或上方检测列表中点“走代理 / 直连”。'));
    return;
  }
  for (const r of rules) {
    const row = el('div', 'rule-row');
    row.appendChild(el('span', 'rule-pattern', r.pattern));
    const tag = el('span', 'tag ' + (r.action === 'proxy' ? 'tag-accent' : 'tag-muted'), r.action === 'proxy' ? '走代理' : '直连');
    row.appendChild(tag);
    const del = el('button', 'rule-delete', '×');
    del.type = 'button';
    del.dataset.id = String(r.id);
    del.title = '删除规则';
    row.appendChild(del);
    list.appendChild(row);
  }
}

function renderFooter() {
  const st = ui.data;
  if (st) {
    const probes = st.probes || [];
    const poor = probes.filter((p) => p.poor).length;
    $('statsText').textContent = `已检测 ${probes.length} 个域名（不佳 ${poor}）· 跟踪 ${st.tracked_hosts || 0} 个域名`;
    const version = st.wasm_version ? String(st.wasm_version) : 'netproxy (wasm)';
    $('addrText').textContent = version.replace(/^netproxy /, 'WASM ').replace(/ \(wasm\)$/, '');
    let title = `上游代理：${st.upstream_summary || '未配置'}`;
    const m = st.mihomo;
    if (m && m.enabled) {
      title += m.ok
        ? ` · mihomo ${m.version || ''} ${m.group || ''} → ${m.node || ''}`.replace(/\s+/g, ' ')
        : ' · mihomo 未连接';
    }
    $('addrText').title = title;
  } else {
    $('statsText').textContent = '扩展后台未连接';
    $('addrText').textContent = 'WASM';
    $('addrText').title = '';
  }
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

async function refreshAllProbes() {
  if (ui.refreshing) return;
  if (!ui.enabled) {
    showToast('代理已停用，请先开启', 'error');
    return;
  }
  ui.refreshing = true;
  const btn = $('refreshBtn');
  btn.disabled = true;
  btn.textContent = '检测中…';
  try {
    const res = await rpc('refresh', {}, 8000);
    if (res && res.state) ui.data = res.state;
    showToast(`已开始检测 ${res.scheduled || 0} 个域名`, 'ok');
    renderAll();
  } catch (err) {
    showToast(`刷新失败：${err.message || err}`, 'error');
  } finally {
    ui.refreshing = false;
    btn.disabled = false;
    btn.textContent = '重新检测';
  }
}

async function refreshMihomo() {
  if (ui.mihomoRefreshing) return;
  if (ui.mihomoDirty) {
    showToast('请先保存配置，再检测 mihomo 连接', 'error');
    return;
  }
  ui.mihomoRefreshing = true;
  renderMihomoStatus();
  try {
    const res = await rpc('mihomo-refresh', {}, 12000);
    if (res && res.mihomo && ui.data) ui.data.mihomo = res.mihomo;
    if (res && res.mihomo && res.mihomo.ok) {
      showToast(`mihomo 已连接${res.mihomo.node ? `：${res.mihomo.node}` : ''}`, 'ok');
    } else {
      showToast(`mihomo 连接失败：${(res && res.mihomo && res.mihomo.error) || '未知错误'}`, 'error');
    }
  } catch (err) {
    showToast(`mihomo 检测失败：${err.message || err}`, 'error');
  } finally {
    ui.mihomoRefreshing = false;
    renderMihomoStatus();
  }
}

async function testMihomoRule() {
  if (ui.mihomoRuleTesting) return;
  if (ui.mihomoDirty) {
    showToast('请先保存配置，再测试 mihomo 规则', 'error');
    return;
  }
  const enabled = !!(ui.data && ui.data.config && ui.data.config.mihomo_enabled === true);
  if (!enabled) {
    showToast('请先开启并保存 mihomo 模式', 'error');
    return;
  }
  const input = $('mihomoRuleInput');
  let url = input ? input.value.trim() : '';
  if (!url && ui.tabUrl) {
    url = ui.tabUrl;
    if (input) input.value = url;
  }
  if (!url) {
    showToast('请输入要测试的 URL', 'error');
    return;
  }
  ui.mihomoRuleTesting = true;
  ui.mihomoRuleResult = null;
  ui.mihomoRuleError = '';
  renderMihomoRule();
  try {
    const res = await rpc('mihomo-test-rule', { url }, 20000);
    ui.mihomoRuleResult = res && res.result ? res.result : null;
    const m = ui.mihomoRuleResult && ui.mihomoRuleResult.matched;
    if (m) {
      showToast(
        m.ad ? `命中广告规则：${m.payload || m.target}` : `命中规则 #${m.index}：${m.payload || m.type}`,
        m.ad ? '' : 'ok'
      );
    } else {
      showToast('未命中可判定的 mihomo 规则');
    }
  } catch (err) {
    ui.mihomoRuleError = err && err.message ? err.message : String(err);
    showToast(`规则测试失败：${ui.mihomoRuleError}`, 'error');
  } finally {
    ui.mihomoRuleTesting = false;
    renderMihomoRule();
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
  $('refreshBtn').addEventListener('click', refreshAllProbes);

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

  $('presetHttp').addEventListener('click', () => {
    $('upstreamInput').value = DEFAULT_HTTP_UPSTREAM;
    ui.upstreamDirty = true;
    $('configMsg').textContent = '有未保存的修改';
  });
  $('presetSocks').addEventListener('click', () => {
    $('upstreamInput').value = DEFAULT_SOCKS5_UPSTREAM;
    ui.upstreamDirty = true;
    $('configMsg').textContent = '有未保存的修改';
  });
  $('presetMihomo').addEventListener('click', () => {
    $('mihomoToggle').checked = true;
    $('mihomoApiInput').value = DEFAULT_MIHOMO_API;
    if (!$('upstreamInput').value.trim()) {
      $('upstreamInput').value = DEFAULT_HTTP_UPSTREAM;
      ui.upstreamDirty = true;
    }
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

const COLLAPSE_STORAGE_KEY = 'netproxy_popup_collapsed';
// 默认只展开“当前页面”，其余面板默认折叠。
const DEFAULT_COLLAPSED_CARDS = ['configCard', 'probesCard', 'rulesCard'];

function loadCollapsedCards() {
  try {
    const raw = localStorage.getItem(COLLAPSE_STORAGE_KEY);
    if (raw === null) return new Set(DEFAULT_COLLAPSED_CARDS);
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return new Set(DEFAULT_COLLAPSED_CARDS);
    return new Set(list.filter((id) => typeof id === 'string'));
  } catch (_) {
    return new Set(DEFAULT_COLLAPSED_CARDS);
  }
}

const collapsedCards = loadCollapsedCards();

function saveCollapsedCards() {
  try {
    localStorage.setItem(COLLAPSE_STORAGE_KEY, JSON.stringify(Array.from(collapsedCards)));
  } catch (_) {
    // ignore storage failure
  }
}

function applyCollapseState() {
  for (const card of document.querySelectorAll('.card[id]')) {
    const collapsed = collapsedCards.has(card.id);
    card.classList.toggle('collapsed', collapsed);
    const btn = card.querySelector('.collapse-toggle');
    if (btn) btn.setAttribute('aria-expanded', String(!collapsed));
  }
}

function toggleCard(cardId) {
  if (!cardId) return;
  if (collapsedCards.has(cardId)) collapsedCards.delete(cardId);
  else collapsedCards.add(cardId);
  saveCollapsedCards();
  applyCollapseState();
}

function wireCollapsibleCards() {
  for (const head of document.querySelectorAll('.collapsible-head')) {
    head.addEventListener('click', (ev) => {
      if (ev.target.closest('input, select, textarea, a')) return;
      const innerButton = ev.target.closest('button:not(.collapse-toggle)');
      if (innerButton) return;
      const card = head.closest('.card');
      if (card && card.id) toggleCard(card.id);
    });
  }
  applyCollapseState();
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
