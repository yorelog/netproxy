//! netproxy core logic, compiled to `wasm32-unknown-unknown` and loaded by the
//! Chrome extension's service worker and popup.
//!
//! Exports raw C ABI functions that exchange JSON/strings through WASM memory.
//! The JS side (`extension/wasm-bridge.js`) owns browser APIs (fetch, chrome.*),
//! while all rule matching, probe classification and PAC generation live here.

use serde::{Deserialize, Serialize};
use std::alloc::{alloc as raw_alloc, dealloc as raw_dealloc, Layout};
use std::ffi::CString;
use std::os::raw::c_char;

// ---------------------------------------------------------------------------
// Memory helpers for JS <-> WASM string passing
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let size = len.max(1);
    let layout = Layout::from_size_align(size, 1).expect("valid layout");
    unsafe { raw_alloc(layout) }
}

#[no_mangle]
pub extern "C" fn dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let size = len.max(1);
    if let Ok(layout) = Layout::from_size_align(size, 1) {
        unsafe { raw_dealloc(ptr, layout) };
    }
}

fn to_c_string(mut s: String) -> *mut c_char {
    // C strings cannot contain NUL; JSON/PAC output never legitimately does.
    s.retain(|c| c != '\0');
    match CString::new(s) {
        Ok(c) => c.into_raw(),
        Err(_) => CString::new("").unwrap().into_raw(),
    }
}

#[no_mangle]
pub extern "C" fn free_cstr(ptr: *mut c_char) {
    if !ptr.is_null() {
        unsafe {
            drop(CString::from_raw(ptr));
        }
    }
}

unsafe fn read_input(ptr: *const u8, len: usize) -> Result<String, String> {
    if ptr.is_null() && len > 0 {
        return Err("null input pointer".into());
    }
    if len == 0 {
        return Ok(String::new());
    }
    let slice = std::slice::from_raw_parts(ptr, len);
    String::from_utf8(slice.to_vec()).map_err(|e| format!("input is not UTF-8: {e}"))
}

#[no_mangle]
pub extern "C" fn core_version() -> *mut c_char {
    to_c_string(format!("netproxy {} (wasm)", env!("CARGO_PKG_VERSION")))
}

// ---------------------------------------------------------------------------
// Rules
// ---------------------------------------------------------------------------

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Rule {
    pub id: u64,
    pub pattern: String,
    pub action: String,
}

/// Normalize a URL/host/pattern to a lowercase host pattern.
/// Allowed characters: ASCII alphanumerics, `.`, `*`, `-`, `_`, `:` (IPv6).
pub fn normalize_pattern(input: &str) -> Option<String> {
    let mut s = input.trim().to_ascii_lowercase();
    if s.is_empty() {
        return None;
    }
    if s.contains("://") {
        let idx = s.find("://")?;
        s = s[idx + 3..].to_string();
    }
    if let Some(idx) = s.find(|c| c == '/' || c == '?' || c == '#') {
        s.truncate(idx);
    }
    if let Some(at) = s.rfind('@') {
        s = s[at + 1..].to_string();
    }
    let s = s.trim_end_matches('.');
    if s.is_empty() {
        return None;
    }
    // Bracketed IPv6 -> without brackets.
    let s = if s.starts_with('[') {
        match s.find(']') {
            Some(end) => s[1..end].to_string(),
            None => return None,
        }
    } else if !s.contains('*') && s.matches(':').count() == 1 {
        // host:port -> host
        let (host, port) = s.split_once(':')?;
        if !port.is_empty() && port.chars().all(|c| c.is_ascii_digit()) {
            host.to_string()
        } else {
            return None;
        }
    } else {
        s.to_string()
    };
    if s.is_empty() || s.len() > 255 {
        return None;
    }
    if !s
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '*' | '-' | '_' | ':'))
    {
        return None;
    }
    Some(s)
}

pub fn normalize_host(input: &str) -> String {
    let mut s = input.trim().to_ascii_lowercase();
    s = s.trim_matches(|c| c == '[' || c == ']').trim_end_matches('.').to_string();
    s
}

/// Simple glob where `*` matches any sequence (same semantics as the PAC script).
fn glob_match(pattern: &str, text: &str) -> bool {
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    let (mut pi, mut ti) = (0usize, 0usize);
    let mut star: Option<usize> = None;
    let mut mark = 0usize;
    while ti < t.len() {
        if pi < p.len() && p[pi] == t[ti] {
            pi += 1;
            ti += 1;
        } else if pi < p.len() && p[pi] == '*' {
            star = Some(pi);
            mark = ti;
            pi += 1;
        } else if let Some(si) = star {
            pi = si + 1;
            mark += 1;
            ti = mark;
        } else {
            return false;
        }
    }
    while pi < p.len() && p[pi] == '*' {
        pi += 1;
    }
    pi == p.len()
}

pub fn rule_matches(pattern: &str, host: &str) -> bool {
    let pat = pattern.trim().to_ascii_lowercase();
    let host = normalize_host(host);
    if pat.is_empty() || host.is_empty() {
        return false;
    }
    if pat == "*" {
        return true;
    }
    if pat.contains('*') {
        return glob_match(&pat, &host);
    }
    if let Some(suffix) = pat.strip_prefix('.') {
        return host == suffix || host.ends_with(&format!(".{suffix}"));
    }
    host == pat || host.ends_with(&format!(".{pat}"))
}

fn rule_specificity(pattern: &str) -> usize {
    pattern.chars().filter(|c| *c != '*').count()
}

/// Index of the most specific matching rule; ties go to the newer (higher id) rule.
pub fn best_rule_index(rules: &[Rule], host: &str) -> Option<usize> {
    let mut best: Option<(usize, usize, u64)> = None;
    for (i, r) in rules.iter().enumerate() {
        if !rule_matches(&r.pattern, host) {
            continue;
        }
        let spec = rule_specificity(&r.pattern);
        match best {
            None => best = Some((i, spec, r.id)),
            Some((_, bspec, bid)) if spec > bspec || (spec == bspec && r.id > bid) => {
                best = Some((i, spec, r.id));
            }
            _ => {}
        }
    }
    best.map(|(i, _, _)| i)
}

fn valid_action(action: &str) -> bool {
    action == "proxy" || action == "direct"
}

#[derive(Deserialize)]
struct UpdateRuleInput {
    #[serde(default)]
    rules: Vec<Rule>,
    pattern: String,
    action: String,
}

#[derive(Serialize)]
struct UpdateRuleOutput {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    rules: Vec<Rule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    removed: Option<u64>,
}

