# S-47 架构与性能优化验收报告

日期：2026-09-08。起点为 S-46 审查使用的 `c01da0c1`，性能整改验收版本为
`3702582`，开发窗口串站修复版本为 `e59d5ef`，头像周期刷新修复版本为
`e7eb2d2`。测试机为 macOS arm64；以下数字均来自本轮实际执行，不把静态推断写成收益。

## 已落地的边界

| S-46 风险 | 本轮处理 |
| --- | --- |
| 长历史全量渲染和跨会话常驻 | 正文采用最多 240 行、按消息 ID 锚定的显示窗口；保留翻页、搜索跳转、未读分界和回到最新消息；客户端会话视图采用 8 项 LRU。小于窗口上限的会话始终显示完整语料，轮询新消息不会被旧锚点藏住。 |
| 无变化轮询制造新数组和整页更新 | `mergeMessages` 在无语义变化时保留消息数组及对象引用；同 ID 正文修订和撤回仍更新对应对象。轮询只在消息、错误或上游可达性实际变化时发布状态。 |
| 输入路径扫描和高命中结果膨胀 | 搜索输入延迟 50ms、结果最多 100 项，正文规范化文本按消息对象缓存；搜索和正文共享受控显示窗口，并保留继续向旧历史扩展的语义。 |
| Agent 逐事件刷新整份 transcript | 实时事件仍逐条、按序归并，但 UI 发布按 16ms 合并；结束、错误和取消立即 flush。历史分组与行组件 memo 化，Agent 面板、Transcript 和 Markdown 在首次展开后才加载。 |
| 图片节点和代理内存无总预算 | 消息图使用 lazy loading、异步解码、低 fetch priority 和比例占位。代理按流中止超过 20MiB 的响应；缓存同时限制 200 项/64MiB，最大并发 8，并对同凭证域的同 URL 在途请求去重。 |
| ACP 日志/慢 SSE 消费者只按条数限制 | 事件日志改为 20,000 条/16MiB 双预算的环形结构；每个 SSE 订阅队列限制为 1MiB，超限以明确的 `SSE_BACKPRESSURE` 断开并允许按保留窗口重连。 |
| 同步 SQLite 子串搜索阻塞服务事件循环 | 新增可复现的 10万/100万行基准。文件数据库搜索移到专用 worker thread；内存数据库保留同步路径供确定性测试使用。查询语义、排序和中文子串行为不变。 |
| 上游字段别名和复杂职责跨层扩散 | sender id/name/avatar 别名统一在领域层解释，UI/CLI 不再各自猜测；ESLint 增加领域层导入限制；ACP 回放预算与环形日志抽到独立模块。 |
| 后台轮询、首屏依赖和拖拽写盘 | 前台/后台消息轮询为 4s/30s，联系人刷新为 12s/60s，恢复前台立即刷新；面板尺寸只在布局变更完成后持久化。 |

## 可重复性能基线

`PERF-01` 在 Next dev + Chromium 下装载 10,000 条消息及 400 个图片来源。本轮完整套件中的一次结果：

- 初始正文挂载严格等于 240 行；跳到稀有旧命中后为 163 行，DOM 不随 10,000 条语料线性增长。
- 400 个图片来源中只有 13 个进入代理请求，证明离屏图片没有一次性加载。
- 导航就绪 609ms；稀有旧消息搜索墙钟 141ms，其中包含 50ms 输入延迟。
- 观测到的长任务为 114ms 和 90ms。这个 dev-mode 单次样本用于防回归，不冒充生产 p95；后续仍应在更多机器上校准 100ms 输入目标和 50ms 长任务目标。

SQLite 基准在已同时运行打包 App 与 `astro` 的机器负载下执行 20 次热样本：

| 数据量 | 跨 100 个会话搜索 p50/p95 | 单会话搜索 p50/p95 |
| --- | --- | --- |
| 100,000 | 97.37 / 148.16ms | 1.07 / 1.45ms |
| 1,000,000 | 1257.08 / 2036.42ms | 11.82 / 13.49ms |

`EXPLAIN QUERY PLAN` 显示跨会话 `%substring%` 仍需扫描账号范围并用临时 B-tree 排序。专用 worker 的收益是隔离 Node API/SSE 事件循环，不是声称 SQL 本身已加速；若要继续优化跨会话延迟，需要先设计不破坏中文子串和撤回存档语义的索引契约。

## 自动化与原生验证

| 命令 | 结果 |
| --- | --- |
| `pnpm lint` | 通过，无 error |
| `pnpm exec tsc --noEmit` | 通过 |
| `pnpm test` | 26 个文件，339/339 通过 |
| `pnpm test:e2e` | 40 通过，1 个显式截图用例跳过 |
| `cargo test --manifest-path src-tauri/Cargo.toml` | Rust 19/19 通过（含配置 URL 与缺失配置回归） |
| `pnpm tauri:build` | release App 构建完成，8,257 个 payload 条目校验通过 |
| `codesign --verify --deep --strict` | 本地 ad-hoc bundle seal 通过 |
| `pnpm test:desktop` | 11/11 通过，包括 Chromium 与 WebKit 对生产资源的切会话、已读及后续轮询 |

生成的 `Weibo IM.app` 约 721MiB，位于
`src-tauri/target/release/bundle/macos/Weibo IM.app`。这是本地 ad-hoc 签名产物，不是 Developer ID 公证包。

另启动了真正的 Tauri/WebKit 开发窗口：`target/debug/weibo-im` 有 1 个原生窗口，空闲快照 RSS 为 68,544KiB；配套 Next dev 进程 RSS 为 85,088KiB。这是进程存在性和启动资源快照，不代替持续滚动/堆内存曲线。

