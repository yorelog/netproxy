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
  renderPageHosts();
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
  const refreshBtn = $('refreshBtn');
  refreshBtn.disabled = !canProbe;
  refreshBtn.textContent = ui.probing ? '检测中…' : '重新检测当前页面';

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


function renderProbes() {
  const list = $('probeList');
  list.textContent = '';
  const probes = ((ui.data && ui.data.probes) || []).filter(
    (probe) => probe.host === ui.tabHost
  );
  if (!probes.length) {
    list.appendChild(
      el(
        'div',
        'empty',
        ui.online ? '当前页面暂无检测结果。点击“检测当前页面”开始检测。' : '后台未就绪，无法显示检测结果'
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
    const probe = (st.probes || []).find((item) => item.host === ui.tabHost);
    $('statsText').textContent = probe
      ? `当前页面：${probe.poor ? '网络不佳' : '网络良好'}`
      : '当前页面：尚未检测';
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
