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
fn pac_contains_rules_and_proxy() {
    let input = PacInput {
        rules: vec![
            rule(1, "slow.test", "proxy"),
            rule(2, "fast.test", "direct"),
        ],
        poor_hosts: vec!["bad.test".into()],
        forced_hosts: vec!["cdn.test".into()],
        auto_route: true,
        proxy_type: "socks5".into(),
        proxy_host: "127.0.0.1".into(),
        proxy_port: 24002,
        r#override: Some(PacOverride {
            host: "bad.test".into(),
            action: "proxy".into(),
        }),
        probe_token: "tok123".into(),
    };
    let pac = build_pac_impl(&input);
    assert!(pac.contains("SOCKS5 127.0.0.1:24002"));
    assert!(pac.contains("[\"slow.test\", \"proxy\"]"));
    assert!(pac.contains("[\"bad.test\"]"));
    assert!(pac.contains("[\"cdn.test\"]"));
    assert!(pac.contains("if (h == \"bad.test\") return \"SOCKS5 127.0.0.1:24002\";"));
}

#[test]
fn pac_uses_direct_without_configured_upstream() {
    let input = PacInput {
        rules: vec![],
        poor_hosts: vec!["slow.test".into()],
        forced_hosts: vec!["slow.test".into()],
        auto_route: true,
        proxy_type: String::new(),
        proxy_host: String::new(),
        proxy_port: 0,
        r#override: None,
        probe_token: String::new(),
    };
    let pac = build_pac_impl(&input);
    assert!(pac.contains("var PROXY_FALLBACK = \"DIRECT\";"));
    assert!(pac.contains("var POOR = [\"slow.test\"];"));
}

#[test]
fn parses_upstream_requires_explicit_port() {
    let http = parse_upstream_impl("http://127.0.0.1:24001");
    assert!(http.ok);
    assert_eq!(http.scheme.as_deref(), Some("http"));
    assert_eq!(http.port, Some(24001));
    assert_eq!(http.url.as_deref(), Some("http://127.0.0.1:24001"));

    let missing_port = parse_upstream_impl("127.0.0.1");
    assert!(!missing_port.ok);

    let socks = parse_upstream_impl("socks5://127.0.0.1:24002");
    assert!(socks.ok);
    assert_eq!(socks.scheme.as_deref(), Some("socks5"));
    assert_eq!(socks.port, Some(24002));
    assert_eq!(socks.url.as_deref(), Some("socks5://127.0.0.1:24002"));

    let socksh = parse_upstream_impl("socks5h://127.0.0.1:1080");
    assert!(socksh.ok);
    assert_eq!(socksh.scheme.as_deref(), Some("socks5"));
    assert_eq!(socksh.port, Some(1080));
}

#[test]
fn parses_upstream_credentials_and_ipv6() {
    let auth = parse_upstream_impl("http://user:pass@127.0.0.1:24001/ignored");
    assert!(auth.ok);
    assert_eq!(auth.username.as_deref(), Some("user"));
    assert_eq!(auth.password.as_deref(), Some("pass"));
    assert_eq!(auth.host.as_deref(), Some("127.0.0.1"));
    assert_eq!(
        auth.url.as_deref(),
        Some("http://user:pass@127.0.0.1:24001")
    );

    let v6 = parse_upstream_impl("socks5://[::1]:24002");
    assert!(v6.ok);
    assert_eq!(v6.host.as_deref(), Some("::1"));
    assert_eq!(v6.port, Some(24002));
    assert_eq!(v6.url.as_deref(), Some("socks5://[::1]:24002"));
}

#[test]
fn rejects_invalid_upstreams() {
    assert!(!parse_upstream_impl("").ok);
    assert!(!parse_upstream_impl("ftp://127.0.0.1:21").ok);
    assert!(!parse_upstream_impl("http://127.0.0.1:99999").ok);
    assert!(!parse_upstream_impl("http://bad host:24001").ok);
    assert!(!parse_upstream_impl("http://127.0.0.1").ok);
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

fn pick(
    delays: &[(&str, serde_json::Value)],
    current: Option<&str>,
    ratio: Option<f64>,
) -> PickMihomoNodeOutput {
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
    assert_eq!(
        ad.matched.as_ref().map(|m| m.target.as_str()),
        Some("🛑 全球拦截")
    );

    let disabled_skipped = match_host("disabled.test");
    assert_eq!(disabled_skipped.matched.as_ref().map(|m| m.index), Some(7));

    let exact = match_host("exact.test");
    assert_eq!(
        exact.matched.as_ref().map(|m| m.payload.as_str()),
        Some("exact.test")
    );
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
    assert_eq!(
        host_from_url("https://user@example.com:8443/a?b=1"),
        "example.com"
    );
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
