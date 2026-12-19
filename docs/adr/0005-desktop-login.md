# ADR-0005：桌面内嵌登录，以及只保留桌面入口

- 日期：2026-09-07
- 状态：接受；S-45 续作；S-35 修正认证完成条件（2026-09-17）；S-95 以持久 Cookie Jar 替代临时存储并加入会话续期（2026-10-02）
- 背景：ADR-0002 记着「当前手工配置；Keychain 与登录 UI 未实现」。用户实际遇到的是 `Weibo session cookie is not configured`：浏览器里已经登录，但那份登录态取不出来。

## 已核实的根因

浏览器里的 `127.0.0.1` 页面**永远**读不到 `weibo.com` 的 Cookie，这是同源策略，不是缺陷。关键的 `SUB` / `SUBP` 还是 HttpOnly，`document.cookie` 也读不到。所以只要入口是浏览器，就只剩「用户自己去 DevTools 抄一遍请求头」这一条路 —— 这既不是产品，也解释了为什么这个缺口一直挂着。

Tauri 里我们是宿主原生进程，读的是 WebView 自己的 Cookie 存储，不受同源限制。**能力差别在宿主，不在框架偏好**，这是下面所有决策的前提。

## 决策

### 一、只保留桌面入口

浏览器不再是使用本应用的方式。`pnpm start` 删除（它同时还是坏的：`next.config.ts` 设了 `output: "standalone"`，`next start` 会打印 "does not work with output: standalone"）。README 里「本地运行 → 浏览器打开 127.0.0.1:3000」整节删除，手工配置 Cookie 的说明一并删除。

**保留**（删掉才是错的）：`pnpm dev` 是 `tauri.conf.json` 的 `beforeDevCommand`/`devUrl` 与 Playwright `webServer` 的依赖；整套 e2e 用无头浏览器驱动应用，那是回归测试基础设施，不是面向用户的预览；`WEIBO_COOKIE` / `WEIBO_SESSION_FILE` 是 Rust 与 Node 之间的接口，也是测试的注入缝，只是不再作为用户登录路径出现在文档里。

### 二、在真实微博页面上登录，不碰登录协议

点「登录微博」→ 开一个**独立** WebviewWindow 指向 `https://passport.weibo.com/sso/signin` → 用户在微博自己的页面上完成登录（密码、扫码、短信都行）→ 收集候选 Cookie → 只读 contacts 接口确认有效 → 保存并关闭窗口。

不复刻 `login.sina.com.cn/sso/*` 的扫码流程：那些是未公开端点，微博改版即失效，而官方登录页本身就支持扫码，走 WebView 白拿。

### 三、Cookie 用 `cookies()` 收集，不用 `cookies_for_url`

这是本轮唯一一个「按直觉写就会错」的地方，实测确认：

```
加载 weibo.com 后
cookies()                                 → 11 条（含 HttpOnly）
cookies_for_url("https://weibo.com/")     → 4 条
cookies_for_url("https://api.weibo.com/") → 0 条   ← 我们请求的正是这个域
```

`cookies_for_url` 做的是**域名字符串精确相等**，没有父域/子域逻辑（`wry` 0.55 `wkwebview/mod.rs`）。我们的服务打的是 `api.weibo.com`，用它会拿到空 Cookie —— UI 显示「登录成功」，随后全部请求 401，而且**没有任何一处会报错**。

因此：取 `cookies()` 全量，自己做后缀匹配（`weibo.com` / `sina.com.cn`）。域名字符串两种形态都要处理：WKWebView 归一化成 `weibo.com`，Chromium 系保留前导点 `.weibo.com`。有效会话同时横跨这两个站点 —— 实测一次真实登录态里 `SUB`/`SUBP` 在 `.weibo.com` 和 `.sina.com.cn` 下各有一份。

### 四、先验证候选凭证，再写文件生效

S-35 修正：非空 `SUB` 只表示存在候选凭证，**不能表示认证成功**。旧实现和单测共享了这个错误假设，导致残留的失效 Cookie 使窗口直接关闭。

