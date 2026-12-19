# 桌面交付验收规范

原生操作前按[桌面验收的输入边界](../development-workflow.md#桌面验收的输入边界)核对本次输入方式及授权范围。

每次发布记录：Git revision/dirty、Next build ID、bundle 哈希、CPU 架构、实际启动路径/进程、端口、日期、执行命令与退出码。不保存会话 Cookie 或真实消息正文。旧 Web 报告不是本规范通过记录。

| ID | Given / When | Then（必须断言） | 验证层 |
| --- | --- | --- | --- |
| PKG-01 | 无 out，运行 `pnpm tauri:build` | 自动生成新 standalone/static/public/Node；包内清单与健康检查 build ID 一致 | 构建/产物 |
| PKG-02 | 将 bundle 拷到其他目录，PATH 无 Node/pnpm | 仍能提供首页、JS、动态 API，不读取源码目录 | `pnpm test:desktop` 搬移随包 runtime |
| PKG-03 | 关闭 3000、终端和工具后打开 App | 原生窗口显示本版 UI；自身 Node 只监听 loopback43183 | 原生冷启动 |
| PKG-04 | 端口43183被陌生进程占用 | 失败，不导航陌生服务、不 kill 陌生进程 | 原生负例 |
| PKG-05 | 正常退出、异常终止父进程 | 本次 Node 被回收；重启正常；无孤儿监听 | 原生生命周期 |
| SEC-02 | Host 为 `127.0.0.1:<port>` / `localhost:<port>`、伪 Host（如 `example.com`）、无 cookie、跨站 Origin 的 read POST | 允许列表内的 Host 直接 200（健康检查、根路径、静态资源均无需 token 或 cookie）；伪 Host 返回 403，阻断 DNS rebinding；跨站 Origin 不再被拒，请求进入会话与参数校验（ADR-0003 D2：服务只绑定 loopback，对本机进程与浏览器开放，Host 允许列表不是鉴权） | 随包生产 API |
| AUTH-02 | 干净应用数据目录/失效 Cookie | 明确错误，无兜底聊天；在 App 内完成「登录微博」写入会话后恢复，不依赖手工放置凭据文件 | 随包 API/真实上游 |
| APP-READ | 已有未读>0的真实群/私信，原生窗口打开并渲染 | 自动 POST 对应会话，业务成功后 UI及重新查询 contacts均为0；失败保留未读 | 原生 UI+真实上游 |
| APP-ISO | 原生窗口A/B/A快速切换，两群及DM各有独立内容 | 切换即清旧内容，响应归属一致，历史/poll迟到不能串台 | 原生 UI；补充 mock竞态 |
| APP-LIVE | 活动会话出现真实后续消息 | 无手动刷新，poll后出现一次且位于末尾 | 原生 UI+真实上游 |
| APP-MEDIA | 原生打开真实图片、加载历史 | 图片可见且可缩放/拖动，历史游标不污染另一会话 | 原生 UI+真实上游 |
| APP-PERSIST | 修改静音/已有归档，退出重开 | 相同账号/会话设置与缓存保留；账号变化隔离 | 原生 UI |
| APP-NOTIFY | 打包应用运行中，收到未静音、非免打扰的真实新消息 | 系统通知中心出现横幅且标题为联系人名；「系统设置 → 通知」中存在 Weibo IM；设置页权限徽标为「系统管理」且「发送测试通知」回显成功而非 `发送失败：…`；开启全局免打扰后同一条消息不再产生横幅，应用内 toast 仍在 | 原生 UI + 真实上游 |
| PKG-06 | 扫描 bundle和打包清单 | 无 .local/.env/Cookie/真实历史抓包/开发机绝对源码路径依赖 | 构建扫描 |
| PKG-07 | `pnpm desktop:prepare` 后搬移 runtime，PATH 无 Node | `runtime/cli/cli.cjs` 与 `runtime/cli/weibo-im` 存在、可执行且在清单内；shim 内容与 ADR-0003 一致；随包 Node 跑 `cli.cjs --help` 退出 0；直接执行 shim 输出相同（`../node` 相对查找在搬移后成立） | `pnpm test:desktop` |
| PKG-08 | 挂载 DMG，搬移 runtime | 没有适配器目录、Claude 或 Codex 软件包和原生程序；软链接均可在包内解析 | 构建扫描及 `pnpm test:desktop` |
| PKG-09 | 启动 launcher | 服务的 `WEIBO_IM_CLI_DIR` 指向随包的 `cli` | `pnpm test:desktop` |
| APP-AGENT | 打开侧栏设置并接入本地 ACP stdio 程序 | 能选择已连接的 Agent、发起提问并看到回复 | 原生 UI |

### 登录质量门禁（S-35）

每次修改登录/会话生命周期，先执行 `pnpm test:login`；macOS 桌面验收另执行 `pnpm test:login --native`。另运行 `pnpm exec playwright test tests/e2e/weibo-im-p0.spec.ts --grep 'AUTH-0|UX-02'` 覆盖无缓存、有缓存及网络失败的界面分支。浏览器测试不能替代原生窗口验证。

| ID | 场景 | 必须证明 |
| --- | --- | --- |
| LOGIN-CACHED-AUTH | 上游 HTTP 200 / error_code=21301，有或无本地历史 | 均归类登录失效；有历史继续显示内容并提供登录按钮，不能提示断网；浏览器 AUTH-03 覆盖恢复闭环 |
| LOGIN-STALE | 非空 SUB 被上游拒绝 | 不保存、不报告成功，窗口等待重新认证 |
| LOGIN-RECOVER | 校验超时/断网后恢复 | 同一窗口自动重试，验证有效后才保存 |
| LOGIN-CANCEL | 校验期间关闭/退出/开始新尝试 | 迟到成功不能写回或清除新尝试 |
| LOGIN-STORAGE | 保存失败或退出删除失败 | 返回明确失败，不伪报成功 |
| LOGIN-ISOLATION | 两个原生窗口持有不同合成 SUB，再开第三个 | Cookie 互不污染，新窗口无旧凭证 |
| LOGIN-ACCOUNT | 退出或切换账号时有旧请求未返回 | 立即清空旧显示，旧响应不能恢复它 |
| LOGIN-LIVE | 实际交付 bundle 上完成首次登录及过期后重登 | 记录构建身份、日期、联系人请求恢复；需真实账号，未测单独列出 |


桌面测试将 runtime 搬移到系统临时目录，避免从仓库的 node_modules 解析依赖。签名前复制 standalone 的相对软链接并逐条验证清单。

桌面包的 `runtime/acp` 只包含两个 JavaScript 协议适配器及许可证。搬移后用随包 Node 检查两者的版本；本机有对应 CLI 时，再检查侧栏发现与握手。

Chromium/WebKit 场景使用生产 bundle 的实际 JS，并 mock 微博 API：证明该产物包含已读/切换/poll 代码，但不是在 Tauri 窗口点击，也不是上游真数据证据。运行命令支持 `DESKTOP_RUNTIME_DIR` 指向 `.app/Contents/Resources/runtime`，最终验收必须再从实际 bundle 运行一次。

APP-NOTIFY 只能在打包应用里验收。`tauri dev` 下的通知以终端身份投递，既可能被系统设置里 Terminal 的通知开关拦下，也会挂在 Terminal 名下，因此既不能用来判定功能可用，也不能用来判定失败。Windows 的 toast 另有一条硬前提——应用必须处于已安装状态（开始菜单快捷方式携带 AppUserModelID），未安装时要么不显示，要么显示成 PowerShell 的名字与图标；在 Windows 安装版上应发送测试通知，并在对应应用名下核对系统通知历史。Windows 实测结果见[Windows 验收记录](windows-acceptance.md)。

macOS 原生 UI 自动化依赖辅助功能授权。本机权限不具备时不得绕过；保留人工 APP-* 验收项，并说明已执行的原生启动/网络/生命周期范围。无真实新消息或正数未读时，相应项目记未测，不制造消息或谎称通过。
