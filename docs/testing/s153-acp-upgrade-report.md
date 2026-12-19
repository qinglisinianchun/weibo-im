# S-153 ACP 升级与本机发现验收

2026-12-01 在基线 `b67532d` 上完成验收。macOS 实际运行的 `Weibo IM.app` 和本地健康检查均显示 build ID `yr4g3D5BGR_xU00aZulmi`。随包 11,299 项文件清单和本机签名均通过校验。

## 桌面 App

| 操作 | 观察结果 |
| --- | --- |
| 展开「问 Agent」及「Agent 设置」 | 显示 Claude Code、Codex、Cursor、TRAE CLI 和 DeepSeek Harness。本机未安装的 CodeBuddy Code 和 Qoder 未出现在 Agent 选择器中。 |
| 在测试群选中 DeepSeek Harness 并发送固定文本测试 | DeepSeek Harness 桌面包自带的 CLI 建立了 ACP 会话，侧栏收到 `WEIBO_DSH_S153` 并显示推理强度控件。 |
| 在测试群选中 TRAE CLI 并尝试首次发送 | CLI 成功进行 ACP v1 握手，建会话时要求认证。侧栏显示 `TRAE CLI requires authentication: Authentication required`，并保留所输入的问题。 |
| 检查 Codex 模型，再选 6.2 Sol 和 High | 随包 Codex CLI `0.172.0` 报出 `6.2 Sol` 和 `6.2 Astra`。选定 Sol 与 High 后，侧栏收到预期测试文本 `WEIBO_CODEX_S153`。 |

桌面对话只提交了固定文本测试指令。CodeBuddy Code、Qoder 中国版和国际版的命令和隐藏行为由单测覆盖，实机未安装这些 CLI。DeepSeek Harness 的握手声明支持 `session/resume`，未声明本客户端用于重放会话的 `session/load`。

## 依赖与回归

- npm 稳定版为 ACP SDK `2.12.0`、Codex ACP `2.12.1`、Claude ACP `0.113.0`。随包原生运行时为 Codex CLI `0.172.0` 及 Claude Code `2.1.331`。客户端继续使用 ACP v1。
- 57 项 ACP 单测、14 项侧栏浏览器回归、11 项桌面运行时回归通过。隔离环境中真实 Claude ACP 能新建会话并返回模型和推理强度。
- TypeScript 和此次修改文件的 ESLint 通过。全量单测 457 项通过，`tests/im-read-through.test.ts:389` 的历史附件回读用例仍有此前的失败。

本机发现、DeepSeek 首轮会话、Codex 模型与推理强度回归均通过原生桌面验收。TraeCode 模型回复待已有 CLI 账号完成登录后验证。
