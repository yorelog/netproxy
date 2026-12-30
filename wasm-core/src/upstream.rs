use super::*;

// Upstream URL parsing
// ---------------------------------------------------------------------------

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

pub(crate) fn upstream_err(message: impl Into<String>) -> UpstreamInfo {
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

pub(crate) fn percent_decode(input: &str) -> String {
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

pub(crate) fn format_host_for_url(host: &str) -> String {
    if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

/// Parse and normalize an upstream proxy URL.
///
/// Supported schemes: `http://`, `socks5://` and `socks5h://` (normalized to
/// `socks5`). An explicit port is required. Credentials are split out from
/// the URL for `chrome.webRequest` proxy authentication.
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
        let Some(p) = after.strip_prefix(':') else {
            return upstream_err("上游代理地址必须包含端口");
        };
        let port = match p.parse::<u16>() {
            Ok(0) | Err(_) => return upstream_err("端口无效，应为 1~65535"),
            Ok(p) => p,
        };
        (host, port)
    } else {
        let colon_count = hostport.matches(':').count();
        let (host, port) = if colon_count == 0 {
            return upstream_err("上游代理地址必须包含端口");
        } else if colon_count == 1 {
            let (h, p) = hostport.split_once(':').unwrap();
            let port = match p.parse::<u16>() {
                Ok(0) | Err(_) => return upstream_err("端口无效，应为 1~65535"),
                Ok(p) => p,
            };
            (h, port)
        } else {
            return upstream_err("IPv6 地址必须使用方括号并指定端口");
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
pub(crate) struct ParseUpstreamInput {
    pub(crate) input: String,
}

#[no_mangle]
pub extern "C" fn parse_upstream(ptr: *const u8, len: usize) -> *mut c_char {
    let out = (|| {
        let s = unsafe { read_input(ptr, len) }?;
        let input: ParseUpstreamInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
        serde_json::to_string(&parse_upstream_impl(&input.input)).map_err(|e| e.to_string())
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
