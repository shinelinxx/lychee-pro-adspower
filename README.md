# LycheePro（AdsPower版）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Paseo Plugin](https://img.shields.io/badge/Paseo-%3E%3D0.18.1-emerald.svg)](https://getpaseo.com)
[![Version](https://img.shields.io/badge/version-0.2.7-informational.svg)](https://github.com/shinelinxx/lychee-pro-adspower/releases/tag/v0.2.7)

面向 [Paseo](https://getpaseo.com)（`>= 0.18.1`）的网页 AI 多账号池插件（插件 ID：`lychee-pro`），支持 **内置 AdsPower CDP（Gemini，默认）** 与 **外部 LycheePro 控制端口（17322）** 双后端共存。通过统一工具接口（`lychee_ask`、`lychee_accounts`、`lychee_history`）与桌面端/手机端显式快捷入口，为 Paseo 前台 Agent 注入网页 AI 问答、多轮续聊、深度思考（Deep Think）、深度研究（Deep Research）、原生生图与附件上传能力。

> **致敬与上游归属**：本项目由 MIT 许可的开源项目 **[wanghuayu666/LycheePro（荔枝Pro）](https://github.com/wanghuayu666/LycheePro)** 启发并演进而来。Gemini 网页流解析（`StreamGenerate` / `wrb.fr` / `processSession`）、页面状态信号检测与交互选择器设计均参考并适配自上游原版，特此向原作者 `wanghuayu666` 及社区贡献者致敬。

---

## 与原版关系及 AdsPower CDP 演进价值

- **兼容原版**：完整保留对接本机桌面端荔枝Pro 控制端口（`127.0.0.1:17322`）的 HTTP 后端，已有荔枝Pro 用户可无缝接入 Gemini / ChatGPT / Claude / Grok / DeepSeek 多平台池。
- **AdsPower CDP 原生演进**：面向已使用 **AdsPower 指纹浏览器** 管理多账号的用户，本插件内置了纯 Node.js、零 Electron 依赖的 AdsPower Local API + Chrome DevTools Protocol 驱动：
  - **独立指纹与 Cookie 隔离**：直接复用你在 AdsPower 中维护的浏览器环境，无需额外维护独立 Electron 窗口或重复登录。
  - **按需拉起 + 后台标签页零打扰**：仅对白名单 Profile 按需拉起，并通过独立后台 Tab 执行交互，不抢占焦点、不接管用户现有标签页。
  - **Paseo 深度原生体验**：原生支持输入框上方 `✨ Gemini` 胶囊菜单（桌面端/手机端直显）、`/gemini` 斜杠命令，以及生图结果在 Paseo 对话框内原生 Markdown 渲染与 WebP 压缩/硬链接零拷贝优化。

---

## 一键安装

确保本机已安装 Paseo CLI（`>= 0.18.1`），执行：

```bash
paseo plugin install https://github.com/shinelinxx/lychee-pro-adspower.git
```

更新或重新加载插件：

```bash
paseo plugin reload lychee-pro
paseo plugin ls
```

---

## 双后端功能对比

| 维度 | 内置 AdsPower CDP（`adspower-cdp`，默认） | 外部 LycheePro 端口（`lychee-http`） |
|---|---|---|
| **依赖前提** | 本机运行 AdsPower（Local API 默认 `127.0.0.1:50325`） | 本机运行桌面端荔枝Pro（开发控制端口默认 `127.0.0.1:17322`） |
| **支持平台** | 首期聚焦 **Gemini** 网页端（后续按需扩展） | Gemini、ChatGPT、Claude、Grok、DeepSeek 等多平台池 |
| **多账号池与自动切号** | 支持白名单多 Profile 状态机（`ready` / `sleeping` / `busy` / `cooldown` / `needs_login` / `error`）、新会话轮询负载均衡、`needs_login` 10 分钟自恢复与 0-Token 手动重置，非 `strict` 模式下遇登录失效/人机验证/冷却且未产出正文时自动换号重试 | 由荔枝Pro 统一调度账号池与路由 |
| **核心能力** | 普通问答、多轮续聊、Deep Think、Deep Research、原生生图、本地附件上传（`DOM.setFileInputFiles`） | 问答、多轮续聊、Deep Think、搜索/研究、生图、附件上传 |
| **会话与资产存储** | 插件数据目录原子持久化（`conversations.json` + `assets/`），生图自动镜像至工作区 `.lychee-images/` 原生渲染 | 复用荔枝Pro 历史会话与资产返回 |
| **资源开销** | 纯 Node.js 零依赖 CDP 客户端，无额外 Electron 进程 | 依赖桌面端荔枝Pro 常驻 |

---

## 快速配置

### 方式一：内置 AdsPower CDP（Gemini，默认）

1. 在与 Paseo daemon 同一主机上启动 **AdsPower**，确认 Local API 已开启（默认 `http://127.0.0.1:50325`）。
   - 若 AdsPower 开启了 API Key 校验，可在插件设置填写，或在 daemon 环境配置 `ADSPOWER_API_KEY`（插件设置页采用掩码输入 `secureTextEntry`）。
2. 打开 Paseo「**Settings → Plugins → LycheePro（AdsPower版）**」：
   - 后端模式保持为 **内置 AdsPower CDP（Gemini）**。
   - 确认 AdsPower 地址为 `http://127.0.0.1:50325`。
   - 点击 **读取本机 Profile 列表（只读）**，挑选已登录 Gemini 的 Profile 加入白名单（或手动填写逗号分隔的 Profile ID）。
   - 点击 **保存**，再点击 **测试连接 & 刷新账号池** 确认状态在线。
3. 未启动的白名单 Profile 会显示为 `休眠`，在 Agent 发起 `lychee_ask` 时按需自动拉起并创建插件专属后台 Tab。

### 方式二：切换至外部 LycheePro（17322）

1. 在同一主机启动桌面端 **荔枝Pro**，进入「**设置 → 常规与安全 → 开发 → 开发控制端口**」，输入 `17322` 并点击应用。
2. 在 Paseo「**Settings → Plugins → LycheePro（AdsPower版）**」中将后端模式切换为 **外部 LycheePro（17322）**，确认地址为 `http://127.0.0.1:17322`，保存并刷新账号池即可。

---

## 桌面端与手机端快捷显式入口

除 Agent 在合适时机自主调用工具外，插件提供零侧栏占用的多端显式入口：

- **输入框正上方 `✨ Gemini` 胶囊菜单**（桌面端 & 手机端均直显）：
  - 在每个活跃前台会话的输入框正上方显示紧凑 `Gemini` 胶囊，点击弹出原生菜单，支持一键预填「用 Gemini 问答 / Gemini 联网搜索 / Gemini 生图 / P图 / 请 Gemini 二审」前缀并聚焦输入框，或直接打开 **0-Token 账号池状态页**（支持 0-Token 重置异常账号状态）与插件设置页。
- **`/gemini` 斜杠命令**（Agent 对话输入框）：
  - `/gemini <问题>`：显式调用 `lychee_ask` 问答。
  - `/gemini search <问题>`：显式调用 `lychee_ask`（`search: true`）联网搜索 / Deep Research。
  - `/gemini image <描述>`：显式调用 `lychee_ask`（`image: true`）生图。
  - `/gemini review [说明]`：请 Gemini 对当前方案或代码进行二审。
  - `/gemini accounts`：直接打开 **0-Token 账号池状态页**（通过本机插件 RPC 实时查询，不发 Agent 消息、不消耗 LLM Token；同时保留 `lychee_accounts` MCP 工具供 Agent 自主调用）。
  - `/gemini settings`：直接打开插件设置与账号池页。
  - 仅输入 `/gemini`、`/gemini search` 或 `/gemini image`（不带正文）时，自动向输入框填入对应前缀并聚焦末尾。
- **Command Center 快捷入口**：按 `Cmd+K` / `Ctrl+K` 搜索 `LycheePro（AdsPower版）：查看账号池状态（0 Token）` 或 `LycheePro（AdsPower版）：设置与账号池`（关键词 `lychee`、`gemini`、`adspower`、`accounts`、`pool`、`status`、`settings`）直达对应页面。

---

## 原生图片工作区渲染与性能优化

在 `image: true` 生图场景下，插件针对 Paseo 对话框渲染与磁盘/传输性能做了专项优化：

- **工作区镜像原生渲染**：生图结果除安全缓存于 `~/.paseo/plugin-data/lychee-pro/assets/` 外，会同步镜像到当前会话工作区的 `.lychee-images/` 目录，直接输出独立成行的标准 Markdown 图片语法 `![...](.lychee-images/...)`，在 Paseo 对话框内原生展示图片，同时去除冗余协议元信息行。
- **WebP 压缩与原字节直取**：优先在浏览器侧采用高质量 WebP（`0.90`）或原始图片字节提取，相比无损 PNG 体积缩减 **>90%**，大幅降低落盘与渲染延迟。
- **同卷硬链接零拷贝**：工作区与插件缓存目录位于同一文件系统卷时优先使用硬链接（`nlink = 2`）零拷贝镜像，跨卷自动回退安全复制，并严格校验符号链接与路径越界防线。

---

## 安全与防打扰原则

- **严格回环地址校验**：AdsPower（`127.0.0.1:50325`）与 LycheePro（`127.0.0.1:17322`）均仅允许本机 `127.0.0.1` / `localhost` HTTP 源，拒绝非回环主机、内嵌凭据与 3xx 重定向。
- **严格白名单隔离**：AdsPower CDP 模式**仅操作设置页 `adspowerProfileIds` 白名单内的 Profile**；白名单为空时绝不遍历、拉起或探测任何业务 Profile。只读列表仅展示 `user_id`、`name`、`group_name`，不暴露代理配置与备注。
- **独立后台标签页，零抢焦点**：通过 CDP `Target.createTarget({ background: true })` 创建并复用插件专属后台 Tab，不接管、不跳转、不关闭用户的现有标签页；插件重载或卸载时仅断开 CDP WebSocket 与定时器，**绝不关闭用户的 AdsPower 浏览器进程**。
- **绝不绕过登录或人机验证**：遇到 Google 登录失效或人机验证（Cloudflare Turnstile / reCAPTCHA / hCaptcha / Arkose）时，立即将该 Profile 标记为 `needs_login` 并提示人工在 AdsPower 窗口处理，绝不尝试自动绕过或打码。
- **敏感信息零落盘、零日志**：API Key、Cookie 值、代理信息与提示正文绝不写入日志或报错；登录探针仅检查认证 Cookie 名称是否存在，不读取或落盘 Cookie 值。

---

## 工具参数示例

插件向前台交互式 Agent 注入三项 MCP 工具：

### `lychee_ask`

发起提问并返回 `Conversation ID`，后续调用传入同一 `conversationId` 即可多轮续聊：

```json
{
  "prompt": "总结这份架构文档的核心权衡与潜在风险",
  "groupId": "gemini",
  "deepThink": true,
  "attachments": ["/absolute/path/on/daemon/spec.pdf"],
  "timeoutSec": 240
}
```

- 常用模式开关：`deepThink`（深度思考）、`search`（联网搜索 / Deep Research）、`image`（生图）。
- 账号控制：`accountId` 指定白名单内账号；`strict: true` 禁止失败时自动换号。

### `lychee_accounts`

检查后端连接并列出账号池可用状态，可选按 `platform` 筛选：

```json
{
  "platform": "gemini"
}
```

### `lychee_history`

不传参列出最近 20 个会话；传入 `conversationId` 读取完整历史消息：

```json
{
  "conversationId": "conv_xxx"
}
```

---

## 开发与测试

```bash
npm install
npm run typecheck
npm test
```

本地源码安装与热重载：

```bash
paseo plugin install .
paseo plugin reload lychee-pro
paseo plugin logs lychee-pro
```

---

## 免责声明与开源许可

- **免责声明**：本插件仅作为本地自动化与开发效率工具，连接用户本机已授权的 AdsPower 或 LycheePro 实例。使用者应自行遵守 Google Gemini、AdsPower 及相关第三方平台的服务条款与当地法律法规；本项目不包含任何绕过登录、反爬或人机验证的机制。
- **开源许可**：本项目基于 [MIT License](./LICENSE) 开源（Copyright © 2026 shinelinxx）。上游协议解析与交互设计致谢并遵循 [wanghuayu666/LycheePro](https://github.com/wanghuayu666/LycheePro) 的 MIT 许可声明。