S-95 修正：交互登录不再使用 `.incognito(true)`，而是在**全新的**持久 WebKit data store（`data_store_identifier`，随机 v4 UUID，要求 macOS 14+）里打开微博登录页。隔离性不变：每次交互登录都是一个从未用过的 store，旧账号的 Cookie 不可能混入；而这个 store 在登录成功后成为该会话的 Cookie Jar（§七）。

原生宿主调用与服务端一致的只读 contacts 接口：HTTP 200、无业务错误且存在 contacts 数组才算接受；401、跳转和业务错误判为拒绝，403 判为暂不可用（微博也用它做限流/风控，过期凭证实际是 HTTP 200 + `21301`）。接受后再只读请求 `https://weibo.com/`，从页面 `window.$CONFIG.user.idstr` 取本人 UID —— contacts 接口不返回调用者 UID；取不到视为暂不可用，被重定向视为拒绝。只有拿到 UID 才保存。不会跟随重定向，凭证不会发送给跳转目标；单次请求 8 秒、整个流程 5 分钟上限，响应体限 1 MiB。拒绝或网络异常保留窗口，标题给出状态；同一候选每 5 秒重试，新候选立即验证。校验期间 Cookie 改变则重新校验。

同时只允许一次登录；窗口关闭和退出会取消待完成验证。会话提交与退出在同一互斥锁下检查尝试编号，旧结果不能恢复已退出的会话，也不能覆盖新尝试。前端在凭证变更后取消旧请求并清理显示状态，再加载新账号；退出不等待网络即可清空界面。



`runtime.rs` 已经把 `WEIBO_SESSION_FILE` 指向应用数据目录的 `weibo-session.json`，而服务端**每个请求都重读**它。Rust 原子写入该文件（同目录临时文件 + rename，权限 0600、目录 0700），内容为 `{ cookie, uid, store }`：API 用的 Cookie 头、本人 UID、Cookie Jar 的 store 标识。Node 只读 `cookie` 与 `uid`；缺 `uid` 的文件不算会话（需重新登录一次），不猜测身份。续期重写该文件，Node 无需重启。

### 五、IPC 只开一条最窄的缝

主窗口加载的是 `http://127.0.0.1:43183`（开发态 `http://localhost:3000`），对 Tauri 而言是**远程 origin**，默认拒绝 IPC。要让页面上的按钮调起登录，必须在 capability 里显式列出这两个本地 origin。

这是对 ADR-0002「不向外站开放 Tauri IPC 权限」的一次收窄放宽，代价明确记在这里：授权范围仅限我们自己的 loopback 服务、仅限 `main` 窗口、仅限 `start_weibo_login` / `renew_weibo_session` / `weibo_logout` 三个命令。**登录与续期窗口（`weibo-login-*` / `weibo-renew-*`）不获得任何 capability**，微博页面因此拿不到任何 Tauri 命令；它的 `on_navigation` 另外只放行 `weibo.com` / `sina.com.cn` / `sina.cn`，防止被导去别处。

### 六、登出删凭证与 Cookie Jar

取消正在进行的登录或续期，删除会话文件，再删除该会话的 data store（窗口关闭期间 WebKit 拒绝删除，短暂重试；仍失败则下次启动清理）。隔离不依赖删除成功：会话文件一删，就没有任何路径会再用那个 store，下次登录一定是新 store。本地历史不删；它按 UID 命名（ADR-0003），同一账号重新登录后自动接续。要「彻底清除」需要另做一个显式入口。

### 七、会话续期：Cookie Jar 是唯一事实来源（S-95）

**根因**：微博网页会话约 7 天过期（`SUBP` 有效期 7 天，实测会话寿命一致）。网页端长期免登录靠的是 `login.sina.com.cn` 下 30 天滑动的 `ALC`：`weibo.com` 会话失效时 302 到 `login.sina.com.cn/sso/login.php?gateway=1`，凭 `ALC` 静默签发 ticket，再经 `passport.weibo.com/sso/crossdomain` 写回新的 `SUB`/`SUBP`，同时轮换 `ALC`（**一次性**：用过即作废并签发新值）。旧实现把 Jar 压成一行 header 后丢弃 Jar（临时存储），域、过期时间和 `ALC` 全丢，因此永远无法续期。

