const $ = (id) => document.getElementById(id);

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
