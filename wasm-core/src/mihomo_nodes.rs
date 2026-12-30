use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PickMihomoNodeInput {
    #[serde(default)]
    pub(crate) delays: std::collections::BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub(crate) current: Option<String>,
    #[serde(default)]
    pub(crate) min_improve_ratio: Option<f64>,
}

#[derive(Serialize)]
pub(crate) struct PickMihomoNodeOutput {
    pub(crate) ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) node: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) delay_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) current_delay_ms: Option<u64>,
    pub(crate) switch: bool,
}

pub(crate) fn is_special_mihomo_node(name: &str) -> bool {
    matches!(
        name.trim().to_ascii_uppercase().as_str(),
        "DIRECT" | "REJECT" | "REJECT-DROP" | "PASS" | "COMPATIBLE"
    )
}

pub(crate) fn delay_value_to_ms(value: &serde_json::Value) -> Option<u64> {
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

pub(crate) fn pick_mihomo_node_impl(input: &PickMihomoNodeInput) -> PickMihomoNodeOutput {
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
        let input: PickMihomoNodeInput = serde_json::from_str(&s).map_err(|e| e.to_string())?;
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
