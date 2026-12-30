function renderPageHosts() {
  const list = $('pageHostList');
  const summary = $('pageHostsSummary');
  const hosts = (ui.data && ui.data.page_hosts) || [];
  $('probeCount').textContent = String(hosts.length);
  $('probeCount').style.color = '';
  const cfg = ui.data && ui.data.config;
  const rules = (ui.data && ui.data.rules) || [];
  const upstreamReady = !!(ui.enabled && cfg && cfg.upstream);
  const mihomoGroup = ui.data && ui.data.mihomo && ui.data.mihomo.group;
  const renderKey = JSON.stringify({
    hosts,
    truncated: ui.data && ui.data.page_hosts_truncated,
    upstreamReady,
    online: ui.online,
    mihomoGroup,
    rules,
  });
  if (list.dataset.renderKey === renderKey) return;
  list.dataset.renderKey = renderKey;
  list.textContent = '';

  summary.textContent = hosts.length
    ? `${hosts.length} 个已观察 Host${upstreamReady ? '；后续请求优先走上游代理' : '；请先启用代理并配置上游地址'}。新 Host 首次请求可能直连；手动规则优先；PAC 按 Host 全局生效，同 Host 的其他标签页也会走代理。${ui.data.page_hosts_truncated ? '列表达到上限，未记录更多 Host。' : ''}`
    : '尚未观察到当前页面的网络请求；新 Host 首次请求可能直连，之后会加入代理列表。';

  if (!hosts.length) {
    list.appendChild(el('div', 'empty', '加载当前页面后会在这里列出发现的 Host。'));
    return;
  }

  for (const host of hosts) {
    const row = el('div', 'page-host-row');
    const main = el('div', 'page-host-main');
    main.appendChild(el('span', 'hostname', host));
    const rule = bestRuleForHost(rules, host);
    const routeLabel = rule && rule.action === 'direct'
      ? '手动直连'
      : upstreamReady
        ? '临时代理'
        : '未代理';
    main.appendChild(
      el('span', 'tag ' + (routeLabel === '临时代理' ? 'tag-accent' : 'tag-muted'), routeLabel)
    );
    row.appendChild(main);

    const actions = el('div', 'page-host-actions');
    const ruleBtn = el(
      'button',
      'btn btn-ghost',
      rule && rule.action === 'proxy' ? '已固定' : '固定走代理'
    );
    ruleBtn.type = 'button';
    ruleBtn.dataset.host = host;
    ruleBtn.dataset.action = 'proxy';
    ruleBtn.disabled = !ui.online || !cfg || !cfg.upstream || !!(rule && rule.action === 'proxy');
    ruleBtn.title = '添加或更新 Netproxy 手动代理规则';
    actions.appendChild(ruleBtn);

    const mihomoBtn = el('button', 'btn btn-ghost', '复制 Mihomo 规则');
    mihomoBtn.type = 'button';
    mihomoBtn.dataset.mihomoHost = host;
    mihomoBtn.disabled = !mihomoGroup;
    mihomoBtn.title = mihomoGroup
      ? `复制 DOMAIN 规则，目标分组：${mihomoGroup}`
      : '连接 mihomo 并获取分组后可复制规则';
    actions.appendChild(mihomoBtn);
    row.appendChild(actions);
    list.appendChild(row);
  }
}


async function copyMihomoRule(host) {
  const group = ui.data && ui.data.mihomo && ui.data.mihomo.group;
  if (!group || !host) {
    showToast('请先连接 mihomo 并获取可用分组', 'error');
    return;
  }
  const line = `- ${JSON.stringify(`DOMAIN,${host},${group}`)}`;
  try {
    await navigator.clipboard.writeText(line);
    showToast('mihomo 规则已复制；请加入配置并 reload', 'ok');
  } catch (err) {
    showToast(`复制 mihomo 规则失败：${err.message || err}`, 'error');
  }
}
