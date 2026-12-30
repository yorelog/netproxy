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
  const httpUpstream = mihomoListenerUrl('http', m && m.http_port, m && m.url);
  const socksUpstream = mihomoListenerUrl('socks5', m && m.socks_port, m && m.url);
  const httpPreset = $('presetHttp');
  const socksPreset = $('presetSocks');
  httpPreset.disabled = !httpUpstream;
  socksPreset.disabled = !socksUpstream;
  httpPreset.textContent = httpUpstream
    ? `HTTP · ${httpUpstream.slice(httpUpstream.indexOf('://') + 3)}`
    : 'HTTP · mihomo 配置不可用';
  socksPreset.textContent = socksUpstream
    ? `SOCKS5 · ${socksUpstream.slice(socksUpstream.indexOf('://') + 3)}`
    : 'SOCKS5 · mihomo 配置不可用';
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

function mihomoListenerUrl(scheme, port, apiUrl) {
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !apiUrl) return '';
  try {
    const hostname = new URL(apiUrl).hostname;
    const host = hostname.includes(':') ? `[${hostname}]` : hostname;
    return `${scheme}://${host}:${port}`;
  } catch (_) {
    return '';
  }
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
