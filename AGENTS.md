# 项目协作规范

本文件是仓库内所有开发 agent 的共同入口；具体执行流程见 [协作与交付流程](docs/development-workflow.md)。

适配微博已有功能时，先实测官方移动端和官方网页，按同一场景下体验较好的一端确定桌面目标。两端均未实现的能力不作适配硬性要求。取舍及记录方式见[桌面功能的官方基准](docs/development-workflow.md#桌面功能的官方基准)。

## 工作区、分支与交付

- 仅在现有 Orca `weibo-im/dev` 工作区开发。每项需求从已同步的目标分支（通常为 `origin/main`）创建独立分支，推送需求分支并通过关联 Issue 的 PR 合入。
- 方案可并行只读讨论。调查时固定提交 SHA，使用 `git show <sha>:<path>` 查阅。someblue 本人在会话中明确确认后，将范围、来源和日期记入 Issue，再由协调者安排开发。
- 同时只有一个 Issue 开发、构建或验收。开发会话使用官方 ChatGPT 订阅的 `gpt-6.2-astra`（high）；暂停写入和重型任务后，在同一会话内派 `gpt-6.2-sol`（high）独立验收。
- 切分支前确认工作区干净、上一项测试进程已退出、其他会话已停止写入。保留其他人的改动；遇到冲突先协调归属。
- 实际 UI 按已确认范围在目标平台验收，遵守[桌面验收的输入边界](docs/development-workflow.md#桌面验收的输入边界)，记录版本、操作、结果和未测项。普通源码和 Markdown 用直接文件工具读写、检查差异和链接。创建构建产物的会话负责[清理](docs/development-workflow.md#构建产物清理)。
- 开发会话跟进 PR 的 CI、审查和补验，由维护者授权合并。仅待人工验收、产品决定或可用桌面环境的 PR 可按[暂停与交接条件](docs/development-workflow.md#在-dev-工作区切换需求分支)保留，由协调者安排下一个独立需求。合入后同步基线并回写 Issue，版本发布单独安排。

用户可感知的改动随提交记入 [CHANGELOG.md](CHANGELOG.md) 的 Unreleased；准备整批发布时按[版本与发布流程](docs/releasing.md)定版。

<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
