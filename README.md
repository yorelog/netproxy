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

**netproxy** 是一个无守护进程的 Chrome 扩展：它检测当前页面，并观察该页实际请求的 host，将已发现的 host 路由到本机代理。核心逻辑由 **Rust** 编写并编译为 **WebAssembly**，全部运行在扩展内部，无需额外程序，也不会监听任何本地端口。

## ✨ 特性

- **慢速 URL 自动识别** — 直连失败或延迟超过阈值（默认 `1200ms`）即视为网络不佳，仅对受影响的域名走代理。
- **当前页面 Host 路由** — 仅收集活动页面发起请求的 host，并为已发现 host 强制使用上游代理；其他页面的 host 不加入当前路由集。
- **Rust / WASM 核心** — 上游解析、探测判定、PAC 生成全部由 `wasm-core` 完成，扩展只负责调用浏览器 API。
- **灵活的路由规则** — 支持自动、手动直连、手动走代理；手动规则优先于自动判定。
- **HTTP 与 SOCKS5 上游** — 端口从 mihomo API 配置中读取，或手动填写完整地址；支持 URL 内置认证。
- **mihomo 模式** — 通过 mihomo（Clash Meta）API 自动测速并切换最快节点；提升不足 15% 时不切换，避免抖动。
- **清爽的中文弹窗** — 深色 / 浅色自适应，卡片可折叠并持久化折叠状态，当前页面默认展开。

## 🧭 工作原理

```text
访问网页
   │
   ├─ 获取当前页面 URL，并观察该页发出的请求 host
   │
   ▼
直连探测 (HEAD)
   │
   ├─ 良好 (RTT < bad_rtt_ms) ──► 直连
   │
   └─ 失败或过慢
        │
        ├─ [mihomo 模式] 经 API 测速并切换到最快节点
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

1. **直连探测**：探测请求携带会话令牌，PAC 仅将该探测请求路由为 `DIRECT`，不修改浏览器全局代理设置，其他页面和标签继续按正常路由工作；用 `fetch(HEAD)` 测量直连耗时。
2. **mihomo 节点优化**：开启 mihomo 模式且直连不佳时，经 mihomo API 测速并切换到最快节点。
3. **上游探测**：仅在直连不佳且配置了上游代理时，通过同一令牌让 PAC 仅将该探测请求路由到上游，再次测量延迟；全程无需切换 `chrome.proxy`。
4. **路由**：手动规则优先级最高；当前页面已发现的 host 使用代理优先且不回退直连，慢速探测结果使用带 `DIRECT` 回退的代理规则；`localhost` / `.local` 始终直连。
5. **导航恢复**：新 host 的首次主文档请求可能先按 `DIRECT` 失败或卡住；当主文档直连报错，或探测判定应走代理且页面仍在加载时，扩展会在该 host 已写入 PAC 后自动重新发起一次导航（同一标签页 + host 60 秒内最多一次）。
6. **持久化**：配置、规则、当前页面 host 集和探测结果保存在 `chrome.storage.local`（键 `netproxy_state`），后台按 `probe_interval_secs`（默认 `45s`）重新检测当前页面。

> `chrome.proxy` 的 PAC 是浏览器全局设置：发现的 host 在其他标签页也会走代理。新 host 是在请求发生时才发现，因此它的首次请求可能先直连；扩展会在 PAC 更新后自动重试失败或仍在加载的导航。页面切换前已经加载完、且此前未被扩展观察到的 host 也不会自动补入。

## 🚀 快速开始

### 1. 构建 WASM

需要 Rust 工具链以及 `wasm32-unknown-unknown` 目标：

```bash
rustup target add wasm32-unknown-unknown
./scripts/build-wasm.sh
```

脚本会生成并复制 `extension/wasm/netproxy.wasm`（构建产物不纳入 Git）。修改 `wasm-core/src/` 中的 Rust 代码后重新运行即可。

### 2. 加载扩展

1. 打开 `chrome://extensions`（Chrome / Chromium / Brave 均可）。
2. 开启右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择本项目的 `extension/` 目录。
4. 点击工具栏的 netproxy 图标开始使用。

> 扩展本身无法充当系统代理，因此需要你本机已有可用的上游代理（如 mihomo / Clash）。上游地址需要包含实际监听端口。

## 📖 使用指南

### 弹窗界面

弹窗默认只展开 **当前页面** 卡片，其余卡片折叠状态会被记住：

| 卡片 | 说明 |
|---|---|
| **当前页面** | 查看当前页面的直连 / 上游延迟与结论，点击“检测当前页面”，或为该域名设置 **自动 / 走代理 / 直连** 手动规则 |
| **上游代理与检测** | 配置上游代理、mihomo 模式、慢速阈值与自动路由开关 |
| **当前页面 Host 与检测** | 展示当前页面已观察的 host，可固定为 Netproxy 手动规则或复制 Mihomo `DOMAIN` 规则片段 |
| **手动规则** | 查看并删除已固定的路由规则 |

顶部开关可一键停用代理（清除扩展的代理设置，恢复浏览器原设置）；图标徽标显示判定为“网络不佳”的域名数量，异常时显示 `!`。

### 上游代理

| 协议 | 默认地址 | 说明 |
|---|---|---|
| HTTP | `http://127.0.0.1:<端口>` | 必须填写实际监听端口 |
| SOCKS5 | `socks5://127.0.0.1:<端口>` | 支持 `socks5://` / `socks5h://`，必须填写实际监听端口 |