fn update_rule_impl(input: UpdateRuleInput) -> UpdateRuleOutput {
    let Some(pattern) = normalize_pattern(&input.pattern) else {
        return UpdateRuleOutput {
            ok: false,
            error: Some("规则模式无效：请使用域名、*.example.com 或 *".into()),
            rules: input.rules,
            removed: None,
        };
    };
    let mut rules = input.rules;
    let action = input.action.to_ascii_lowercase();
    if action == "auto" {
        let before = rules.len();
        rules.retain(|r| r.pattern != pattern);
        let removed = (before - rules.len()) as u64;
        return UpdateRuleOutput {
            ok: true,
            error: None,
            rules,
            removed: Some(removed),
        };
    }
    if !valid_action(&action) {
        return UpdateRuleOutput {
            ok: false,
            error: Some("action 必须是 proxy、direct 或 auto".into()),
            rules,
            removed: None,
        };
    }
    if let Some(existing) = rules.iter_mut().find(|r| r.pattern == pattern) {
        existing.action = action;
    } else {
        let id = rules.iter().map(|r| r.id).max().unwrap_or(0) + 1;
        rules.push(Rule { id, pattern, action });
    }
    UpdateRuleOutput {
        ok: true,
        error: None,
        rules,
        removed: None,
    }
}

#[no_mangle]
pub extern "C" fn update_rule(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: UpdateRuleInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
        serde_json::to_string(&update_rule_impl(input)).map_err(|e| e.to_string())
    })();
    match out {
        Ok(s) => to_c_string(s),
        Err(e) => to_c_string(
            serde_json::json!({ "ok": false, "error": e, "rules": [] }).to_string(),
        ),
    }
}

#[derive(Deserialize)]
struct RemoveRuleInput {
    #[serde(default)]
    rules: Vec<Rule>,
    id: u64,
}

#[derive(Serialize)]
struct RemoveRuleOutput {
    ok: bool,
    rules: Vec<Rule>,
    removed: bool,
}

#[no_mangle]
pub extern "C" fn remove_rule(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: RemoveRuleInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
        let mut rules = input.rules;
        let before = rules.len();
        rules.retain(|r| r.id != input.id);
        let removed = rules.len() != before;
        serde_json::to_string(&RemoveRuleOutput {
            ok: true,
            rules,
            removed,
        })
        .map_err(|e| e.to_string())
    })();
    match out {
        Ok(s) => to_c_string(s),
        Err(e) => to_c_string(
            serde_json::json!({ "ok": false, "error": e, "rules": [] }).to_string(),
        ),
    }
}

#[derive(Deserialize)]
struct FindRuleInput {
    #[serde(default)]
    rules: Vec<Rule>,
    host: String,
}

/// Returns the best matching rule as a JSON object, or `null`.
#[no_mangle]
pub extern "C" fn find_rule(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: FindRuleInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
        let rule = best_rule_index(&input.rules, &input.host).map(|i| &input.rules[i]);
        serde_json::to_string(&rule).map_err(|e| e.to_string())
    })();
    match out {
        Ok(s) => to_c_string(s),
        Err(_) => to_c_string("null".into()),
    }
}

// ---------------------------------------------------------------------------
// Probe classification
// ---------------------------------------------------------------------------

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProbeOutcome {
    pub ok: bool,
    #[serde(default)]
    pub rtt_ms: Option<u64>,
    #[serde(default)]
    pub status: Option<u16>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ClassifyInput {
    #[serde(default)]
    #[allow(dead_code)]
    host: String,
    #[serde(default)]
    #[allow(dead_code)]
    url: String,
    direct: ProbeOutcome,
    #[serde(default)]
    proxy: Option<ProbeOutcome>,
    threshold_ms: u64,
    #[serde(default)]
    upstream_configured: bool,
}

#[derive(Serialize)]
struct Classification {
    poor: bool,
    recommended: String,
    reason: String,
}

fn classify_impl(input: &ClassifyInput) -> Classification {
    let threshold = input.threshold_ms.max(1);
    let poor = !input.direct.ok || input.direct.rtt_ms.unwrap_or(u64::MAX) >= threshold;
    if !poor {
        let rtt = input.direct.rtt_ms.unwrap_or(0);
        return Classification {
            poor: false,
            recommended: "direct".into(),
            reason: format!("直连良好 {rtt}ms"),
        };
    }
    let direct_desc = if input.direct.ok {
        format!("直连 {}ms", input.direct.rtt_ms.unwrap_or(0))
    } else {
        format!(
            "直连失败({})",
            input
                .direct
                .error
                .clone()
                .unwrap_or_else(|| "未知错误".into())
        )
    };
    if let Some(proxy) = &input.proxy {
        if proxy.ok {
            let pr = proxy.rtt_ms.unwrap_or(0);
            return Classification {
                poor: true,
                recommended: "proxy".into(),
                reason: format!("{direct_desc}，上游代理 {pr}ms，自动走代理"),
            };
        }
    }
    if !input.upstream_configured {
        Classification {
            poor: true,
            recommended: "direct".into(),
            reason: format!("{direct_desc}，尚未配置上游代理"),
        }
    } else {
        let perr = input
            .proxy
            .as_ref()
            .and_then(|p| p.error.clone())
            .unwrap_or_else(|| "未检测".into());
        Classification {
            poor: true,
            recommended: "direct".into(),
            reason: format!("{direct_desc}，上游代理不可用({perr})"),
        }
    }
}

#[no_mangle]
pub extern "C" fn classify_probe(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: ClassifyInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
        serde_json::to_string(&classify_impl(&input)).map_err(|e| e.to_string())
    })();
    match out {
        Ok(s) => to_c_string(s),
        Err(e) => to_c_string(
            serde_json::json!({
                "error": e,
                "poor": false,
                "recommended": "direct",
                "reason": "探测结果解析失败"
            })
            .to_string(),
        ),
    }
}

// ---------------------------------------------------------------------------
// PAC generation
// ---------------------------------------------------------------------------

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PacOverride {
    pub host: String,
    /// "direct" or "proxy" (proxy-only, no DIRECT fallback, so failures are detectable).
    pub action: String,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PacInput {
    #[serde(default)]
    pub rules: Vec<Rule>,
    #[serde(default)]
    pub poor_hosts: Vec<String>,
    #[serde(default)]
    pub auto_route: bool,
    #[serde(default)]
    pub proxy_type: String,
    #[serde(default)]
    pub proxy_host: String,
    #[serde(default)]
    pub proxy_port: u16,
    #[serde(default)]
    pub r#override: Option<PacOverride>,
}

fn sanitize_pac_host(input: &str) -> String {
    let trimmed = input.trim();
    let host = trimmed
        .trim_start_matches('[')
        .trim_end_matches(']')
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '_'))
        .collect::<String>();
    if host.is_empty() {
        "127.0.0.1".to_string()
    } else {
        host
    }
}

