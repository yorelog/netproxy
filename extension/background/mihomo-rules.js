const MIHOMO_BUILTIN_TARGET_RE = /^(DIRECT|REJECT|REJECT-DROP|PASS|COMPATIBLE)$/i;
const MIHOMO_REJECT_TARGET_RE = /^REJECT/i;

function mihomoConfigKey() {
  const raw =
    (state && state.config ? String(state.config.mihomo_api || '').trim() : '') ||
    DEFAULT_MIHOMO_API;
  const secret = state && state.config ? String(state.config.mihomo_secret || '') : '';
  return `${raw}\n${secret}`;
}

async function getMihomoRules({ force = false } = {}) {
  const key = mihomoConfigKey();
  const now = Date.now();
  if (
    !force &&
    mihomoRulesCache.key === key &&
    now - mihomoRulesCache.at_ms < MIHOMO_RULES_TTL_MS &&
    mihomoRulesCache.rules.length
  ) {
    return mihomoRulesCache;
  }
  const resp = await mihomoFetch('/rules', { timeoutMs: 6000 });
  const rawRules = resp && Array.isArray(resp.rules) ? resp.rules : [];
  const rules = [];
  for (const r of rawRules) {
    if (!r || typeof r.type !== 'string') continue;
    if (r.extra && r.extra.disabled === true) continue;
    const entry = {
      type: r.type,
      payload: r.payload === undefined || r.payload === null ? '' : String(r.payload),
      proxy: r.proxy === undefined || r.proxy === null ? '' : String(r.proxy),
    };
    if (Number.isFinite(Number(r.index))) entry.index = Number(r.index);
    rules.push(entry);
  }
  mihomoRulesCache = { key, at_ms: now, rules };
  return mihomoRulesCache;
}

async function getMihomoProxiesMap() {
  const resp = await mihomoFetch('/proxies', { timeoutMs: 4000 });
  return resp && resp.proxies && typeof resp.proxies === 'object' ? resp.proxies : {};
}

function resolveMihomoTarget(target, proxiesMap) {
  const chain = [];
  const seen = new Set();
  let cur = String(target || '').trim();
  while (cur && !seen.has(cur) && chain.length < 16) {
    chain.push(cur);
    seen.add(cur);
    if (MIHOMO_BUILTIN_TARGET_RE.test(cur)) break;
    const proxy = proxiesMap && proxiesMap[cur];
    if (!proxy) break;
    const next = typeof proxy.now === 'string' ? proxy.now.trim() : '';
    if (!next || next === cur || seen.has(next)) break;
    if (!proxiesMap[next] && !MIHOMO_BUILTIN_TARGET_RE.test(next)) break;
    cur = next;
  }
  const action = chain.length ? chain[chain.length - 1] : '';
  return {
    chain,
    action,
    ad: MIHOMO_REJECT_TARGET_RE.test(action),
  };
}

async function evaluateMihomoUrlRule(rawUrl, { forceRules = false } = {}) {
  let input = String(rawUrl || '').trim();
  if (!input) throw new Error('请输入要测试的 URL');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) input = `https://${input}`;
  let parsed;
  try {
    parsed = new URL(input);
  } catch (_) {
    throw new Error('URL 无效');
  }
  if (!/^https?:$/.test(parsed.protocol)) throw new Error('仅支持 http/https URL');
  const host = normalizeHost(parsed.hostname);
  if (!host) throw new Error('URL 缺少主机名');

  const [rulesCache, proxiesMap] = await Promise.all([
    getMihomoRules({ force: forceRules }),
    getMihomoProxiesMap(),
  ]);
  const wasm = await NetproxyWasm.matchMihomoRule({
    url: parsed.href,
    host,
    rules: rulesCache.rules,
  });
  if (!wasm || !wasm.ok) {
    throw new Error((wasm && wasm.error) || 'mihomo 规则匹配失败');
  }

  let matched = null;
  if (wasm.matched) {
    const resolved = resolveMihomoTarget(wasm.matched.target, proxiesMap);
    matched = {
      index: wasm.matched.index,
      type: wasm.matched.type,
      payload: wasm.matched.payload || '',
      target: wasm.matched.target || '',
      chain: resolved.chain,
      action: resolved.action,
      ad: resolved.ad,
    };
  }
  return {
    url: parsed.href,
    host,
    rules_count: wasm.rules_count || 0,
    skipped: wasm.skipped || 0,
    matched,
  };
}

function compactMihomoRule(result) {
  if (!result) return null;
  return {
    rules_count: result.rules_count || 0,
    skipped: result.skipped || 0,
    matched: result.matched || null,
  };
}

// ---------------------------------------------------------------------------