启用 mihomo 模式并成功检测连接后，弹窗会从 `/configs` 获取实际 HTTP / SOCKS5 监听端口，点击对应按钮即可填入上游地址；留空表示不使用上游代理。认证信息可直接写在 URL 中：`http://user:pass@127.0.0.1:<端口>`。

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

## ⚙️ 配置参考

配置保存在 `chrome.storage.local` 的 `netproxy_state` 中：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `upstream` | `""` | 上游代理地址，支持 HTTP / SOCKS5，必须包含端口 |
| `auto_route` | `true` | 是否自动把慢速 URL 切到代理 |
| `bad_rtt_ms` | `1200` | 直连慢速阈值（毫秒） |
| `probe_timeout_ms` | `5000` | 单次探测超时（毫秒） |
| `probe_interval_secs` | `45` | 后台重新探测间隔（秒） |
| `mihomo_enabled` | `false` | 是否启用 mihomo 模式 |
| `mihomo_api` | `http://127.0.0.1:9090` | mihomo API 地址 |
| `mihomo_secret` | `""` | mihomo API Secret |
| `mihomo_group` | `""`（自动） | 指定要测速 / 切换的分组 |

## 🗂 项目结构

```text
netproxy/
├── wasm-core/                  Rust 核心
│   ├── Cargo.toml
│   └── src/
│       ├── lib.rs              WASM ABI 与模块入口
│       ├── rules.rs            域名规则匹配与维护
│       ├── probe.rs            探测结果判定
│       ├── pac.rs              PAC 生成
│       ├── upstream.rs         上游代理 URL 解析
│       ├── mihomo_api.rs       mihomo API 地址解析
│       ├── mihomo_nodes.rs     mihomo 节点选择
│       └── mihomo_rules.rs     mihomo 规则匹配
├── extension/                  Chrome Manifest V3 扩展
│   ├── manifest.json
│   ├── background.js           Service Worker 入口与状态存储
│   ├── background/             按 mihomo API/规则、代理、探测和生命周期拆分的后台模块
│   ├── wasm-bridge.js          加载 WASM 并通过 JSON 调用 Rust 导出函数
│   ├── wasm/netproxy.wasm      构建产物（已忽略，由 build-wasm.sh 生成）
│   ├── popup.html / popup.js / popup.css
│   ├── popup/                  弹窗共享、视图、当前页 Host、mihomo 与折叠模块
│   └── icons/
├── scripts/build-wasm.sh       构建 WASM 并复制到 extension/wasm/
└── tests/
    ├── wasm_core_test.mjs      WASM 桥接与 PAC 执行测试
    └── extension_e2e_test.mjs  Chromium 端到端测试（含模拟 HTTP/SOCKS5 上游与 mihomo API）
```

Rust 导出函数（通过 JSON 字符串通信）：

`parse_upstream` · `parse_mihomo_api` · `pick_mihomo_node` · `update_rule` · `remove_rule` · `find_rule` · `classify_probe` · `build_pac`

## 🧪 测试

```bash
# Rust 单元测试（宿主目标）
cargo test --manifest-path wasm-core/Cargo.toml

# 通过扩展同款 JS 桥接加载真实 WASM，测试导出函数与生成的 PAC
node tests/wasm_core_test.mjs

# Chromium 端到端测试：加载扩展，使用本地模拟的慢速站点、HTTP 代理、SOCKS5 代理与 mihomo API
# 覆盖默认端口规范化、mihomo 鉴权、测速与节点切换、探测分类、PAC 路由、手动规则、开关与徽标
node tests/extension_e2e_test.mjs
```

端到端测试依赖本机 Chromium 与 Playwright（脚本中使用 `/usr/bin/chromium` 和 `@playwright/cli` 自带的 `playwright` 模块，其他环境可按实际路径调整 `tests/extension_e2e_test.mjs` 顶部）。

## 📌 说明与限制

- **权限说明**：扩展声明了 `<all_urls>` 主机权限以及 `webRequest` / `webRequestAuthProvider` / `webNavigation`，用于观察当前页面请求 host、响应代理认证并恢复失败的导航。所有核心逻辑均在本地 WASM 中运行，不会向外部服务上传数据。
- **首次访问**：首次访问某个需要代理的站点时若尚无探测结果，本次导航会先尝试直连；直连失败或探测判定为慢速且应走代理后，扩展会自动通过代理重试一次导航。也可在弹窗中手动点击“检测当前页面”。
- **探测方式**：使用 HTTP `HEAD`；部分站点对 `HEAD` 返回 405 / 403 仍视为可达，仅用于衡量延迟和连通性。
- **回退行为**：上游代理不可用时，自动模式回退直连；手动“走代理”规则在上游失败时由 Chrome 回退直连（PAC 为 `PROXY ...; DIRECT`）。
- **检测与路由范围**：自动测速只检测当前活动页面 URL；该页面请求过的 host 会被记录并强制走代理，同一站点的重载 / 页内跳转不会清空已发现的 host。每页最多记录 500 个 host；新 host 的首次请求无法保证已走代理，但失败导航会自动重试。PAC 按 host 全局生效，因此其他标签页访问相同 host 时也会走代理。
- **本地存储与安全**：带认证信息的代理 URL 与 mihomo API Secret 会以明文保存在本机 Chrome 扩展存储中，请仅在个人设备使用。若把 mihomo API 暴露在局域网地址并设置了 `secret`，请确保只信任本机 / 局域网环境。