fn format_host_port(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn js_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

pub fn build_pac_impl(input: &PacInput) -> String {
    let host = sanitize_pac_host(&input.proxy_host);
    let is_socks5 = input.proxy_type.eq_ignore_ascii_case("socks5");
    let default_port = if is_socks5 { 7892 } else { 7891 };
    let port = if input.proxy_port == 0 {
        default_port
    } else {
        input.proxy_port
    };
    let proxy_var = if is_socks5 {
        format!("SOCKS5 {}", format_host_port(&host, port))
    } else {
        format!("PROXY {}", format_host_port(&host, port))
    };
    let proxy_only = js_string(&proxy_var);
    let proxy_fallback = js_string(&format!("{proxy_var}; DIRECT"));

    // Sort rules most specific first; ties: higher id first.
    let mut rules: Vec<&Rule> = input
        .rules
        .iter()
        .filter(|r| valid_action(&r.action) && !r.pattern.trim().is_empty())
        .collect();
    rules.sort_by(|a, b| {
        rule_specificity(&b.pattern)
            .cmp(&rule_specificity(&a.pattern))
            .then_with(|| b.id.cmp(&a.id))
    });
    let rules_js = format!(
        "[{}]",
        rules
            .iter()
            .map(|r| {
                format!(
                    "[{}, {}]",
                    js_string(&r.pattern.to_ascii_lowercase()),
                    js_string(&r.action)
                )
            })
            .collect::<Vec<_>>()
            .join(", ")
    );

    let mut poor: Vec<String> = input
        .poor_hosts
        .iter()
        .map(|h| normalize_host(h))
        .filter(|h| !h.is_empty())
        .collect();
    poor.sort();
    poor.dedup();
    let poor_js = format!(
        "[{}]",
        poor.iter().map(|h| js_string(h)).collect::<Vec<_>>().join(", ")
    );

    let override_js = match &input.r#override {
        Some(ov) => {
            let h = normalize_host(&ov.host);
            if h.is_empty() {
                String::new()
            } else if ov.action == "proxy" {
                format!(
                    "      if (h == {}) return {};\n",
                    js_string(&h),
                    proxy_only
                )
            } else {
                format!("      if (h == {}) return \"DIRECT\";\n", js_string(&h))
            }
        }
        None => String::new(),
    };

    let auto_flag = if input.auto_route { "true" } else { "false" };

    format!(
        r#"function FindProxyForURL(url, host) {{
  if (!host) return "DIRECT";
  var h = host.toLowerCase();
  if (h == "localhost" || h == "127.0.0.1" || h == "::1" || h == "[::1]" || h == "0.0.0.0") return "DIRECT";
  if (h.length > 6 && h.substring(h.length - 6) == ".local") return "DIRECT";
  var PROXY_ONLY = {proxy_only};
  var PROXY_FALLBACK = {proxy_fallback};
  var RULES = {rules_js};
  var POOR = {poor_js};
  var AUTO = {auto_flag};
{override_js}  function globMatch(p, s) {{
    var pi = 0, si = 0, star = -1, mark = 0;
    while (si < s.length) {{
      if (pi < p.length && p.charAt(pi) == s.charAt(si)) {{ pi++; si++; }}
      else if (pi < p.length && p.charAt(pi) == "*") {{ star = pi; mark = si; pi++; }}
      else if (star >= 0) {{ pi = star + 1; mark++; si = mark; }}
      else return false;
    }}
    while (pi < p.length && p.charAt(pi) == "*") pi++;
    return pi == p.length;
  }}
  function ruleMatches(p, hh) {{
    if (p == "*") return true;
    if (p.indexOf("*") >= 0) return globMatch(p, hh);
    if (p.charAt(0) == ".") {{
      var sfx = p.substring(1);
      return hh == sfx || (hh.length > sfx.length && hh.substring(hh.length - sfx.length - 1) == "." + sfx);
    }}
    return hh == p || (hh.length > p.length && hh.substring(hh.length - p.length - 1) == "." + p);
  }}
  for (var i = 0; i < RULES.length; i++) {{
    if (ruleMatches(RULES[i][0], h)) {{
      return RULES[i][1] == "proxy" ? PROXY_FALLBACK : "DIRECT";
    }}
  }}
  if (AUTO) {{
    for (var j = 0; j < POOR.length; j++) {{
      if (POOR[j] == h) return PROXY_FALLBACK;
    }}
  }}
  return "DIRECT";
}}
"#
    )
}

#[no_mangle]
pub extern "C" fn build_pac(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: PacInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
        Ok::<String, String>(build_pac_impl(&input))
    })();
    match out {
        Ok(s) => to_c_string(s),
        Err(_) => to_c_string(
            "function FindProxyForURL(url, host) { return \"DIRECT\"; }\n".into(),
        ),
    }
}

// ---------------------------------------------------------------------------
// Upstream URL parsing
// ---------------------------------------------------------------------------