## 双实例交接

- 现有 `/Applications/Weibo IM.app` 保持运行，服务仍在 `127.0.0.1:43183`，健康信息为 revision `c01da0c1`；本轮未覆盖或重启它。
- `astro` 是独立 Tauri/WebKit 窗口，服务在 `127.0.0.1:3108`，`/api/desktop/health` 返回 `buildId: astro`。端口 3000 已被另一个工作区占用，因此没有抢占该服务。
- `astro` 由 launchd label `ai.multica.weibo-im.astro.s47` 托管；stdout/stderr 和当前 launcher PID 记录在 `.local/astro.*`。停止命令为 `launchctl remove ai.multica.weibo-im.astro.s47`。

### 登录态共享

稳定版和 `astro` 最初没有读取同一个登录态：打包 App 使用
`~/Library/Application Support/com.someblue.weibo-im/weibo-session.json`，而 Next dev 在未配置时回退到仓库的 `.local/weibo-session.json`。这也导致开发窗口的 Tauri 登录命令写入前者、Next API 却读取后者。

`astro` 的托管环境现已通过 `WEIBO_SESSION_FILE` 直接指向稳定版的会话文件；没有复制 Cookie，也没有在日志或报告中输出凭证。该文件权限保持为 `0600`。两个实例的 `/api/weibo/contacts` 均已返回 HTTP 200，`astro` 的轮询和头像请求也正常，证明共享会话已被实际的 Tauri 开发窗口使用。

登录凭证现在共享，但聊天历史与其他本地数据目录仍然隔离。任一版本重新登录后，另一版本会在下一次请求时读取新凭证；任一版本退出登录会删除共享文件，从而同时让两个版本退出。这是共享单一凭证文件的预期联动。

### 开发窗口串站更正

第一轮验收只确认了 3108 服务健康和 Tauri 窗口存在，没有确认 WebView 的真实导航地址，这是验收缺口。`src-tauri/src/lib.rs` 当时在 debug 分支硬编码 `http://localhost:3000`，因此窗口实际显示了占用 3000 的 Chatexp，尽管 weibo-im 已在 3108 正常运行。

`e59d5ef` 改为从 Tauri 合并后的 `build.devUrl` 读取主窗口地址，缺少配置时明确失败，不再猜测本地端口；同时只为受支持的 3108 开发 origin 增加登录 IPC 权限。重启后的原生窗口已使 3108 服务收到 `GET /`、`GET /api/desktop/health` 和 `GET /api/weibo/contacts`。对比探针确认：3000 响应只含 Chatexp，3108 与 43183 响应均为 weibo-im；`astro` 健康信息仍为 `buildId: astro`。随后重新执行 Tauri release 构建、8,257 项 payload 校验和 ad-hoc 签名，均通过。

### 头像周期闪烁与 DevTools 复验

联系人接口每 12 秒刷新一次。真实响应对比显示 42 个联系人中有 40 个头像 URL 每轮都会更换 `KID`、`Expires`、`ssig`，但移除这三个 CDN 签名参数后 42/42 的地址完全相同；实测同一图片的无签名公共 CDN 地址仍返回相同 JPEG。客户端此前把完整签名 URL 放进 `/api/avatar`，既改变 `<img src>`、重置 Base UI 图片状态，也让代理缓存每轮失效。与此同时，联系人控制器无论数据是否变化都会创建全新对象并发布快照，使会话列表和消息列表跟着重复渲染。

`e7eb2d2` 在领域边界仅对 `*.sinaimg.cn` 移除这三个易变参数，保留其他主机与稳定查询参数；代理缓存使用同一个规范化键。联系人刷新现在复用未变化的对象和整个快照，列表、消息面板、消息行与头像增加了有边界的 memo，只有实际变化的行才更新。

此外，`astro` 原先把持续增长的 Next stdout 写在仓库 `.local` 中，Turbopack 会把日志写入识别为开发文件变化，形成请求与 Fast Refresh 的反馈环。托管日志现已移到 `~/Library/Logs/Weibo IM/`，测试实例不再因自己的请求日志触发热更新。

DevTools/React Profiler 复验跨过一次真实联系人刷新：

| 指标 | 修复前采样 | 修复后稳定采样 |
| --- | ---: | ---: |
| 新增头像资源请求 | 56 | 0 |
| 头像 `load` 事件 | 92 | 0 |
| 头像节点新增 / 移除 | 92 / 91 | 0 / 0 |
| 头像 `src` 变更 | 183 | 0 |
| 保持同一 DOM 头像节点 | 4 / 56 | 58 / 58 |
| 应用组件重复渲染 | 存在整列表与消息行级联 | 0 |
| 稳定窗口 FPS | — | 平均 60、最低 40、低于 30 的掉帧 0 |

Chrome Performance trace 中 50ms 以上任务由 5 个降为 1 个，脚本 `FunctionCall` 累计从 664.3ms 降为 127.0ms；这是开发模式的同机前后对比，不作为生产 p95。独立页面指标为 TTFB 37.8ms、FCP 76ms、LCP 276ms、CLS 0、React hydration 16.7ms；采样未产生用户输入，因此没有 INP 值。除 Next 开发工具覆盖层自身的刷新外，稳定窗口中没有发现新的周期性应用渲染、图片解码或布局抖动。

自动化全部使用合成会话。真实登录态只用于确认两个实例的接口状态和开发窗口请求链路，没有读取或记录响应正文、Cookie 等账号内容。真实账号的长时间后台通知、认证图片和持续内存回落仍属于上线前环境验收，不影响本轮可重复回归与双实例交付。
