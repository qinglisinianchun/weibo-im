# 桌面开发与验证

## 产品形态

**唯一的使用形态是桌面 App。** 没有面向用户的浏览器入口，登录窗口也只存在于 App 内；`pnpm dev` 是开发与自动化测试的入口，不是使用方式。验收范围见桌面报告，不把浏览器测试当作原生验收。

## 安装与登录

```bash
pnpm install --frozen-lockfile
pnpm tauri:build
open "src-tauri/target/release/bundle/macos/Weibo IM.app"
```

构建自动生成 standalone/static/public 并附带 Node，不再消费 `out`。把 App 移到应用程序目录即可使用，无需启动端口、pnpm 或终端。产物内 `Contents/Resources/runtime/manifest.json` 记录版本、build ID 及文件指纹。

**构建需要一个静态链接的 Node**：产物会把执行构建的那个 Node 打包进去，所以 `scripts/prepare-desktop.mjs` 会拒绝 Homebrew 那种动态链接的构建（`process.config.variables.node_shared`），否则产物只能在构建机上跑。用官方安装包或 nvm 的版本即可：

```bash
export PATH="$HOME/.nvm/versions/node/v22.20.0/bin:$PATH"   # 任一 node_shared=false 的 >=22.5
node -p "process.config.variables.node_shared"              # 应输出 undefined 或 false
pnpm tauri:build
```

首次使用：打开 App，点击「登录微博」，在弹出的窗口里用微博自己的登录页完成登录（扫码、密码、短信都由微博页面处理，App 不经手你的密码）。登录成功后会话写入应用数据目录 `~/Library/Application Support/com.someblue.weibo-im/weibo-session.json`，目录 700、文件 600，不复制到 App 内，也不需要你手工准备任何文件。会话会像网页端一样自动续期：App 运行期间约每 12 小时、以及遇到会话过期时，在后台静默续期，只有微博要求重新认证（约 30 天未使用）时才会提示再点一次「登录微博」。每次交互登录使用全新的 Cookie 存储，只有微博接口验证成功后才关闭并保存；验证失败或断网会保留窗口并在标题提示，恢复网络后自动重试。退出会取消进行中的登录、删除会话及其 Cookie 存储并清空界面，保留本地历史（按微博 UID 保存，重新登录同一账号后自动接续）。需要 macOS 14 或更高版本。

必须使用自己的有效微博会话；未登录/过期会显示明确错误，不再用其他会话的历史样本伪装真实数据。

仅服务端使用以下配置，勿放入 `NEXT_PUBLIC_*`：

- `WEIBO_COOKIE` + `WEIBO_ACCOUNT_ID`（该 Cookie 所属账号的微博 UID，二者缺一不算会话）/ `WEIBO_SESSION_FILE` 仍然保留，但只是开发与测试注入会话的接缝——桌面登录写入的正是 `WEIBO_SESSION_FILE` 指向的那个文件——不是用户的登录路径。
- Cookie 不能写入代码、静态产物、日志、聊天报告、截图或提交。`.local/` 已忽略，本机会话文件权限应为 `600`。服务只绑定 loopback，不要把带有你会话的服务或代理暴露到公网。


## 桌面运行时

App 仅监听 `127.0.0.1:43183`。按 ADR-0003 已移除每次启动认证：本机任意进程与网页都可直接访问该地址，只保留 Host 允许列表用于阻断 DNS rebinding。这是为 CLI 与 Agent 无凭证访问所做的取舍，不要把该端口暴露到本机之外。`desktop.log` 与 `runtime.json` 位于同一应用数据目录；`desktop.log` 除服务输出外，还按行记录上游可达性的状态跳变（`upstream_down` / `upstream_up`，持续失败每分钟一条心跳），用于排查「消息不再更新」这类问题。这些结构化状态记录限制了字段；原始服务输出可能包含本机路径及其他私人信息。成功取得本地端口并创建启动日志时，上次的文件轮换为同目录的 `desktop.previous.log`，更早的一份被替换。端口冲突时退出而不复用未知服务。Windows 主窗口最小化或隐藏后，自有服务会继续运行。正常退出时应用回收该服务，异常退出时由服务监测父进程并结束。开发态的 `.local` 与桌面数据目录相互独立。

公开预览下载见 README。本地可构建 macOS 应用及 Windows x64、ARM64 安装包。设置里的「检查更新」读取 GitHub 上的稳定版清单。预览 DMG 使用本机签名，正式版通过 Developer ID 签名与 Apple 公证。

## 架构

```text
UI (src/components/im)
  → 客户端会话控制器 / transport (src/client/im)
  → API 边界 (src/app/api)
  → 微博协议、session、归一化 (src/server/weibo)
纯领域规则：src/domain/im
决策与回归：docs/adr、docs/testing、tests
```

会话按账号+类型+ID 隔离。初始化/切换/分页/poll 使用取消与请求身份校验；已读只在远端确认后更新，加载失败不清红点。接口错误不是空会话，也不是演示数据。图片代理限制上游域名，重定向逐跳复核同一份白名单，落到公共 CDN 即不再携带 Cookie。

消息语义由 `src/domain/im/message-kind.ts` 单点判定（系统提示 / 入群通知 / 撤回 / 普通消息，四者择一），正文由 `message-body.ts` 拆成文本、图片、链接卡片片段；渲染层只遍历片段，不再做字符串嗅探。视觉常量全部走 `src/app/globals.css` 的设计令牌，控件复用 `src/components/ui/` 下的 shadcn 基元。详见 `docs/adr/0004-message-kind-and-design-tokens.md`。

## Windows 开发

