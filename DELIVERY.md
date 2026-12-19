# 交付入口

源码通过 Git main 交付，不再使用覆盖源码 zip。旧源码包清单已移除，以免被误认为当前产物。

每个需求在现有 Orca dev 工作区内建立独立分支，经独立验收、CI 和审查，通过关联 Issue 的 PR 合入 `main`。合入后在 Issue 回写结果，再推进下一项。完整流程见[协作与交付流程](docs/development-workflow.md)。

交付形态只有 macOS 桌面 App：用户装 `.app`、在 App 内点「登录微博」完成登录，没有浏览器入口，也不需要手工放置会话文件。

- 安装、登录与桌面构建：`README.md`。
- 当前桌面运行时：`docs/adr/0002-desktop-runtime.md`。
- 桌面验收合同：`docs/testing/desktop-acceptance.md`；执行结果：`docs/testing/desktop-report.md`。
- 历史 `docs/testing/acceptance-report.md` 只覆盖前一轮 Web 重构，不能当作桌面验收。
- S-45（消息种类模型、正文片段、消息搜索、设计令牌）：决策见 `docs/adr/0004-message-kind-and-design-tokens.md`，执行结果与未执行项见 `docs/testing/s45-report.md`。
- 每个 App 内 `Contents/Resources/runtime/manifest.json` 是该产物的构建身份；Cookie 不得进入 App/Git。