pub const DEFAULT_HTTP_PORT: u16 = 7891;
pub const DEFAULT_SOCKS5_PORT: u16 = 7892;

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct UpstreamInfo {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheme: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

fn upstream_err(message: impl Into<String>) -> UpstreamInfo {
    UpstreamInfo {
        ok: false,
        error: Some(message.into()),
        url: None,
        scheme: None,
        host: None,
        port: None,
        username: None,
        password: None,
    }
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16);
            let lo = (bytes[i + 2] as char).to_digit(16);
            if let (Some(hi), Some(lo)) = (hi, lo) {
                out.push((hi * 16 + lo) as u8);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn format_host_for_url(host: &str) -> String {
    if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

/// Parse and normalize an upstream proxy URL.
///
/// Supported schemes: `http://`, `socks5://` and `socks5h://` (normalized to
/// `socks5`). When the port is omitted, HTTP defaults to 7891 and SOCKS5 to
/// 7892. Credentials are split out from the URL for `chrome.webRequest`
/// proxy authentication.
pub fn parse_upstream_impl(raw: &str) -> UpstreamInfo {
    let input = raw.trim();
    if input.is_empty() {
        return upstream_err("上游代理地址为空");
    }
    let with_scheme = if input.contains("://") {
        input.to_string()
    } else {
        format!("http://{input}")
    };
    let Some((scheme_raw, rest)) = with_scheme.split_once("://") else {
        return upstream_err("上游代理地址格式无效");
    };
    let scheme = scheme_raw.to_ascii_lowercase();
    let normalized_scheme = match scheme.as_str() {
        "http" => "http",
        "socks5" | "socks5h" => "socks5",
        _ => return upstream_err("仅支持 http:// 或 socks5:// 上游代理"),
    };
    let default_port = if normalized_scheme == "socks5" {
        DEFAULT_SOCKS5_PORT
    } else {
        DEFAULT_HTTP_PORT
    };

    // Strip path/query/fragment after the authority.
    let authority = rest
        .split(|c| c == '/' || c == '?' || c == '#')
        .next()
        .unwrap_or("");
    if authority.is_empty() {
        return upstream_err("缺少上游代理主机名");
    }

    let (userinfo, hostport) = match authority.rfind('@') {
        Some(idx) => (Some(&authority[..idx]), &authority[idx + 1..]),
        None => (None, authority),
    };
    if hostport.is_empty() {
        return upstream_err("缺少上游代理主机名");
    }

    let (host, port) = if let Some(rest) = hostport.strip_prefix('[') {
        let Some(end) = rest.find(']') else {
            return upstream_err("IPv6 地址缺少右括号");
        };
        let host = rest[..end].to_ascii_lowercase();
        if host.is_empty() {
            return upstream_err("缺少上游代理主机名");
        }
        let after = &rest[end + 1..];
        let port = if after.is_empty() {
            default_port
        } else if let Some(p) = after.strip_prefix(':') {
            match p.parse::<u16>() {
                Ok(0) | Err(_) => return upstream_err("端口无效，应为 1~65535"),
                Ok(p) => p,
            }
        } else {
            return upstream_err("IPv6 地址后存在无效字符");
        };
        (host, port)
    } else {
        let colon_count = hostport.matches(':').count();
        let (host, port) = if colon_count == 0 {
            (hostport, default_port)
        } else if colon_count == 1 {
            let (h, p) = hostport.split_once(':').unwrap();
            let port = if p.is_empty() {
                default_port
            } else {
                match p.parse::<u16>() {
                    Ok(0) | Err(_) => return upstream_err("端口无效，应为 1~65535"),
                    Ok(p) => p,
                }
            };
            (h, port)
        } else {
            // Bare IPv6 without brackets.
            (hostport, default_port)
        };
        let host = host.trim().to_ascii_lowercase();
        if host.is_empty() {
            return upstream_err("缺少上游代理主机名");
        }
        (host, port)
    };

    let valid_host = host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'));
    if !valid_host {
        return upstream_err("上游代理主机名包含无效字符");
    }

    let (raw_user, raw_pass) = match userinfo {
        Some(ui) => match ui.split_once(':') {
            Some((u, p)) => (u, p),
            None => (ui, ""),
        },
        None => ("", ""),
    };
    let username = percent_decode(raw_user);
    let password = percent_decode(raw_pass);
    let userinfo_out = if userinfo.is_some() {
        format!("{raw_user}:{raw_pass}@")
    } else {
        String::new()
    };
    let url = format!(
        "{normalized_scheme}://{userinfo_out}{}:{port}",
        format_host_for_url(&host)
    );

    UpstreamInfo {
        ok: true,
        error: None,
        url: Some(url),
        scheme: Some(normalized_scheme.to_string()),
        host: Some(host),
        port: Some(port),
        username: if username.is_empty() {
            None
        } else {
            Some(username)
        },
        password: if password.is_empty() && raw_pass.is_empty() {
            None
        } else {
            Some(password)
        },
    }
}

#[derive(Deserialize)]
struct ParseUpstreamInput {
    input: String,
}

#[no_mangle]
pub extern "C" fn parse_upstream(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: ParseUpstreamInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
        serde_json::to_string(&parse_upstream_impl(&input.input))
            .map_err(|e| e.to_string())
    })();
    match out {
        Ok(s) => to_c_string(s),
        Err(e) => to_c_string(
            serde_json::to_string(&upstream_err(e))
                .unwrap_or_else(|_| r#"{"ok":false,"error":"internal error"}"#.into()),
        ),
    }
}

// ---------------------------------------------------------------------------
// mihomo API support
// ---------------------------------------------------------------------------

pub const DEFAULT_MIHOMO_API_PORT: u16 = 9090;

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct MihomoApiInfo {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub port: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub secret: Option<String>,
}

fn mihomo_api_err(message: impl Into<String>) -> MihomoApiInfo {
    MihomoApiInfo {
        ok: false,
        error: Some(message.into()),
        url: None,
        host: None,
        port: None,
        secret: None,
    }
}

fn parse_port_strict(raw: &str) -> Result<u16, String> {
    match raw.parse::<u16>() {
        Ok(0) | Err(_) => Err("端口无效，应为 1~65535".into()),
        Ok(p) => Ok(p),
    }
}

/// Parse and normalize a mihomo external-controller (API) address.
///
/// Examples: `127.0.0.1` → `http://127.0.0.1:9090`,
/// `http://127.0.0.1` → `http://127.0.0.1:9090`, `https://host:9090`.
/// Optional userinfo (`http://:secret@host:9090` or `http://secret@host:9090`)
/// is split out as the Bearer `secret` so it never stays in the stored URL.
pub fn parse_mihomo_api_impl(raw: &str) -> MihomoApiInfo {
    let input = raw.trim();
    if input.is_empty() {
        return mihomo_api_err("mihomo API 地址为空");
    }
    let with_scheme = if input.contains("://") {
        input.to_string()
    } else {
        format!("http://{input}")
    };
    let Some((scheme_raw, rest)) = with_scheme.split_once("://") else {
        return mihomo_api_err("mihomo API 地址格式无效");
    };
    let scheme = scheme_raw.to_ascii_lowercase();
    if scheme != "http" && scheme != "https" {
        return mihomo_api_err("仅支持 http:// 或 https:// mihomo API 地址");
    }
    let authority = rest
        .split(|c| c == '/' || c == '?' || c == '#')
        .next()
        .unwrap_or("");
    if authority.is_empty() {
        return mihomo_api_err("缺少 mihomo API 主机名");
    }
    let (userinfo, hostport) = match authority.rfind('@') {
        Some(idx) => (Some(&authority[..idx]), &authority[idx + 1..]),
        None => (None, authority),
    };
    if hostport.is_empty() {
        return mihomo_api_err("缺少 mihomo API 主机名");
    }

    let (host, port) = if let Some(rest) = hostport.strip_prefix('[') {
        let Some(end) = rest.find(']') else {
            return mihomo_api_err("IPv6 地址缺少右括号");
        };
        let host = rest[..end].to_ascii_lowercase();
        if host.is_empty() {
            return mihomo_api_err("缺少 mihomo API 主机名");
        }
        let after = &rest[end + 1..];
        let port = if after.is_empty() {
            DEFAULT_MIHOMO_API_PORT
        } else if let Some(p) = after.strip_prefix(':') {
            match parse_port_strict(p) {
                Ok(p) => p,
                Err(e) => return mihomo_api_err(e),
            }
        } else {
            return mihomo_api_err("IPv6 地址后存在无效字符");
        };
        (host, port)
    } else {
        let colon_count = hostport.matches(':').count();
        let (host, port) = if colon_count == 0 {
            (hostport, DEFAULT_MIHOMO_API_PORT)
        } else if colon_count == 1 {
            let (h, p) = hostport.split_once(':').unwrap();
            let port = if p.is_empty() {
                DEFAULT_MIHOMO_API_PORT
            } else {
                match parse_port_strict(p) {
                    Ok(p) => p,
                    Err(e) => return mihomo_api_err(e),
                }
            };
            (h, port)
        } else {
            (hostport, DEFAULT_MIHOMO_API_PORT)
        };
        (host.trim().to_ascii_lowercase(), port)
    };
    if host.is_empty() {
        return mihomo_api_err("缺少 mihomo API 主机名");
    }
    let valid_host = host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | ':'));
    if !valid_host {
        return mihomo_api_err("mihomo API 主机名包含无效字符");
    }

    let secret = userinfo.and_then(|ui| {
        let raw_secret = match ui.split_once(':') {
            Some((_, pass)) => pass,
            None => ui,
        };
        let decoded = percent_decode(raw_secret);
        if decoded.is_empty() {
            None
        } else {
            Some(decoded)
        }
    });

    MihomoApiInfo {
        ok: true,
        error: None,
        url: Some(format!(
            "{scheme}://{}:{port}",
            format_host_for_url(&host)
        )),
        host: Some(host),
        port: Some(port),
        secret,
    }
}

