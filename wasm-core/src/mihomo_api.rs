use super::*;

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

pub(crate) fn mihomo_api_err(message: impl Into<String>) -> MihomoApiInfo {
    MihomoApiInfo {
        ok: false,
        error: Some(message.into()),
        url: None,
        host: None,
        port: None,
        secret: None,
    }
}

pub(crate) fn parse_port_strict(raw: &str) -> Result<u16, String> {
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
        url: Some(format!("{scheme}://{}:{port}", format_host_for_url(&host))),
        host: Some(host),
        port: Some(port),
        secret,
    }
}

#[derive(Deserialize)]
pub(crate) struct ParseMihomoApiInput {
    pub(crate) input: String,
}

#[no_mangle]
pub extern "C" fn parse_mihomo_api(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: ParseMihomoApiInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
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
