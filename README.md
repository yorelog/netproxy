<div align="center">
  <img src="extension/icon.svg" width="88" alt="netproxy logo">

  # netproxy

  **检测访问缓慢的 URL，并自动路由到更快的上游代理。**

  [![Chrome](https://img.shields.io/badge/Chrome-Manifest%20V3-4285F4?logo=googlechrome&logoColor=white)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
  [![Rust](https://img.shields.io/badge/Core-Rust%20%E2%86%92%20WebAssembly-B7410E?logo=rust&logoColor=white)](wasm-core/src/lib.rs)
  [![mihomo](https://img.shields.io/badge/mihomo-API%209090-6366F1)](https://github.com/MetaCubeX/mihomo)
  ![Version](https://img.shields.io/badge/version-0.4.0-0EA5E9)

  [特性](#-特性) · [工作原理](#-工作原理) · [快速开始](#-快速开始) · [使用指南](#-使用指南) · [配置参考](#️-配置参考) · [测试](#-测试) · [说明与限制](#-说明与限制)
</div>

---

**netproxy** 是一个无守护进程的 Chrome 扩展：它持续检测你访问的页面及其子资源，找出直连失败或延迟过高的 URL，并把它们精准路由到本机代理。核心逻辑由 **Rust** 编写并编译为 **WebAssembly**，全部运行在扩展内部，无需额外程序，也不会监听任何本地端口。

## ✨ 特性

- **慢速 URL 自动识别** — 直连失败或延迟超过阈值（默认 `1200ms`）即视为网络不佳，仅对受影响的域名走代理。
- **真正覆盖页面子资源** — 通过 `chrome.webRequest` 观察页面加载的脚本、样式、图片、字体、XHR/fetch、iframe 等 URL，坏的不只是主域名。
- **Rust / WASM 核心** — 上游解析、探测判定、规则匹配、PAC 生成全部由 `wasm-core` 完成，扩展只负责调用浏览器 API。
- **灵活的路由规则** — 支持自动、手动直连、手动走代理；手动规则优先于自动判定。
- **HTTP 与 SOCKS5 上游** — 默认端口分别为 `7891` / `7892`，省略端口自动补齐，支持 URL 内置认证。
- **mihomo 模式** — 通过 mihomo（Clash Meta）API 自动测速并切换最快节点；提升不足 15% 时不切换，避免抖动。
- **mihomo 规则测试** — 输入任意 URL，即时查看它命中了 mihomo 配置中的哪条规则、最终解析到哪个动作，以及是否被广告规则拦截。
- **清爽的中文弹窗** — 深色 / 浅色自适应，卡片可折叠并持久化折叠状态，当前页面默认展开。

## 🧭 工作原理

```text
访问网页
   │
   ├─ 记录主页面 + 页面子资源 URL
   │
   ▼
直连探测 (HEAD)
   │
   ├─ 良好 (RTT < bad_rtt_ms) ──► 直连
   │
   └─ 失败或过慢
        │
        ├─ [mihomo 模式] 经 API 测速并切换到最快节点
        ├─ [mihomo 模式] 匹配 /rules，记录命中的规则 / 广告规则
        │
        ▼
   经上游代理探测 (HTTP / SOCKS5)
        │
        ▼
   Rust/WASM classify_probe 判定 poor / recommended
        │
        ▼
   Rust/WASM build_pac 生成 PAC ──► chrome.proxy 应用路由
```

1. **直连探测**：后台临时将 `chrome.proxy` 设为 `DIRECT`（停用扩展时不会改动代理设置），用 `fetch(HEAD)` 测量直连耗时。
2. **mihomo 优化与规则匹配**：开启 mihomo 模式时，每次探测都会顺带评估该 URL 在 mihomo `/rules` 中的命中结果；仅当直连不佳时，才会触发 mihomo 节点测速与切换。
3. **上游探测**：仅在直连不佳且配置了上游代理时，临时将浏览器代理设为该上游，再次测量延迟；测完立即恢复 PAC。
4. **路由**：手动规则优先级最高；自动模式下，判定为不佳且上游可用的域名走上游代理（`PROXY host:port; DIRECT` 或 `SOCKS5 host:port; DIRECT`），其余域名及 `localhost` / `.local` 直连。
5. **持久化**：配置、规则和最近探测结果保存在 `chrome.storage.local`（键 `netproxy_state`），后台按 `probe_interval_secs`（默认 `45s`）重新探测近期域名。

> 因为 `chrome.proxy` 是全局设置，所有探测会串行执行，并在探测期间短暂切换浏览器代理模式。HTTPS 按 PAC 域名路由，不做中间人解密。

## 🚀 快速开始

### 1. 构建 WASM

需要 Rust 工具链以及 `wasm32-unknown-unknown` 目标：

```bash
rustup target add wasm32-unknown-unknown
./scripts/build-wasm.sh
```

脚本会生成并复制 `extension/wasm/netproxy.wasm`。仓库已包含一份可直接使用的构建产物；修改 `wasm-core/src/lib.rs` 后重新运行即可。

### 2. 加载扩展

1. 打开 `chrome://extensions`（Chrome / Chromium / Brave 均可）。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择本项目的 `extension/` 目录。
4. 点击工具栏的 netproxy 图标开始使用。

> 扩展本身无法充当系统代理，因此需要你本机已有可用的上游代理（如 mihomo / Clash），默认监听 HTTP `127.0.0.1:7891` 与 SOCKS5 `127.0.0.1:7892`。

## 📖 使用指南

### 弹窗界面

弹窗默认只展开 **当前页面** 卡片，其余卡片折叠状态会被记住：

| 卡片 | 说明 |
|---|---|
| **当前页面** | 查看当前页面的直连 / 上游延迟与结论，点击“检测当前页面”，或为该域名设置 **自动 / 走代理 / 直连** 手动规则 |
| **上游代理与检测** | 配置上游代理、mihomo 模式、慢速阈值与自动路由开关 |
| **检测到的 URL** | 展示主页面及子资源的探测结果，可一键将其设为走代理或直连 |
| **手动规则** | 查看并删除已固定的路由规则 |

顶部开关可一键停用代理（清除扩展的代理设置，恢复浏览器原设置）；图标徽标显示判定为“网络不佳”的域名数量，异常时显示 `!`。

### 上游代理

| 协议 | 默认地址 | 说明 |
|---|---|---|
| HTTP | `http://127.0.0.1:7891` | 省略端口时自动补 `7891` |
| SOCKS5 | `socks5://127.0.0.1:7892` | 支持 `socks5://` / `socks5h://`，省略端口时自动补 `7892` |

在弹窗中点击 `HTTP · 127.0.0.1:7891` 或 `SOCKS5 · 127.0.0.1:7892` 预设即可快速切换；留空表示不使用上游代理。认证信息可直接写在 URL 中：`http://user:pass@127.0.0.1:7891`。

### mihomo 模式

若上游是本机运行的 [mihomo](https://github.com/MetaCubeX/mihomo)（Clash Meta），点击 `mihomo · API 9090` 预设或手动开启 **mihomo 模式**：

| 项目 | 默认值 | 说明 |
|---|---|---|
| mihomo API 地址 | `http://127.0.0.1:9090` | `external-controller` 地址；省略协议 / 端口时自动补齐 |
| API Secret | 空 | 对应 mihomo 配置中的 `secret`，以 `Authorization: Bearer <secret>` 发送；也可写成 `http://:secret@127.0.0.1:9090` |
| 切换分组 | 自动选择 | `global` 模式优先 `GLOBAL`；`rule` 模式优先主选择分组（如 `🔰 节点选择`）；也可手动指定 |

开启后，当某个 URL 直连不佳时：

1. 调用 `GET /group/{group}/delay?url=<目标URL>&timeout=<探测超时>`，让 mihomo 对分组内所有节点测速（旧版缺少该接口时退回逐节点 `GET /proxies/{name}/delay`）。
2. Rust/WASM 的 `pick_mihomo_node` 排除 `DIRECT` / `REJECT` 等内置项并选出最快节点；只有比当前节点快至少 15% 才切换。
3. 需要切换时调用 `PUT /proxies/{group}`（`{"name": "<最快节点>"}`）。
4. 随后继续通过上方的上游代理探测并路由该 URL。

> 注意：切换 mihomo 分组节点是 mihomo 的全局操作，会影响该分组承载的所有流量，不只是当前浏览器。直连良好的 URL 不会触发测速或节点切换。

### 测试规则与广告规则

在 **上游代理与检测 → mihomo 模式** 中输入 URL 并点击 **测试规则**（或按回车），netproxy 会通过 mihomo API 读取当前规则配置并给出结果：

- 调用 `GET /rules` 获取完整规则列表（自动跳过已禁用规则，并做 60 秒缓存），同时调用 `GET /proxies` 解析分组当前选择。
- Rust/WASM 的 `match_mihomo_rule` 按 mihomo 规则顺序匹配，支持 `Domain`、`DomainSuffix`、`DomainKeyword`、`DomainWildcard`、`IPCIDR` / `IPCIDR6` 与 `Match`；无法基于 URL 判定的规则（如 `ProcessName`、`GeoIP`）会被跳过并计数。
- 命中后沿选择器分组的 `now` 链一直解析到最终动作，例如：`⛔️ 广告拦截 → 🛑 全球拦截 → REJECT`。
- 最终动作为 `REJECT` / `REJECT-DROP` 时标记为 **广告规则 · 已拦截**，结果区域以醒目样式展示。

检测到的 URL 列表也会在开启 mihomo 模式时显示每条探测命中的规则，例如：

```text
广告规则: #1 DomainSuffix ad.test → 🛑 全球拦截 → REJECT
mihomo 规则: #115 DomainSuffix api.example.com → 🔰 节点选择 → fast-node
```

## ⚙️ 配置参考

配置保存在 `chrome.storage.local` 的 `netproxy_state` 中：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `upstream` | `http://127.0.0.1:7891` | 上游代理地址，支持 HTTP / SOCKS5 |
| `auto_route` | `true` | 是否自动把慢速 URL 切到代理 |
| `bad_rtt_ms` | `1200` | 直连慢速阈值（毫秒） |
| `probe_timeout_ms` | `5000` | 单次探测超时（毫秒） |
| `probe_interval_secs` | `45` | 后台重新探测间隔（秒） |
| `probe_recent_secs` | `600` | 近期访问域名的探测时间窗口（秒） |
| `max_probe_hosts` | `40` | 最多跟踪的探测主机数 |
| `mihomo_enabled` | `false` | 是否启用 mihomo 模式 |
| `mihomo_api` | `http://127.0.0.1:9090` | mihomo API 地址 |
| `mihomo_secret` | `""` | mihomo API Secret |
| `mihomo_group` | `""`（自动） | 指定要测速 / 切换的分组 |

## 🗂 项目结构

```text
netproxy/
├── wasm-core/                  Rust 核心
│   ├── Cargo.toml
│   └── src/lib.rs              规则、探测判定、mihomo API 解析与节点选择、规则匹配、PAC 生成
├── extension/                  Chrome Manifest V3 扩展
│   ├── manifest.json
│   ├── background.js           Service Worker：探测、chrome.proxy、标签页与子资源监听
│   ├── wasm-bridge.js          加载 WASM 并通过 JSON 调用 Rust 导出函数
│   ├── wasm/netproxy.wasm      构建产物（wasm32-unknown-unknown）
│   ├── popup.html / popup.js / popup.css
│   └── icons/
├── scripts/build-wasm.sh       构建 WASM 并复制到 extension/wasm/
└── tests/
    ├── wasm_core_test.mjs      WASM 桥接、规则匹配与 PAC 执行测试
    └── extension_e2e_test.mjs  Chromium 端到端测试（含模拟 HTTP/SOCKS5 上游与 mihomo API）
```

Rust 导出函数（通过 JSON 字符串通信）：

`parse_upstream` · `parse_mihomo_api` · `pick_mihomo_node` · `match_mihomo_rule` · `update_rule` · `remove_rule` · `find_rule` · `classify_probe` · `build_pac`

## 🧪 测试

```bash
# Rust 单元测试（宿主目标，18 个用例）
cargo test --manifest-path wasm-core/Cargo.toml

# 通过扩展同款 JS 桥接加载真实 WASM，测试导出函数、规则匹配与生成的 PAC
node tests/wasm_core_test.mjs

# Chromium 端到端测试：加载扩展，使用本地模拟的慢速站点、HTTP 代理、SOCKS5 代理与 mihomo API
# 覆盖默认端口规范化、规则 / 广告规则测试、mihomo 鉴权、测速与节点切换、探测分类、PAC 路由、手动规则、开关与徽标
node tests/extension_e2e_test.mjs
```

端到端测试依赖本机 Chromium 与 Playwright（脚本中使用 `/usr/bin/chromium` 和 `@playwright/cli` 自带的 `playwright` 模块，其他环境可按实际路径调整 `tests/extension_e2e_test.mjs` 顶部）。

## 📌 说明与限制

- **权限说明**：扩展声明了 `<all_urls>` 主机权限以及 `webRequest` / `webRequestAuthProvider`，用于观察子资源 URL、探测任意目标延迟和响应代理认证。所有核心逻辑均在本地 WASM 中运行，不会向外部服务上传数据。
- **首次访问**：首次访问某个慢站点时若尚无探测结果，本次导航会按 PAC 直连；探测完成后后续请求才会切到上游代理。也可在弹窗中手动点击“检测当前页面”。
- **探测方式**：使用 HTTP `HEAD`；部分站点对 `HEAD` 返回 405 / 403 仍视为可达，仅用于衡量延迟和连通性。
- **回退行为**：上游代理不可用时，自动模式回退直连；手动“走代理”规则在上游失败时由 Chrome 回退直连（PAC 为 `PROXY ...; DIRECT`）。
- **规则匹配范围**：mihomo 规则测试基于 URL 的主机名与 IP，无法判断进程名等上下文，`ProcessName`、`GeoIP` 等规则会被跳过并在结果中计数；仅支持 `http` / `https` 链接。
- **并发与频率**：自动发现子资源主机的探测有频率限制和并发队列上限（最多 24 个待处理），避免页面资源过多时阻塞。
- **本地存储与安全**：带认证信息的代理 URL 与 mihomo API Secret 会以明文保存在本机 Chrome 扩展存储中，请仅在个人设备使用。若把 mihomo API 暴露在局域网地址并设置了 `secret`，请确保只信任本机 / 局域网环境。