#[derive(Deserialize)]
struct ParseMihomoApiInput {
    input: String,
}

#[no_mangle]
pub extern "C" fn parse_mihomo_api(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: ParseMihomoApiInput =
            serde_json::from_str(&s).map_err(|e| e.to_string())?;
        serde_json::to_string(&parse_mihomo_api_impl(&input.input)).map_err(|e| e.to_string())
    })();
    match out {
        Ok(s) => to_c_string(s),
        Err(e) => to_c_string(
            serde_json::to_string(&mihomo_api_err(e))
                .unwrap_or_else(|_| r#"{"ok":false,"error":"internal error"}"#.into()),
        ),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PickMihomoNodeInput {
    #[serde(default)]
    delays: std::collections::BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    current: Option<String>,
    #[serde(default)]
    min_improve_ratio: Option<f64>,
}

#[derive(Serialize)]
struct PickMihomoNodeOutput {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    node: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    delay_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    current_delay_ms: Option<u64>,
    switch: bool,
}

fn is_special_mihomo_node(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_uppercase().as_str(),
        "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE"
    )
}

fn delay_value_to_ms(value: &serde_json::Value) -> Option<u64> {
    let n = match value {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    if n.is_finite() && n > 0.0 {
        Some(n.round() as u64)
    } else {
        None
    }
}

fn pick_mihomo_node_impl(input: &PickMihomoNodeInput) -> PickMihomoNodeOutput {
    let mut candidates: Vec<(String, u64)> = input
        .delays
        .iter()
        .filter(|(name, _)| !is_special_mihomo_node(name))
        .filter_map(|(name, value)| delay_value_to_ms(value).map(|ms| (name.clone(), ms)))
        .collect();
    candidates.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.cmp(&b.0)));
    let Some((best_name, best_delay)) = candidates.first() else {
        return PickMihomoNodeOutput {
            ok: false,
            error: Some("没有可用的 mihomo 节点".into()),
            node: None,
            delay_ms: None,
            current_delay_ms: None,
            switch: false,
        };
    };

    let current_name = input.current.clone().unwrap_or_default();
    let current_delay = if current_name.is_empty() {
        None
    } else {
        candidates
            .iter()
            .find(|(name, _)| name == &current_name)
            .map(|(_, ms)| *ms)
    };
    let ratio = input.min_improve_ratio.unwrap_or(0.15).clamp(0.0, 0.99);

    match current_delay {
        Some(cur_ms) => {
            let should_switch = best_name != &current_name
                && (*best_delay as f64) < (cur_ms as f64) * (1.0 - ratio);
            if should_switch {
                PickMihomoNodeOutput {
                    ok: true,
                    error: None,
                    node: Some(best_name.clone()),
                    delay_ms: Some(*best_delay),
                    current_delay_ms: Some(cur_ms),
                    switch: true,
                }
            } else {
                PickMihomoNodeOutput {
                    ok: true,
                    error: None,
                    node: Some(current_name),
                    delay_ms: Some(cur_ms),
                    current_delay_ms: Some(cur_ms),
                    switch: false,
                }
            }
        }
        None => PickMihomoNodeOutput {
            ok: true,
            error: None,
            node: Some(best_name.clone()),
            delay_ms: Some(*best_delay),
            current_delay_ms: None,
            switch: true,
        },
    }
}

#[no_mangle]
pub extern "C" fn pick_mihomo_node(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: PickMihomoNodeInput =
            serde_json::from_str(&s).map_err(|e| e.to_string())?;
        serde_json::to_string(&pick_mihomo_node_impl(&input)).map_err(|e| e.to_string())
    })();
    match out {
        Ok(s) => to_c_string(s),
        Err(e) => to_c_string(
            serde_json::json!({
                "ok": false,
                "error": e,
                "switch": false
            })
            .to_string(),
        ),
    }
}

// ---------------------------------------------------------------------------
// mihomo rule-set testing (/rules API)
// ---------------------------------------------------------------------------

#[derive(Deserialize, Default)]
struct MihomoRuleExtra {
    #[serde(default)]
    disabled: bool,
}

#[derive(Deserialize)]
struct MihomoRuleEntry {
    #[serde(default)]
    index: Option<u64>,
    #[serde(rename = "type")]
    rule_type: String,
    #[serde(default)]
    payload: String,
    #[serde(default)]
    proxy: String,
    #[serde(default)]
    extra: Option<MihomoRuleExtra>,
}

#[derive(Deserialize)]
struct MatchMihomoRuleInput {
    #[serde(default)]
    url: String,
    #[serde(default)]
    host: String,
    #[serde(default)]
    rules: Vec<MihomoRuleEntry>,
}

#[derive(Serialize)]
struct MihomoRuleMatch {
    index: u64,
    #[serde(rename = "type")]
    rule_type: String,
    payload: String,
    target: String,
}

#[derive(Serialize)]
struct MatchMihomoRuleOutput {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
    host: String,
    matched: Option<MihomoRuleMatch>,
    rules_count: usize,
    skipped: usize,
}

