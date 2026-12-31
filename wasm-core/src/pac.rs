use super::*;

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
    pub forced_hosts: Vec<String>,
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
    /// Per-session token embedded in the PAC so probe requests can pick
    /// DIRECT or PROXY_ONLY via their query string without changing the
    /// browser-wide proxy setting.
    #[serde(default)]
    pub probe_token: String,
}

pub(crate) fn sanitize_pac_host(input: &str) -> String {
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

pub(crate) fn format_host_port(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

pub(crate) fn js_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

pub fn build_pac_impl(input: &PacInput) -> String {
    let proxy_configured = input.proxy_port > 0;
    let proxy = if proxy_configured {
        let host = sanitize_pac_host(&input.proxy_host);
        let is_socks5 = input.proxy_type.eq_ignore_ascii_case("socks5");
        let proxy_type = if is_socks5 { "SOCKS5" } else { "PROXY" };
        format!("{proxy_type} {}", format_host_port(&host, input.proxy_port))
    } else {
        "DIRECT".to_string()
    };
    let proxy_only = js_string(&proxy);
    let proxy_fallback = js_string(&if proxy_configured {
        format!("{proxy}; DIRECT")
    } else {
        proxy
    });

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
        poor.iter()
            .map(|h| js_string(h))
            .collect::<Vec<_>>()
            .join(", ")
    );
    let mut forced: Vec<String> = input
        .forced_hosts
        .iter()
        .map(|h| normalize_host(h))
        .filter(|h| !h.is_empty())
        .collect();
    forced.sort();
    forced.dedup();
    let forced_js = format!(
        "[{}]",
        forced
            .iter()
            .map(|h| js_string(h))
            .collect::<Vec<_>>()
            .join(", ")
    );

    let override_js = match &input.r#override {
        Some(ov) => {
            let h = normalize_host(&ov.host);
            if h.is_empty() {
                String::new()
            } else if ov.action == "proxy" {
                format!("      if (h == {}) return {};\n", js_string(&h), proxy_only)
            } else {
                format!("      if (h == {}) return \"DIRECT\";\n", js_string(&h))
            }
        }
        None => String::new(),
    };

    let probe_token: String = input
        .probe_token
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    let probe_js = if probe_token.is_empty() {
        String::new()
    } else {
        format!(
            "  var PROBE_TOKEN = {};\n  if (url) {{\n    var PROBE_MARK = \"__netproxy_probe=\" + PROBE_TOKEN;\n    if (url.indexOf(PROBE_MARK + \"d\") >= 0) return \"DIRECT\";\n    if (url.indexOf(PROBE_MARK + \"p\") >= 0) return PROXY_ONLY;\n  }}\n",
            js_string(&probe_token)
        )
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
{probe_js}  var RULES = {rules_js};
  var POOR = {poor_js};
  var FORCED = {forced_js};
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
  for (var k = 0; k < FORCED.length; k++) {{
    if (FORCED[k] == h) return PROXY_ONLY;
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
        Err(_) => {
            to_c_string("function FindProxyForURL(url, host) { return \"DIRECT\"; }\n".into())
        }
    }
}

// ---------------------------------------------------------------------------
