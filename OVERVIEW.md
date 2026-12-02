# LycheePro（AdsPower版）

在 Paseo Agent 中使用网页 AI 多账号池，支持**内置 AdsPower CDP（Gemini，默认）**与**外部荔枝Pro 控制端口（17322）**双后端切换。Agent 可以发起提问、使用会话 ID 续聊、读取历史，以及查询账号可用状态；网页平台返回的引用、思考摘要与生成图片会随回复返回。

## 后端模式与连接配置

Paseo 0.18.1 或更新版本的 daemon 须与 AdsPower 或荔枝Pro 运行在同一主机。打开「Settings → Plugins → LycheePro（AdsPower版）」即可选择运行后端：

- **内置 AdsPower CDP（Gemini，默认）**：确认 AdsPower Local API 地址（默认 `http://127.0.0.1:50325`），可选填写 API Key（留空时自动尝试读取服务端环境变量 `ADSPOWER_API_KEY`）。通过「读取本机 Profile 列表（只读）」挑选并保存白名单 Profile ID 后，点击「测试连接 & 刷新账号池」核验状态。
- **外部 LycheePro（17322）**：在荔枝Pro 中打开「设置 → 常规与安全 → 开发 → 开发控制端口」，填入 `17322` 并应用，在插件设置中切换至外部模式并保存刷新。

## 防打扰与安全边界

- **严格白名单隔离**：内置 AdsPower CDP 仅操作白名单内的 Profile；白名单为空时不会自动接管任何浏览器。只读列表仅展示 `user_id`、`name` 与 `group_name`，不会拉起浏览器或暴露代理与备注字段。
- **独立后台标签页**：在目标 Profile 中创建并复用插件专属后台标签页，不抢占焦点，不触碰用户其他标签页；重载或卸载时仅断开 CDP 连接，不关闭用户的 AdsPower 浏览器进程。
- **人工过验证与自恢复**：遇到登录失效或人机验证时立即标记状态并提示前往 AdsPower 对应窗口手动处理，严禁自动绕过；支持 10 分钟冷却后自动探活及在 0-Token 状态页一键重置异常状态，新会话在多账号间轮询负载均衡，非严格模式下若尚未产出正文会自动切换至下一个白名单账号重试。

## 快捷显式入口

- **输入框正上方 `Gemini` 胶囊菜单**：在桌面端与手机端的活跃前台会话输入框上方直接显示紧凑 `Gemini` 胶囊，点开原生菜单可快速写入问答、联网搜索、生图或二审前缀，或 0-Token 打开账号池状态页与设置页。
- **`/gemini` 斜杠命令**：在 Agent 输入框中支持 `/gemini <问题>`、`/gemini search <问题>`、`/gemini image <描述>`、`/gemini review [说明]`、`/gemini accounts`（0-Token 打开实时账号池状态页）与 `/gemini settings`；不带正文时自动预填对应显式调用前缀并聚焦输入框。
- **Command Center 入口**：在全局命令面板中搜索「LycheePro（AdsPower版）：查看账号池状态（0 Token）」或「LycheePro（AdsPower版）：设置与账号池」即可直达对应页面。

## 使用工具

- `lychee_ask` 发起提问并返回会话 ID。后续调用传入同一个 `conversationId` 即可续聊；可通过 `accountId` 指定账号，或通过 `groupId` 指定平台（内置 AdsPower CDP 首期仅支持 `gemini`）。
- `lychee_accounts` 查询后端连接与账号池状态，支持按平台筛选。
- `lychee_history` 默认列出最近 20 个会话，传入 `conversationId` 查看历史消息。

`deepThink`、`search` 与 `image` 分别对应深度思考、Deep Research / 搜索与图片生成；若当前页面不支持对应开关会如实报错而不静默降级。附件需填写 daemon 主机上可读取的绝对文件路径。生成图片会安全缓存在插件数据目录中，并通过路径越界校验后返回本地路径与资源引用。

## 上游致谢

Gemini 网页流解析与页面状态信号设计参考并适配自 MIT 许可的开源项目 [wanghuayu666/LycheePro](https://github.com/wanghuayu666/LycheePro)。