Windows 桌面包使用 WebView2 和 NSIS。构建目标为 x64 和 ARM64。两种架构各自随包携带 Node，用户安装后无需安装开发工具。原生构建使用与目标架构相同的 Windows、官方 Node 24、pnpm 11.25.0、Rust MSVC 和 Visual Studio C++ Build Tools（含 Windows SDK）。开发与验收需要 WebView2 Evergreen Runtime。

```powershell
$env:pnpm_config_node_linker = 'hoisted'
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm test
pnpm test:e2e
pnpm tauri:build
pnpm test:desktop
```

使用标题栏、系统菜单或快捷键最小化主窗口后，可以从任务栏恢复。点 × 或按 Alt+F4 会将主窗口隐藏到托盘，后台继续轮询和提醒。单击托盘图标、从托盘菜单选择「打开微博私信」或再次启动应用，都会恢复并聚焦仍在运行的原窗口，保留其大小及最大化状态。选择「退出微博私信」会结束应用和它启动的本地服务。

重新启动应用时，窗口状态插件读取上次保存的尺寸、位置及最大化标记。若先将最大化窗口最小化，再直接从托盘退出，插件可能将最大化标记保存为关闭，下次启动可能以普通窗口打开。该组合列入[新版 Windows 待测清单](testing/windows-acceptance.md)。

安装包位于 `src-tauri/target/release/bundle/nsis/`。Windows 构建使用平铺依赖目录，避免将指向开发机的目录联接带入安装包。随包 Node 的同版本 `LICENSE` 应放在 `node.exe` 旁边。

在 x64 上交叉构建 ARM64 时，额外安装 Visual Studio 的 ARM64 MSVC 组件、LLVM/Clang 组件和 `rustup target add aarch64-pc-windows-msvc`。准备与构建机 Node 版本相同的官方 Windows ARM64 Node 压缩包，核对官方 SHA-256 后解压。pnpm 需要安装两种架构的可选依赖（`supportedArchitectures.cpu` 包含 `x64` 和 `arm64`）。在独立 PowerShell 会话设置 `WEIBO_WINDOWS_ARCH=arm64` 和 `WEIBO_WINDOWS_NODE`（目标 `node.exe` 的绝对路径），再运行 `pnpm tauri:build`。交叉构建产物位于 `src-tauri/target/aarch64-pc-windows-msvc/release/bundle/nsis/`。打包会检查 Windows 原生文件的 PE 架构。两个目标共用运行时准备目录，需依次打包。

## 开发与检查

启动验收 App 或操作原生窗口前，先按[桌面验收的输入边界](development-workflow.md#桌面验收的输入边界)选择操作方式。

在现有 Orca dev 工作区从已同步的目标基线创建需求分支。独立验收后，通过关联 Issue 的 PR 审查、合入并同步基线。分工及交付要求见 [AGENTS.md](../AGENTS.md) 和[协作与交付流程](development-workflow.md)。

```bash
pnpm dev
pnpm test
pnpm test:e2e
pnpm exec tsc --noEmit
pnpm lint
pnpm build
pnpm test:desktop
```

`pnpm dev` 仅供开发与自动化测试：`src-tauri/tauri.conf.json` 的 `beforeDevCommand`/`devUrl` 和 `playwright.config.ts` 的 `webServer` 都依赖它，它不是给用户访问的产品形态。Playwright 用无头浏览器驱动 UI 做回归，这是测试设施而非预览入口；第一次运行需 `pnpm exec playwright install chromium`。自动化使用合成数据和被拦截的 HTTP，不代表微博真实服务及操作系统通知已验证；测试证据和缺口以 `docs/testing/acceptance-report.md` 为准。

## 阅读入口

- 对标微博原版时，按[桌面功能的官方基准](development-workflow.md#桌面功能的官方基准)选取验收条件。[动图实测对照表](testing/2026-12-09-animated-media.md)按发送来源列出了气泡、预览、保存和粘贴的差别。
- 本机群提醒规则、微博账号通知设置，以及 Android 与桌面接口的实测结果见[群消息提醒与特别关注](group-notifications.md)。
- `docs/adr/0001-conversation-consistency.md`：历史需求、根因、边界、不变量、取舍。
- `docs/adr/0002-desktop-runtime.md`：独立桌面运行时决策及发布门槛。
- `docs/adr/0003-agent-consumption.md`：面向 Agent 的只读 CLI、SQLite 读穿存储、ACP 侧边栏与桌面鉴权的原始决策。
- `docs/testing/e2e-acceptance.md`：P0/P1 Given/When/Then 测试规范。
- `docs/testing/task-breakdown.md`：Astro/Gemini 分工、接口合同。
- `docs/testing/gemini-*-report.md`：前一轮历史实现记录，不是当前桌面验收依据。
- `docs/retrospective-2026-09-05.md`：重新核验的需求、事故链与工程约束。
- `docs/testing/desktop-acceptance.md`：桌面产物、生命周期、安全与真实上游验收规范。

## 明确限制

- 微博 WebIM 是非公开集成，协议或登录态可能变化。最新页轮询不是持久消息队列：离线/消息爆发超过一页时，不能保证无遗漏，需要历史追赶。
- 撤回缓存只保存本机实际捕获的内容，隔离账号与会话；不是不可篡改数据库。没有捕获过的正文不能恢复。
- 当前免打扰为客户端设置，不保证同步远端微博设置；系统通知还受 WebView 与操作系统权限约束。
- `pnpm build` 只构建 Next；`pnpm tauri:build` 才生成桌面完整产物。不要手工改包内入口脚本冒充新版本；运行时修订和取舍见 ADR-0002。
