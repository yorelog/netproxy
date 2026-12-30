use super::*;

// mihomo rule-set testing (/rules API)
// ---------------------------------------------------------------------------

#[derive(Deserialize, Default)]
pub(crate) struct MihomoRuleExtra {
    #[serde(default)]
    pub(crate) disabled: bool,
}

#[derive(Deserialize)]
pub(crate) struct MihomoRuleEntry {
    #[serde(default)]
    pub(crate) index: Option<u64>,
    #[serde(rename = "type")]
    pub(crate) rule_type: String,
    #[serde(default)]
    pub(crate) payload: String,
    #[serde(default)]
    pub(crate) proxy: String,
    #[serde(default)]
    pub(crate) extra: Option<MihomoRuleExtra>,
}

#[derive(Deserialize)]
pub(crate) struct MatchMihomoRuleInput {
    #[serde(default)]
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) host: String,
    #[serde(default)]
    pub(crate) rules: Vec<MihomoRuleEntry>,
}

#[derive(Serialize)]
pub(crate) struct MihomoRuleMatch {
    pub(crate) index: u64,
    #[serde(rename = "type")]
    pub(crate) rule_type: String,
    pub(crate) payload: String,
    pub(crate) target: String,
}

#[derive(Serialize)]
pub(crate) struct MatchMihomoRuleOutput {
    pub(crate) ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
    pub(crate) host: String,
    pub(crate) matched: Option<MihomoRuleMatch>,
    pub(crate) rules_count: usize,
    pub(crate) skipped: usize,
}

pub(crate) fn host_from_url(url: &str) -> String {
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
    let authority = authority
        .rsplit_once('@')
        .map(|(_, h)| h)
        .unwrap_or(authority);
    let host = if let Some(inner) = authority.strip_prefix('[') {
        inner.split_once(']').map(|(h, _)| h).unwrap_or(inner)
    } else if authority.matches(':').count() == 1 {
        authority
            .split_once(':')
            .map(|(h, _)| h)
            .unwrap_or(authority)
    } else {
        authority
    };
    normalize_host(host)
}

pub(crate) fn ipv4_to_u32(s: &str) -> Option<u32> {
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

pub(crate) fn cidr_match(host: &str, payload: &str) -> Option<bool> {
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

pub(crate) fn match_mihomo_rule_impl(input: &MatchMihomoRuleInput) -> MatchMihomoRuleOutput {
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
        let input: MatchMihomoRuleInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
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