fn host_from_url(url: &str) -> String {
    let input = url.trim();
    if input.is_empty() {
        return String::new();
    }
    let rest = match input.split_once("://") {
        Some((_, r)) => r,
        None => input,
    };
    let authority = rest
        .split(|c| matches!(c, '/' | '?' | '#'))
        .next()
        .unwrap_or("");
    let authority = authority.rsplit_once('@').map(|(_, h)| h).unwrap_or(authority);
    let host = if let Some(inner) = authority.strip_prefix('[') {
        inner.split_once(']').map(|(h, _)| h).unwrap_or(inner)
    } else if authority.matches(':').count() == 1 {
        authority.split_once(':').map(|(h, _)| h).unwrap_or(authority)
    } else {
        authority
    };
    normalize_host(host)
}

fn ipv4_to_u32(s: &str) -> Option<u32> {
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut value = 0u32;
    for part in parts {
        if part.is_empty() || part.len() > 3 || !part.chars().all(|c| c.is_ascii_digit()) {
            return None;
        }
        let n: u32 = part.parse().ok()?;
        if n > 255 {
            return None;
        }
        value = (value << 8) | n;
    }
    Some(value)
}

fn cidr_match(host: &str, payload: &str) -> Option<bool> {
    let (network, prefix_raw) = payload.split_once('/')?;
    let prefix: u32 = prefix_raw.trim().parse().ok()?;
    if let (Some(addr), Some(net)) = (ipv4_to_u32(host), ipv4_to_u32(network)) {
        if prefix > 32 {
            return None;
        }
        let mask = if prefix == 0 {
            0
        } else {
            u32::MAX << (32 - prefix)
        };
        return Some((addr & mask) == (net & mask));
    }
    let addr: std::net::Ipv6Addr = host.parse().ok()?;
    let net: std::net::Ipv6Addr = network.parse().ok()?;
    if prefix > 128 {
        return None;
    }
    let mask = if prefix == 0 {
        0u128
    } else {
        u128::MAX << (128 - prefix)
    };
    Some((u128::from(addr) & mask) == (u128::from(net) & mask))
}

fn match_mihomo_rule_impl(input: &MatchMihomoRuleInput) -> MatchMihomoRuleOutput {
    let host = if !input.host.trim().is_empty() {
        normalize_host(&input.host)
    } else {
        host_from_url(&input.url)
    };
    if host.is_empty() {
        return MatchMihomoRuleOutput {
            ok: false,
            error: Some("URL 或主机名为空".into()),
            host,
            matched: None,
            rules_count: input.rules.len(),
            skipped: 0,
        };
    }

    let mut skipped = 0usize;
    let mut matched = None;
    for (pos, entry) in input.rules.iter().enumerate() {
        if entry
            .extra
            .as_ref()
            .map(|extra| extra.disabled)
            .unwrap_or(false)
        {
            continue;
        }
        let rule_type = entry.rule_type.trim().to_ascii_lowercase();
        let payload = entry.payload.trim();
        let lowered = payload.trim_end_matches('.').to_ascii_lowercase();
        let is_match = match rule_type.as_str() {
            "domain" => !lowered.is_empty() && host == lowered,
            "domainsuffix" => {
                let suffix = lowered.trim_start_matches('.');
                !suffix.is_empty() && (host == suffix || host.ends_with(&format!(".{suffix}")))
            }
            "domainkeyword" => !lowered.is_empty() && host.contains(&lowered),
            "domainwildcard" => !lowered.is_empty() && glob_match(&lowered, &host),
            "ipcidr" | "ipcidr6" => match cidr_match(&host, payload) {
                Some(v) => v,
                None => {
                    skipped += 1;
                    false
                }
            },
            "match" => true,
            _ => {
                skipped += 1;
                false
            }
        };
        if is_match {
            matched = Some(MihomoRuleMatch {
                index: entry.index.unwrap_or(pos as u64),
                rule_type: entry.rule_type.clone(),
                payload: entry.payload.clone(),
                target: entry.proxy.clone(),
            });
            break;
        }
    }

    MatchMihomoRuleOutput {
        ok: true,
        error: None,
        host,
        matched,
        rules_count: input.rules.len(),
        skipped,
    }
}

