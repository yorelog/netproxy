use super::*;

// Probe classification
// ---------------------------------------------------------------------------

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ProbeOutcome {
    pub ok: bool,
    #[serde(default)]
    pub rtt_ms: Option<u64>,
    #[allow(dead_code)]
    #[serde(default)]
    pub status: Option<u16>,
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClassifyInput {
    #[serde(default)]
    #[allow(dead_code)]
    pub(crate) host: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub(crate) url: String,
    pub(crate) direct: ProbeOutcome,
    #[serde(default)]
    pub(crate) proxy: Option<ProbeOutcome>,
    pub(crate) threshold_ms: u64,
    #[serde(default)]
    pub(crate) upstream_configured: bool,
}

#[derive(Serialize)]
pub(crate) struct Classification {
    pub(crate) poor: bool,
    pub(crate) recommended: String,
    pub(crate) reason: String,
}

pub(crate) fn classify_impl(input: &ClassifyInput) -> Classification {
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