**模型**：这是 refresh token rotation（`ALC` ≈ 一次性、滑动的 refresh token，`SUB` ≈ access token）。刷新协议是微博私有的一串重定向与 Set-Cookie，唯一能完整、原子执行它的是浏览器引擎，所以交给 WebKit：

- 持久 data store 是会话的唯一事实来源；会话文件只是从它派生的缓存。
- **登录与续期是同一个操作**：在该 store 里加载 `https://weibo.com/`，复用同一套候选→验证→提交流程（`login_flow::run`）。`ALC` 有效则 WebKit 自行完成 SSO，拿到新 Cookie 验证后重写会话文件；若导航到 `passport.weibo.com` 的 `/sso/signin` 或 `/visitor`（实测空 Jar 0.6 秒内到达），说明只有用户能继续，静默尝试以 `login_required` 结束。
- 交互登录先做 15 秒静默尝试（可续期就不打扰用户），否则在新 store 中显示登录页；成功后删除旧 store。
- 触发：启动 15 秒后及之后每 30 分钟检查一次，会话文件 12 小时未重写就后台静默续期，失败后 2 小时内不重试（用墙钟时间，Mac 睡眠不推迟检查）；前端遇到 `SESSION_EXPIRED`（含本地历史掩盖的过期）先调用 `renew_weibo_session`，成功则重读，失败才显示「登录已过期」，60 秒内不重复续期。
- 单写者：续期、登录、退出共用同一个尝试锁；同一时刻只有一个窗口操作该 store，`ALC` 轮换由 WebKit 原子持久化，不存在「用了旧值却没存新值」的窗口期。
- 启动时（主窗口已创建之后；WebKit 在其 run loop 建立前删除 store 会崩溃）清理会话文件未引用的 store。

## 替代方案与代价

- **应用内粘贴 Cookie 面板**：半天能上线，Web/桌面通吃。但仍要用户去 DevTools 抄请求头，不是产品；用户明确要求删掉 Web 入口后它也失去了存在理由。拒绝。
- **服务端驱动扫码登录**：体验最好，但绑死在未公开的 sso 端点上，且当时没有可反复登录的账号来验证，只能盲写。拒绝。
- **直接读本机浏览器 Cookie 库**（Chrome SQLite + Keychain / Safari binarycookies）：一键但要翻用户全部凭证库、要 Keychain 授权、格式随版本变。一个只读客户端不该有这个边界。拒绝。
- **接 Keychain 存凭证**：ADR-0002 的既有待办。与登录耦合会放大本轮改动面，单独一轮再做；现阶段继续用 0600 文件。

## 验证

- `pnpm test:login`：Rust 登录状态机、HTTP 假服务、提交/退出互斥与前端 IPC/旧响应丢弃测试。验证失败不保存、旧 Cookie 不成功、断网后恢复、校验中取消、保存/退出失败、重复点击、切换账号。
- `pnpm test:login --native`：再运行真实 Tauri/WKWebView 探针，调用生产窗口工厂，写入合成 Cookie，检查不同 store 之间隔离、同一 store 跨窗口保留（续期依赖）、删除后为空（退出依赖）。使用独立应用标识，不读取正式 App 的 Cookie；唯一的上游请求是 `weibo.com/robots.txt`，因为重新打开的 store 要在网络会话启动后才加载已持久化的 Cookie。
- 浏览器 AUTH-01/02 只验证提示与入口，不能替代原生认证验证。
- 发布还需记录正式 bundle 的人工「完成微博认证→联系人请求恢复」「会话过期→静默续期→联系人不中断、历史不分裂」以及「`ALC` 失效→提示重新登录」验证。扫码/短信需要账号所有者参与；未执行时明确标记为待验收，不能用自动化通过替代。
- `desktop.log` 追加 `event=weibo_login`，包含时间、尝试编号、模式（interactive/silent）和阶段（waiting/checking/rejected/unavailable/verified_and_saved/cancelled/timeout/login_required/失败代码/logged_out），不含 Cookie、请求/响应体或账号标识。当前运行时轮换保留本次和上一次启动日志。