#[no_mangle]
pub extern "C" fn match_mihomo_rule(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: MatchMihomoRuleInput =
            serde_json::from_str(&s).map_err(|e| e.to_string())?;
        serde_json::to_string(&match_mihomo_rule_impl(&input)).map_err(|e| e.to_string())
    })();
    match out {
        Ok(s) => to_c_string(s),
        Err(e) => to_c_string(
            serde_json::json!({
                "ok": false,
                "error": e,
                "host": "",
                "matched": null,
                "rules_count": 0,
                "skipped": 0
            })
            .to_string(),
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule(id: u64, pattern: &str, action: &str) -> Rule {
        Rule {
            id,
            pattern: pattern.into(),
            action: action.into(),
        }
    }

    #[test]
    fn normalizes_patterns() {
        assert_eq!(
            normalize_pattern("https://Example.com:8443/a/b").as_deref(),
            Some("example.com")
        );
        assert_eq!(normalize_pattern("*.Foo.com").as_deref(), Some("*.foo.com"));
        assert_eq!(normalize_pattern("  "), None);
        assert_eq!(normalize_pattern("bad<script>"), None);
    }

    #[test]
    fn matches_domains_and_subdomains() {
        assert!(rule_matches("example.com", "example.com"));
        assert!(rule_matches("example.com", "www.example.com"));
        assert!(!rule_matches("example.com", "notexample.com"));
        assert!(rule_matches("*.example.com", "www.example.com"));
        assert!(!rule_matches("*.example.com", "example.com"));
        assert!(rule_matches("*", "anything.test"));
    }

    #[test]
    fn most_specific_rule_wins() {
        let rules = vec![
            rule(1, "example.com", "proxy"),
            rule(2, "slow.example.com", "direct"),
        ];
        assert_eq!(best_rule_index(&rules, "www.example.com"), Some(0));
        assert_eq!(best_rule_index(&rules, "slow.example.com"), Some(1));
    }

    #[test]
    fn update_rule_upserts_and_removes_auto() {
        let out = update_rule_impl(UpdateRuleInput {
            rules: vec![],
            pattern: "https://Example.com/path".into(),
            action: "proxy".into(),
        });
        assert!(out.ok);
        assert_eq!(out.rules.len(), 1);
        assert_eq!(out.rules[0].pattern, "example.com");
        assert_eq!(out.rules[0].id, 1);

        let out = update_rule_impl(UpdateRuleInput {
            rules: out.rules,
            pattern: "example.com".into(),
            action: "direct".into(),
        });
        assert_eq!(out.rules.len(), 1);
        assert_eq!(out.rules[0].action, "direct");

        let out = update_rule_impl(UpdateRuleInput {
            rules: out.rules,
            pattern: "example.com".into(),
            action: "auto".into(),
        });
        assert!(out.rules.is_empty());
        assert_eq!(out.removed, Some(1));
    }

    #[test]
    fn classifies_slow_direct_with_good_proxy() {
        let input = ClassifyInput {
            host: "example.com".into(),
            url: "https://example.com/".into(),
            direct: ProbeOutcome {
                ok: true,
                rtt_ms: Some(2500),
                status: None,
                error: None,
            },
            proxy: Some(ProbeOutcome {
                ok: true,
                rtt_ms: Some(120),
                status: None,
                error: None,
            }),
            threshold_ms: 1200,
            upstream_configured: true,
        };
        let c = classify_impl(&input);
        assert!(c.poor);
        assert_eq!(c.recommended, "proxy");
    }

    #[test]
    fn classifies_good_direct_and_failed_proxy() {
        let direct_good = ClassifyInput {
            host: "a.test".into(),
            url: "https://a.test/".into(),
            direct: ProbeOutcome {
                ok: true,
                rtt_ms: Some(80),
                status: Some(200),
                error: None,
            },
            proxy: None,
            threshold_ms: 1200,
            upstream_configured: true,
        };
        let c = classify_impl(&direct_good);
        assert!(!c.poor);
        assert_eq!(c.recommended, "direct");

        let direct_fail = ClassifyInput {
            host: "b.test".into(),
            url: "https://b.test/".into(),
            direct: ProbeOutcome {
                ok: false,
                rtt_ms: None,
                status: None,
                error: Some("timeout".into()),
            },
            proxy: Some(ProbeOutcome {
                ok: false,
                rtt_ms: None,
                status: None,
                error: Some("refused".into()),
            }),
            threshold_ms: 1200,
            upstream_configured: true,
        };
        let c = classify_impl(&direct_fail);
        assert!(c.poor);
        assert_eq!(c.recommended, "direct");
    }

    #[test]
    fn pac_contains_defaults_and_rules() {
        let input = PacInput {
            rules: vec![rule(1, "slow.test", "proxy"), rule(2, "fast.test", "direct")],
            poor_hosts: vec!["bad.test".into()],
            auto_route: true,
            proxy_type: "socks5".into(),
            proxy_host: "127.0.0.1".into(),
            proxy_port: 7892,
            r#override: Some(PacOverride {
                host: "bad.test".into(),
                action: "proxy".into(),
            }),
        };
        let pac = build_pac_impl(&input);
        assert!(pac.contains("SOCKS5 127.0.0.1:7892"));
        assert!(pac.contains("[\"slow.test\", \"proxy\"]"));
        assert!(pac.contains("[\"bad.test\"]"));
        assert!(pac.contains("if (h == \"bad.test\") return \"SOCKS5 127.0.0.1:7892\";"));
    }

    #[test]
    fn parses_upstream_defaults_per_scheme() {
        let http = parse_upstream_impl("http://127.0.0.1");
        assert!(http.ok);
        assert_eq!(http.scheme.as_deref(), Some("http"));
        assert_eq!(http.port, Some(7891));
        assert_eq!(http.url.as_deref(), Some("http://127.0.0.1:7891"));

        let http2 = parse_upstream_impl("127.0.0.1");
        assert!(http2.ok);
        assert_eq!(http2.port, Some(7891));

        let socks = parse_upstream_impl("socks5://127.0.0.1");
        assert!(socks.ok);
        assert_eq!(socks.scheme.as_deref(), Some("socks5"));
        assert_eq!(socks.port, Some(7892));
        assert_eq!(socks.url.as_deref(), Some("socks5://127.0.0.1:7892"));

        let socksh = parse_upstream_impl("socks5h://127.0.0.1:1080");
        assert!(socksh.ok);
        assert_eq!(socksh.scheme.as_deref(), Some("socks5"));
        assert_eq!(socksh.port, Some(1080));
    }

    #[test]
    fn parses_upstream_credentials_and_ipv6() {
        let auth = parse_upstream_impl("http://user:pass@127.0.0.1:7891/ignored");
        assert!(auth.ok);
        assert_eq!(auth.username.as_deref(), Some("user"));
        assert_eq!(auth.password.as_deref(), Some("pass"));
        assert_eq!(auth.host.as_deref(), Some("127.0.0.1"));
        assert_eq!(auth.url.as_deref(), Some("http://user:pass@127.0.0.1:7891"));

        let v6 = parse_upstream_impl("socks5://[::1]");
        assert!(v6.ok);
        assert_eq!(v6.host.as_deref(), Some("::1"));
        assert_eq!(v6.port, Some(7892));
        assert_eq!(v6.url.as_deref(), Some("socks5://[::1]:7892"));
    }

    #[test]
    fn rejects_invalid_upstreams() {
        assert!(!parse_upstream_impl("").ok);
        assert!(!parse_upstream_impl("ftp://127.0.0.1:21").ok);
        assert!(!parse_upstream_impl("http://127.0.0.1:99999").ok);
        assert!(!parse_upstream_impl("http://bad host:7891").ok);
    }

    #[test]
    fn parses_mihomo_api_with_default_port() {
        let bare = parse_mihomo_api_impl("127.0.0.1");
        assert!(bare.ok);
        assert_eq!(bare.url.as_deref(), Some("http://127.0.0.1:9090"));
        assert_eq!(bare.host.as_deref(), Some("127.0.0.1"));
        assert_eq!(bare.port, Some(9090));

        let with_scheme = parse_mihomo_api_impl("http://127.0.0.1:9090/");
        assert!(with_scheme.ok);
        assert_eq!(with_scheme.url.as_deref(), Some("http://127.0.0.1:9090"));

        let https = parse_mihomo_api_impl("https://mihomo.lan");
        assert!(https.ok);
        assert_eq!(https.url.as_deref(), Some("https://mihomo.lan:9090"));

        let custom = parse_mihomo_api_impl("127.0.0.1:9091");
        assert!(custom.ok);
        assert_eq!(custom.url.as_deref(), Some("http://127.0.0.1:9091"));

        let v6 = parse_mihomo_api_impl("http://[::1]");
        assert!(v6.ok);
        assert_eq!(v6.url.as_deref(), Some("http://[::1]:9090"));
    }

    #[test]
    fn splits_secret_from_mihomo_api_url() {
        let pass_only = parse_mihomo_api_impl("http://:s3cr3t@127.0.0.1:9090");
        assert!(pass_only.ok);
        assert_eq!(pass_only.url.as_deref(), Some("http://127.0.0.1:9090"));
        assert_eq!(pass_only.secret.as_deref(), Some("s3cr3t"));

        let user_only = parse_mihomo_api_impl("http://s3cr3t@127.0.0.1");
        assert!(user_only.ok);
        assert_eq!(user_only.url.as_deref(), Some("http://127.0.0.1:9090"));
        assert_eq!(user_only.secret.as_deref(), Some("s3cr3t"));

        let plain = parse_mihomo_api_impl("http://127.0.0.1:9090");
        assert!(plain.ok);
        assert_eq!(plain.secret, None);
    }

    #[test]
    fn rejects_invalid_mihomo_api() {
        assert!(!parse_mihomo_api_impl("").ok);
        assert!(!parse_mihomo_api_impl("ftp://127.0.0.1:9090").ok);
        assert!(!parse_mihomo_api_impl("http://127.0.0.1:99999").ok);
        assert!(!parse_mihomo_api_impl("http://bad host:9090").ok);
    }

    fn pick(delays: &[(&str, serde_json::Value)], current: Option<&str>, ratio: Option<f64>) -> PickMihomoNodeOutput {
        let mut map = std::collections::BTreeMap::new();
        for (name, value) in delays {
            map.insert((*name).to_string(), value.clone());
        }
        pick_mihomo_node_impl(&PickMihomoNodeInput {
            delays: map,
            current: current.map(|s| s.to_string()),
            min_improve_ratio: ratio,
        })
    }

    #[test]
    fn picks_fastest_mihomo_node_and_ignores_builtin_nodes() {
        let out = pick(
            &[
                ("DIRECT", serde_json::json!(1)),
                ("REJECT", serde_json::json!(1)),
                ("slow", serde_json::json!(800)),
                ("fast", serde_json::json!(40)),
                ("dead", serde_json::json!(null)),
                ("zero", serde_json::json!(0)),
            ],
            Some("slow"),
            None,
        );
        assert!(out.ok);
        assert!(out.switch);
        assert_eq!(out.node.as_deref(), Some("fast"));
        assert_eq!(out.delay_ms, Some(40));
        assert_eq!(out.current_delay_ms, Some(800));

        let none = pick(
            &[
                ("DIRECT", serde_json::json!(1)),
                ("REJECT", serde_json::json!(2)),
                ("dead", serde_json::json!(null)),
            ],
            None,
            None,
        );
        assert!(!none.ok);
        assert!(!none.switch);
    }

    #[test]
    fn keeps_current_mihomo_node_without_clear_improvement() {
        let keep = pick(
            &[("a", serde_json::json!(110)), ("b", serde_json::json!(100))],
            Some("a"),
            None,
        );
        assert!(keep.ok);
        assert!(!keep.switch);
        assert_eq!(keep.node.as_deref(), Some("a"));

        let replace = pick(
            &[("a", serde_json::json!(500)), ("b", serde_json::json!(100))],
            Some("a"),
            Some(0.15),
        );
        assert!(replace.ok);
        assert!(replace.switch);
        assert_eq!(replace.node.as_deref(), Some("b"));

        let no_current = pick(
            &[("a", serde_json::json!(110)), ("b", serde_json::json!(100))],
            None,
            None,
        );
        assert!(no_current.ok);
        assert!(no_current.switch);
        assert_eq!(no_current.node.as_deref(), Some("b"));
    }

    fn mihomo_rules() -> Vec<MihomoRuleEntry> {
        serde_json::from_value(serde_json::json!([
            { "index": 0, "type": "DomainSuffix", "payload": "disabled.test", "proxy": "DIRECT",
              "extra": { "disabled": true } },
            { "index": 1, "type": "DomainSuffix", "payload": "ad.test", "proxy": "🛑 全球拦截" },
            { "index": 2, "type": "Domain", "payload": "exact.test", "proxy": "节点选择" },
            { "index": 3, "type": "DomainKeyword", "payload": "tracking", "proxy": "REJECT" },
            { "index": 4, "type": "DomainWildcard", "payload": "*.wild.test", "proxy": "DIRECT" },
            { "index": 5, "type": "IPCIDR", "payload": "10.0.0.0/8", "proxy": "DIRECT" },
            { "index": 6, "type": "ProcessName", "payload": "curl", "proxy": "DIRECT" },
            { "index": 7, "type": "Match", "payload": "", "proxy": "🐟 漏网之鱼" }
        ]))
        .unwrap()
    }

    fn match_host(host: &str) -> MatchMihomoRuleOutput {
        match_mihomo_rule_impl(&MatchMihomoRuleInput {
            url: String::new(),
            host: host.to_string(),
            rules: mihomo_rules(),
        })
    }

    #[test]
    fn matches_mihomo_domain_rules_in_order_and_skips_disabled() {
        let ad = match_host("api.ad.test");
        assert!(ad.ok);
        assert_eq!(ad.host, "api.ad.test");
        assert_eq!(ad.matched.as_ref().map(|m| m.index), Some(1));
        assert_eq!(ad.matched.as_ref().map(|m| m.target.as_str()), Some("🛑 全球拦截"));

        let disabled_skipped = match_host("disabled.test");
        assert_eq!(disabled_skipped.matched.as_ref().map(|m| m.index), Some(7));

        let exact = match_host("exact.test");
        assert_eq!(exact.matched.as_ref().map(|m| m.payload.as_str()), Some("exact.test"));
        let sub = match_host("sub.exact.test");
        assert_eq!(sub.matched.as_ref().map(|m| m.index), Some(7));

        let keyword = match_host("my-tracking-host.example");
        assert_eq!(keyword.matched.as_ref().map(|m| m.index), Some(3));

        let wildcard = match_host("a.wild.test");
        assert_eq!(wildcard.matched.as_ref().map(|m| m.index), Some(4));
    }

    #[test]
    fn matches_mihomo_ip_and_match_rules() {
        let ip = match_host("10.1.2.3");
        assert_eq!(ip.matched.as_ref().map(|m| m.index), Some(5));
        assert_eq!(ip.skipped, 0);

        let domain = match_host("unknown.example");
        assert_eq!(domain.matched.as_ref().map(|m| m.index), Some(7));
        // IPCIDR is skipped for a domain host, ProcessName is unsupported.
        assert_eq!(domain.skipped, 2);
    }

    #[test]
    fn extracts_host_from_mihomo_rule_test_url() {
        assert_eq!(host_from_url("https://user@example.com:8443/a?b=1"), "example.com");
        assert_eq!(host_from_url("example.com/path"), "example.com");
        assert_eq!(host_from_url("http://[::1]:8080/"), "::1");
        let no_match = match_mihomo_rule_impl(&MatchMihomoRuleInput {
            url: "https://www.example.com/x".into(),
            host: String::new(),
            rules: vec![],
        });
        assert!(no_match.ok);
        assert_eq!(no_match.host, "www.example.com");
        assert!(no_match.matched.is_none());
        let invalid = match_mihomo_rule_impl(&MatchMihomoRuleInput {
            url: String::new(),
            host: String::new(),
            rules: vec![],
        });
        assert!(!invalid.ok);
    }
}
