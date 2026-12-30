# netproxy — Rust/WASM 智能代理 Chrome 扩展

检测**访问网络不佳的 URL**（直连延迟过高或失败），并自动或手动将这些 URL 通过上游代理访问。

Rust 核心被编译为 **WebAssembly**，直接运行在 Chrome MV3 扩展内部，不再需要单独启动本地守护进程，也不会让扩展自己监听端口。

## 默认上游代理端口

| 协议 | 默认上游地址 | 说明 |
|---|---|---|
| HTTP | `http://127.0.0.1:7891` | 默认配置；省略端口时自动补 `7891` |
| SOCKS5 | `socks5://127.0.0.1:7892` | `socks5://` 或 `socks5h://`；省略端口时自动补 `7892` |

> 这里的 `7891` / `7892` 是**上游代理**（例如本机运行的 mihomo / Clash 等代理客户端）的 HTTP 与 SOCKS5 端口。浏览器扩展无法监听本地 TCP 端口，因此扩展通过 `chrome.proxy` 将需要代理的域名路由到这两个上游地址；普通浏览器无法直接指定本扩展为系统代理服务。
>
> 也支持在 URL 中写认证信息：`http://user:pass@127.0.0.1:7891`。

## mihomo 模式（API 默认端口 9090）

如果上游是本机运行的 [mihomo](https://github.com/MetaCubeX/mihomo)（Clash Meta），可开启 **mihomo 模式**，让扩展通过 mihomo 的 `external-controller` API 自动选择最快节点：

| 项目 | 默认值 | 说明 |
|---|---|---|
| mihomo API 地址 | `http://127.0.0.1:9090` | 省略协议/端口时自动补全为 `http://<host>:9090` |
| API Secret | 空 | 对应 mihomo 配置里的 `secret`，以 `Authorization: Bearer <secret>` 发送；也可写成 `http://:secret@127.0.0.1:9090` |
| 切换分组 | 自动选择 | `global` 模式优先 `GLOBAL`；`rule` 模式优先主选择分组（如 `🔰 节点选择`），也可手动指定 |

开启后，当某个 URL 直连不佳时：

1. 扩展调用 `GET /group/{group}/delay?url=<目标URL>&timeout=<探测超时>`，让 mihomo 对分组内所有节点测速（旧版缺少该接口时退回逐节点 `GET /proxies/{name}/delay`）。
2. Rust/WASM 的 `pick_mihomo_node` 排除 `DIRECT`/`REJECT` 等内置项并选出最快节点；只有比当前节点快至少 15% 才切换，避免来回抖动。
3. 需要切换时调用 `PUT /proxies/{group}`（`{"name": "<最快节点>"}`）。
4. 随后继续通过上方的上游代理（HTTP `127.0.0.1:7891` 或 SOCKS5 `127.0.0.1:7892`）探测并路由该 URL。

弹窗“上游代理与检测”卡片中会显示 mihomo 版本、模式、当前分组与节点，以及最近一次探测所选节点（“已切换”表示实际切换过）。探测结果列表也会标注 `mihomo: <节点>`。

> 注意：切换 mihomo 分组节点是 mihomo 的全局操作，会影响该分组承载的所有流量，不只是当前浏览器。直连良好的 URL 不会调用 mihomo 测速或切换。

## 目录结构

```
netproxy/
├── wasm-core/                 Rust 核心（规则匹配、探测判定、上游/mihomo 解析、节点选择、PAC 生成）
│   ├── Cargo.toml
│   └── src/lib.rs
├── extension/                 Chrome Manifest V3 扩展
│   ├── manifest.json
│   ├── background.js          Service Worker：探测、chrome.proxy、标签页监听
│   ├── wasm-bridge.js         加载 WASM 并通过 JSON 调用 Rust 导出函数
│   ├── wasm/netproxy.wasm  构建产物（Rust → wasm32-unknown-unknown）
│   ├── popup.html / popup.js / popup.css
│   └── icons/
├── scripts/build-wasm.sh      构建 WASM 并复制到 extension/wasm/
└── tests/
    ├── wasm_core_test.mjs     通过桥接测试 Rust/WASM 导出、分类与 PAC 执行
    └── extension_e2e_test.mjs Chromium 端到端测试（HTTP+SOCKS5 模拟上游 + mihomo API 模拟）
```

## 工作方式

1. **Rust → WASM**：`wasm-core` 编译为 `wasm32-unknown-unknown`，通过原生 C ABI 导出 `parse_upstream`、`parse_mihomo_api`、`pick_mihomo_node`、`update_rule`、`remove_rule`、`find_rule`、`classify_probe`、`build_pac` 等函数；`extension/wasm-bridge.js` 负责在 Service Worker 与 Popup 中加载并调用。
2. **跟踪页面与页面加载的资源**：打开/切换/刷新网页时记录主页面域名；同时通过 `chrome.webRequest.onBeforeRequest` 监听网页加载的**其他 URL**（脚本、样式、图片、字体、XHR/fetch、iframe 等子资源），把对应主机加入跟踪列表并触发探测。子资源主机判定为不佳后同样会写入 PAC，后续对该主机的请求自动走上游代理。
3. **直连探测**：后台临时将 `chrome.proxy` 设为 `DIRECT`（关闭扩展时不会修改代理设置），用 `fetch(HEAD)` 测量直连耗时。
   - 直连成功且耗时 `< bad_rtt_ms`（默认 `1200ms`）→ 判定为“直连良好”，不探测上游。
4. **mihomo 节点优化（可选）**：直连失败或过慢且开启 mihomo 模式时，通过 mihomo API（默认 `http://127.0.0.1:9090`）测速并切换到最快节点，记录在探测结果的 `mihomo` 字段中。
5. **上游探测**：仅当直连失败或过慢，且已配置上游代理时，临时把 `chrome.proxy` 设为 `fixed_servers`（HTTP 或 SOCKS5 上游），再次测量；测完立即恢复 PAC。
   - Rust/WASM 的 `classify_probe` 综合直连与上游结果，给出 `poor` / `recommended` / `reason`。
6. **路由**：Rust/WASM 的 `build_pac` 生成 PAC 脚本，后台通过 `chrome.proxy` 应用：
   - 手动规则（`proxy` / `direct`）优先级最高；
   - 自动模式下，被判定为不佳且上游探测可用的域名走所选上游代理（`PROXY host:port; DIRECT` 或 `SOCKS5 host:port; DIRECT`）；
   - 其他域名及 `localhost` / `.local` 直连。
7. **持久化**：配置、规则与最近探测结果保存在 `chrome.storage.local`（键 `netproxy_state`）。后台每 `probe_interval_secs`（默认 45 秒）重新探测近期域名；Popup 每 1.5 秒刷新状态。
8. **代理认证**：HTTP 上游需要认证时，解析 URL 中的用户名/密码，并通过 `chrome.webRequest.onAuthRequired`（`webRequestAuthProvider` 权限）响应代理认证挑战。

> 因为 `chrome.proxy` 是全局设置，所有探测会串行执行，并在探测期间短暂切换浏览器代理模式。HTTPS 按 PAC 域名路由，不做中间人解密；上游 HTTP 代理需支持 `CONNECT`，SOCKS5 由代理解析域名。

## 快速开始

### 1. 构建 WASM

需要 Rust 工具链和 `wasm32-unknown-unknown` 目标：

```bash
rustup target add wasm32-unknown-unknown
./scripts/build-wasm.sh
```

脚本会生成并复制 `extension/wasm/netproxy.wasm`（约 240KB）。仓库里已包含一份可直接加载的构建产物；修改 `wasm-core/src/lib.rs` 后重新运行脚本即可。

### 2. 加载 Chrome 扩展

1. 打开 `chrome://extensions`（Chrome / Chromium / Brave 均可）。
2. 打开右上角 **开发者模式**。
3. 点击 **加载已解压的扩展程序**，选择本项目的 `extension/` 目录。
4. 点击工具栏的 netproxy 图标打开弹窗：
   - **上游代理地址** 默认是 `http://127.0.0.1:7891`；
   - 点击 `SOCKS5 · 127.0.0.1:7892` 预设或直接输入 `socks5://127.0.0.1`，保存后会自动规范化为 `socks5://127.0.0.1:7892`；
   - 使用本机 mihomo 时，点击 `mihomo · API 9090` 预设（或在下方勾选 **mihomo 模式**），API 地址默认 `http://127.0.0.1:9090`；如设置了 `secret` 请填入 **API Secret**，分组默认自动选择；
   - 可调整 **慢速阈值** 与 **自动把慢速 URL 切到代理**，点击 **保存配置**；“检测连接”按钮可立即刷新 mihomo 状态。

### 3. 使用

- 正常访问网页即可：扩展会自动探测当前标签页域名，并在后台持续检测访问过的 URL。
- 弹窗默认只展开“当前页面”，**上游代理与检测 / 检测到的 URL / 手动规则** 默认折叠；点击标题栏或箭头可展开/收起，折叠状态会被记住。
- 弹窗顶部显示当前页面的 **直连 / 上游代理延迟** 与结论。
- **自动 / 走代理 / 直连** 分段按钮可为当前域名设置手动规则。
- “检测到的 URL”列表显示探测结果（包含主页面以及页面加载的脚本、图片、XHR、iframe 等其他 URL 的主机），点 **走代理 / 直连** 可快速添加规则。
- “手动规则”列表显示已固定的路由，点 `×` 删除。
- 顶部开关可一键停用代理（清除扩展的代理设置，恢复浏览器原设置）。
- 图标徽标显示判定为“网络不佳”的域名数量；WASM / 代理设置异常时显示 `!`。

## 测试

```bash
# Rust 单元测试（宿主目标）
cargo test --manifest-path wasm-core/Cargo.toml

# 通过扩展同款 JS 桥接加载真实 WASM，测试导出函数与生成的 PAC
node tests/wasm_core_test.mjs

# Chromium 端到端测试：加载扩展，使用本地模拟的慢速站点、HTTP 代理、SOCKS5 代理与 mihomo API
# 覆盖默认端口规范化、mihomo 鉴权/测速/节点切换、探测分类、PAC 路由、手动规则、开关与徽标
node tests/extension_e2e_test.mjs
```

端到端测试依赖本机 Chromium 与 Playwright（脚本中使用 `/usr/bin/chromium` 和 `@playwright/cli` 自带的 `playwright` 模块；其他环境可按实际路径调整 `tests/extension_e2e_test.mjs` 顶部）。

## 注意事项

- 扩展声明了 `<all_urls>` 主机权限与 `webRequest` / `webRequestAuthProvider` 权限，用于观察页面加载的子资源 URL、对任意目标 URL 进行延迟探测和代理认证；所有核心逻辑均在本地 WASM 中运行，不会向外部服务上传数据。自动发现子资源主机的探测有频率限制和并发队列上限（最多 24 个待处理），避免页面资源过多时阻塞。
- 首次访问某个慢站点时，若尚无探测结果，本次导航会按 PAC 直连；探测完成后后续请求才会切到上游代理。也可在弹窗中手动点击“检测当前页面”立即检测。
- 探测使用 HTTP `HEAD`；某些站点对 `HEAD` 返回 405/403 仍视为可达，只用于测量延迟和连通性。
- 上游代理不可用时，自动模式会回退直连；手动“走代理”规则在上游失败时由 Chrome 回退直连（PAC 为 `PROXY ...; DIRECT`）。
- 带认证信息的代理 URL 与 mihomo API Secret 会以明文保存在本机 Chrome 扩展存储中，请仅在个人设备使用。
- mihomo API 默认走 `http://127.0.0.1:9090`，扩展已声明 `<all_urls>` 主机权限；若把 API 暴露在局域网地址并设置了 `secret`，请确保只信任本机/局域网环境。开启 mihomo 模式后，直连不佳的探测可能切换 mihomo 分组节点，这是 mihomo 的全局状态。
