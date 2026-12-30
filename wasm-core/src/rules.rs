use super::*;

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
    s = s
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_string();
    s
}

/// Simple glob where `*` matches any sequence (same semantics as the PAC script).
pub(crate) fn glob_match(pattern: &str, text: &str) -> bool {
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

pub(crate) fn rule_specificity(pattern: &str) -> usize {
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

pub(crate) fn valid_action(action: &str) -> bool {
    action == "proxy" || action == "direct"
}

#[derive(Deserialize)]
pub(crate) struct UpdateRuleInput {
    #[serde(default)]
    pub(crate) rules: Vec<Rule>,
    pub(crate) pattern: String,
    pub(crate) action: String,
}

#[derive(Serialize)]
pub(crate) struct UpdateRuleOutput {
    pub(crate) ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
    pub(crate) rules: Vec<Rule>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) removed: Option<u64>,
}

pub(crate) fn update_rule_impl(input: UpdateRuleInput) -> UpdateRuleOutput {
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
        rules.push(Rule {
            id,
            pattern,
            action,
        });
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
        Err(e) => {
            to_c_string(serde_json::json!({ "ok": false, "error": e, "rules": [] }).to_string())
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct RemoveRuleInput {
    #[serde(default)]
    pub(crate) rules: Vec<Rule>,
    pub(crate) id: u64,
}

#[derive(Serialize)]
pub(crate) struct RemoveRuleOutput {
    pub(crate) ok: bool,
    pub(crate) rules: Vec<Rule>,
    pub(crate) removed: bool,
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
        Err(e) => {
            to_c_string(serde_json::json!({ "ok": false, "error": e, "rules": [] }).to_string())
        }
    }
}

#[derive(Deserialize)]
pub(crate) struct FindRuleInput {
    #[serde(default)]
    pub(crate) rules: Vec<Rule>,
    pub(crate) host: String,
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
