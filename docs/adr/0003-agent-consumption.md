# ADR-0003：面向 Agent 的消费能力（只读 CLI、SQLite 读穿存储、ACP 侧边栏、桌面鉴权移除）

> 2026-12-02 修订：以下 D7、D10 的随包适配器和预设权限描述属于首版设计。当前桌面端随包提供只读 CLI，通过 ACP stdio 连接用户本机的程序，权限请求按该 Agent 返回的选项交互。当前打包契约见[桌面验收](../testing/desktop-acceptance.md)。

- 日期：2026-09-05（阶段 0 冻结；独立审查后修订于 2026-09-06）
- 状态：接受（Multica S-38）；本文冻结契约，实现按阶段交付。阶段 1（store 读穿、去鉴权与登录环境捕获、只读 CLI）、阶段 2（ACP 服务与 agent 路由）、阶段 3（侧边栏与随包 CLI/adapter）均已于 2026-09-06 落地
- 修订关系：修订 ADR-0001 的"存档"与"数据真伪"段落（离线历史与撤回原文改由服务端 SQLite 承担）；修订 ADR-0002 的鉴权与子进程环境段落；其余不变

## 背景

S-33 交付的是只读微博私信客户端。S-38 要求把同一份能力开放给 Agent 消费：

1. 提供 CLI，UI 上能看到的内容都能用对等命令查阅；
2. 在页面侧边栏唤起本机 Agent（Claude Code、Codex），通过 ACP（Agent Client Protocol）交互，Agent 自己用 CLI 读取 IM 数据。

调研（2026-09-05）已在本机实测：ACP SDK `@agentclientprotocol/sdk` 1.4.0，协议版本 1；`@agentclientprotocol/claude-agent-acp` 0.74.0 与 `@agentclientprotocol/codex-acp` 1.10.0 均通过 `initialize`、`session/new`、`session/list`、`session/set_config_option`（model / thought_level）、`session/prompt`，以及 prompt 之后的 `session/load` 回放。模型与 effort 是 `session/new` 返回的 `configOptions`，不是独立方法。

## 决策

- **D1 单一上游入口。** 只有 Next 服务进程（Node）访问微博；CLI 与 UI 都只调用本机 loopback HTTP。上游频率控制、请求合并、落库都在 Node 内完成。
- **D2 移除桌面鉴权。** 删除 ADR-0002 的启动 token、`/desktop-start` cookie 交换、健康检查 token 头、`Origin` 校验。服务仍只绑定 `127.0.0.1`；本机任何进程与浏览器页面都可访问，这是用户明确接受的取舍。唯一保留的是 Host 允许列表（`127.0.0.1:<port>`、`localhost:<port>`，其它 Host 返回 403）：它不是鉴权，只用于阻断 DNS rebinding 让外部网页同源读取私信，对 CLI、Agent 与浏览器直接访问没有影响。
- **D3 SQLite 单文件存储。** 使用 Node 内置 `node:sqlite`，不引入原生模块。应用数据目录由环境变量 `WEIBO_IM_DATA_DIR` 给出（Rust / launcher 注入；开发态默认 `<repo>/.local`），数据库默认 `$WEIBO_IM_DATA_DIR/weibo-im.sqlite`，可用 `WEIBO_IM_DB` 覆盖，测试用 `:memory:`。WAL 模式，代码内顺序迁移，`schema_version` 记录版本。允许把 `@types/node` 升到 22.5 以上并在 `package.json` 写入 `engines.node >= 22.5`；`node:sqlite` 以 `node:` 前缀导入，Next 打包按需在 `next.config.ts` 声明为外部模块。ExperimentalWarning 可接受。
- **D4 消息只有一个语义：会话里的历史消息。** 不区分"本地历史"与"远端消息"接口。Node 读穿：本地已覆盖则本地返回，未覆盖则拉取上游、落库后返回。覆盖按连续区间判断（见契约），轮询页与已有区间不重叠时在响应之后异步补拉，最多五页。
- **D5 撤回原文由 store 保留。** 首次捕获且未处于撤回态的正文写入后不再覆盖；首次捕获时已是撤回态的消息没有可恢复正文，不伪造。客户端 localStorage 归档（`src/client/im/archive.ts`）删除，旧数据不迁移。
- **D6 CLI 只读、零依赖、只走 HTTP。** 六个命令：`whoami`、`contacts`、`messages`、`search`、`watch`、`image`。没有写命令。App 未运行时报错退出，不自动拉起服务。
- **D7 ACP 运行时。** 只支持 Claude Code 与 Codex，两个 adapter 作为固定版本依赖随包发布。每个会话一个 adapter 进程，按需拉起，空闲 10 分钟回收。权限为 full access（Claude `bypassPermissions`，Codex `agent-full-access`），`session/request_permission` 自动选择 allow，UI 不弹窗。客户端不声明 `fs` 与 `terminal` 能力。只索引本程序发起的会话；transcript 不落库，历史以 `session/load` 回放为准，Node 为每个存活进程保留内存内事件日志供 SSE 订阅者回放。Agent 工作目录为 `$WEIBO_IM_DATA_DIR/agent`，内含随包 `AGENTS.md`（`CLAUDE.md` 为指向它的软链接）。注入 user message 的上下文只有会话身份。`AGENTS.md` 与 CLI 的 `--help` 文本使用英文，因为它们的读者是 Agent。
- **D8 子进程环境。** Rust 启动时捕获用户登录 shell 的完整环境后透传给 Node，Node 再透传给 adapter；`runtime.rs` 不再 `env_clear()`。捕获方式与覆盖、剔除清单见契约。
- **D9 UI 与传输。** 侧边栏用 SSE（`EventSource`）接收会话事件，发送 prompt 用普通 POST；不引入 WebSocket，因为 Next standalone 没有自定义 server。`next.config.ts` 设 `compress: false`（loopback 不需要压缩，避免流式响应被缓冲）。
- **D10 打包。** 随包 `runtime/` 增加 `cli/` 与 `adapters/`；`adapters/` 是在系统临时目录用 `npm install --omit=dev` 装出的真实 `node_modules` 树（无 pnpm 软链接），含 darwin-arm64 平台二进制，随包 `package-lock.json` 供事后核对，manifest 记录两个 adapter 的版本。体积增大约 520 MB，已接受；清单指纹与凭据扫描逻辑不变。`resources/agent-workspace/**` 通过 `outputFileTracingIncludes` 钉进 standalone 输出，不依赖追踪启发式。
- **D11 交付。** 每阶段一个分支、一个 PR 到 `main`；阶段进度在 S-38 汇报；主 Agent 独立复跑全部检查后合并。

## 契约

### 账号标识

`accountId` 是所有响应的身份字段，也是 store 的命名空间，恒为 `uid:<UID>`，UID 由桌面登录在验证凭证时一并取得并写入会话文件（ADR-0005 §四）；开发与测试经 `WEIBO_COOKIE` + `WEIBO_ACCOUNT_ID` 注入同一对值。身份是账号而不是凭证：S-95 前的 `cookie:<sha256(cookie)>` 命名空间随每次重新登录分裂历史，且会被续期打断；本应用只有一个用户，首个带 UID 的会话会把全部 `cookie:*` 命名空间并入自己的命名空间（消息去重合并、完整区间重算、保留最新联系人快照），此后不再产生。客户端只做字符串比较，不解析前缀。

### 存储

```sql
create table schema_version (version integer not null);

create table contacts (
  account_id        text not null,
  conversation_key  text not null,              -- group:<id> | dm:<id>
  raw_json          text not null,              -- upstream contact record from the latest snapshot
  unread_count      integer not null default 0,
  last_message_id   text,
  last_message_ord  integer,
  position          integer not null default 0, -- index in the upstream snapshot; replays pinned order
  updated_at        integer not null,           -- unix seconds
  primary key (account_id, conversation_key)
);

create table messages (
  account_id        text not null,
  conversation_key  text not null,
  message_id        text not null,              -- identity stays a string (ADR-0001)
  message_ord       integer not null,           -- same value as a 64-bit integer, SQL ordering only
  time              integer not null,           -- unix seconds
  raw_json          text not null,              -- latest upstream record, including system notices
  preserved_text    text,                       -- first non-recalled body; never overwritten
  preserved_image   text,                       -- first non-recalled image url; never overwritten
  is_recalled       integer not null default 0, -- only ever goes from 0 to 1
  first_seen_at     integer not null,
  last_seen_at      integer not null,
  primary key (account_id, conversation_key, message_id)
);
create index messages_by_ord on messages (account_id, conversation_key, message_ord);

create table message_ranges (
  account_id        text not null,
  conversation_key  text not null,
  min_ord           integer not null,           -- inclusive
  max_ord           integer not null,           -- inclusive
  reached_start     integer not null default 0, -- 1: upstream returned a short page below min_ord
  primary key (account_id, conversation_key, min_ord)
);

create table sync_state (
  scope             text primary key,           -- contacts:<accountId> | messages:<accountId>:<key>
  fetched_at        integer not null            -- unix seconds of the last successful LATEST page
);

create table agent_sessions (
  id                text primary key,           -- app-side uuid
  agent_id          text not null,              -- claude | codex
  acp_session_id    text not null,
  title             text,
  cwd               text not null,
  model             text,
  effort            text,
  conversation_key  text,                       -- last injected IM conversation binding
  prompt_count      integer not null default 0,
  created_at        integer not null,
  updated_at        integer not null
);
```

约束：

- `message_ord` 只在 SQL 内比较与排序；JS 侧以 `BigInt` 绑定，读取时启用 `readBigInts`；游标一律使用 `message_id` 文本；超过 int64 的 id 以 `INVALID_PARAMS` 拒绝。
- `sync_state` 保存各作用域最近一次成功同步最新页的时间。历史页与 backfill 都不刷新它。`upstream.fetchedAt` 先读内存时钟 `StoreGlobals.lastFetchMs`，缺失时读取本表，重启后仍能报告上次同步时间。
- 消息的上游 raw 记录（含系统通知）入库，`isSystemNotice` 过滤在读取时做；`raw_json` 每次 upsert 覆盖为最新记录。
- `contacts` 镜像最近一次成功快照中的私聊和群聊。其他联系人类型在生成会话键之前滤除，读取旧快照时也会滤除。快照中消失的行删除，返回顺序按 `position` 保留上游的置顶顺序。`unread_count` 只在 `upstream.status = "ok"` 时可信。
- 联系人快照和对应的 `sync_state` 成功标记使用同一时间戳，在同一事务提交后刷新内存 TTL。上游列表为空或全部联系人被滤除时，同样保存成功标记。刷新失败时保留上次成功时间，下一次读取会重试。
- `DatabaseSync` 连接、single-flight 表与 TTL 时间戳都挂在 `globalThis` 单例上；TTL 时间戳只在进程内存中，重启后首读必走上游，`upstream.fetchedAt` 与之同源。

读穿规则：

```text
messages(key, before?, count)          # before excluded from the window
  latest page (no before):
    refreshed within 2s                -> serve from store
    else fetch upstream latest         -> upsert, merge ranges, serve;
                                          if the new range does not overlap an existing one,
                                          backfill asynchronously after responding, at most 5 pages
  older page (before = message id):
    ord(before) inside a covered range and that range holds >= count rows below it,
    or reached_start = 1               -> serve from store
    else fetch upstream page at before -> upsert (drop the record equal to before), extend range, serve
  response:
    order      = (time, message_ord) ascending (ADR-0001)
    window     = clamped to the covered range holding its newest row, so a page never
                 spans a gap and nextCursor lands on that range's lower bound
    hasMore    = rows exist below the window, or reached_start = 0
    nextCursor = smallest message_id of the raw window, filtered or not
  upstream failure:
    SESSION_MISSING                    -> 401 always
    SESSION_EXPIRED, rows locally      -> 200, upstream = { status: "unreachable", error: { code: "SESSION_EXPIRED" } }
    SESSION_EXPIRED, nothing locally   -> 401
    other errors, rows locally         -> 200, upstream.status = "unreachable" with the error code
    other errors, nothing locally      -> error response as before
contacts():
    refreshed within 3s                -> serve from store
    else fetch upstream                -> commit snapshot and success marker, then serve
    SESSION_MISSING                    -> 401 always
    upstream error, marker or old rows -> 200, upstream.status = "unreachable", with the error code
    upstream error, neither present    -> original error response
```

区间合并：分页拉取按游标锚定，返回页与锚点所在区间相邻即合并；页内 raw 记录数少于请求数视为到达会话起点。同一账号同一会话在 Node 内单飞（single-flight），UI 与 CLI 的并发请求共享一次上游调用。

撤回合并：上游记录被判定为撤回时 `is_recalled` 置 1；`preserved_text` / `preserved_image` 仅当记录未判定为撤回且列为空时写入；读取时 `preserved_*` 非空才覆盖归一化结果，否则保留撤回提示。`search` 只查 `preserved_text`，因此撤回后仍可命中。

`ownUserId` 相关字段（`isSelf`）在读取时按当前配置重新归一化，不随 raw 落库。

### HTTP

所有响应 `Cache-Control: private, no-store`。IM 路由的成功响应新增 `ok: true`；错误响应保持 ADR-0001 形状 `{ ok: false, error: { code, message } }`。成功响应类型见 `src/types/api.ts` 与 `src/types/agent.ts`。

| 路由 | 说明 |
|---|---|
| `GET /api/weibo/contacts` | 读穿会话列表；新增 `ok`、`upstream`，删除 `source` |
| `GET /api/weibo/messages?id&isGroup&maxMid&count` | 读穿历史；参数不变；新增 `ok`、`upstream`，删除 `source` |
| `GET /api/weibo/poll?activeId&isGroup&sinceTime` | 保留给 UI，内部即 latest page 读穿；`sinceTime` 仅校验、不参与过滤 |
| `POST /api/weibo/read` | 保留给 UI；删除 `Origin` 校验 |
| `GET /api/weibo/search?q&key&count` | 本地子串搜索（`LIKE`，只查 `preserved_text`），不访问上游 |
| `GET /api/avatar?url` | 不变 |
| `GET /api/desktop/health` | 不变，去 token；响应不带 `ok` |
| `GET /api/agent/agents?refresh=1` | 探测结果，缓存按 agent id + adapter version |
| `GET /api/agent/sessions` | 本程序发起的会话索引 |
| `POST /api/agent/sessions` | 新建：`{ agentId, model?, effort?, conversationKey? }` |
| `GET /api/agent/sessions/:id` | 索引记录、当前 `configOptions`、`busy` |
| `GET /api/agent/sessions/:id/events` | SSE，见下 |
| `POST /api/agent/sessions/:id/prompt` | `{ text, conversationKey? }` → `{ turnId }`；事件走 SSE |
| `POST /api/agent/sessions/:id/cancel` | `session/cancel`，同时对挂起的 `request_permission` 回 `cancelled` |
| `POST /api/agent/sessions/:id/config` | `{ configId, value }` → 完整 `configOptions`；`value` 为布尔时按 ACP 的 `{ type: "boolean" }` 形式发送 |
| `DELETE /api/agent/sessions/:id` | `session/close` 并删除索引 |

SSE：响应头 `Content-Type: text/event-stream`、`Cache-Control: no-cache, no-transform`、`Connection: keep-alive`。订阅时若进程存活，先发 `replay_start`、内存事件日志、`replay_end`，再接实时流；若进程不在，则拉起进程并 `session/load { sessionId, cwd, mcpServers: [] }`，回放同样包在 `replay_start` / `replay_end` 之间；`prompt_count = 0` 且进程不在时直接发 `session_error { code: "NEVER_PROMPTED" }`。事件（`event:` 名 → `data:` JSON，类型见 `src/types/agent.ts`）：`replay_start`、`replay_end`、`turn_start`、`update`（ACP `session/update` 的 `update` 对象原样透传，附 `turnId`）、`permission`（自动 allow 的记录）、`turn_end`（`stopReason`、`usage` 可为 null）、`session_error`、`ping`（每 15 秒）。fake agent 测试必须断言首个事件在 1 秒内到达。

### 可观测性

上游可达性是唯一会让 App「看起来正常但停止更新」的状态，因此它必须留下痕迹：

- **会话过期的判定以错误码表为准，不看 HTTP 状态码。** 微博对失效会话返回 HTTP 200 + `error_code`，所以 `checkBusinessError` 的认证码集合（21301/21314/21315/21316/21317/21327/21332）是唯一的判据。21301 是实践中最常见的一个；它一度不在表内，导致会话已死却被当作普通业务错误，`SESSION_EXPIRED` 分支和登录提示全部失效（S-52）。新增码只加入该集合，不在别处重复判断。
- **上游可达性变化以 JSON 行写入 stdout**（桌面运行时重定向进 `desktop.log`，见 ADR-0002）。只记录状态跳变：`upstream_down` / `upstream_up` 各记一次，持续失败每 60 秒最多补一条 `upstream_still_down`（携带连续失败次数与已失败时长）。4 秒轮询若逐次记录，一小时约 900 行，真正解释故障的那一行会被淹没。
- **日志不含账号标识、Cookie 与本机路径**：记录通道类型、错误码、时间与连续失败次数，省略会话标识与原始错误文本。
- 纯命中本地存储的读不写日志，也不清除失败计数——它没有提供任何关于上游的证据。

### CLI

单文件 `cli.cjs`，只用 Node 内置模块，随包位于 `runtime/cli/`，附 shim `runtime/cli/weibo-im`（0755，纳入清单）：

```sh
#!/bin/sh
directory=$(dirname "$0")
# The packaged payload puts its own Node one level up; a developer checkout has none.
if [ -x "$directory/../node" ]; then
  exec "$directory/../node" "$directory/cli.cjs" "$@"
fi
exec node "$directory/cli.cjs" "$@"
```

开发态 `pnpm weibo-im`，默认 `--server http://127.0.0.1:3000`。

| 命令 | 说明 |
|---|---|
| `weibo-im whoami` | 服务在线、`accountId`、会话是否有效、`upstream`；复用 health 与 contacts 读穿，不新增路由 |
| `weibo-im contacts [--filter all\|unread\|group\|dm] [--search <q>]` | 会话列表 |
| `weibo-im messages <key> [--count N] [--before <mid>] [--all] [--max-pages N]` | 会话历史，旧到新；下一页用上一页的 `nextCursor` |
| `weibo-im search <q> [--key <key>] [--count N]` | 本地搜索 |
| `weibo-im watch <key> [--interval <sec>]` | NDJSON 增量流，默认 4 秒，最小 2 秒 |
| `weibo-im image <fid\|url> --out <file>` | 经图片代理下载 |

约定：`<key>` 为 `group:<id>` 或 `dm:<id>`；非 TTY 或 `--json` 输出 JSON，TTY 输出表格；`--server <url>` 覆盖发现。发现顺序：`WEIBO_IM_SERVER`，`$WEIBO_IM_DATA_DIR/runtime.json`（macOS 默认 `~/Library/Application Support/com.someblue.weibo-im/runtime.json`）的 `port`，默认 `http://127.0.0.1:43183`；`runtime.json` 可能过期，调用前请求 `/api/desktop/health` 并核对 `service`，不匹配同样视为 App 未运行。退出码：0 成功，1 服务或上游错误，2 参数错误，3 App 未运行，4 会话过期（HTTP 401，或 `upstream.error.code = "SESSION_EXPIRED"`）。`upstream.status = "unreachable"` 但不是会话过期时，正常输出数据，stderr 给出警告，退出码 0。输出里不得出现 Cookie 与服务内部路径。

### ACP 运行时

- adapter：`@agentclientprotocol/claude-agent-acp`、`@agentclientprotocol/codex-acp`，固定版本；Codex 可用 `CODEX_PATH` 指向本机二进制。随包位置由 `WEIBO_IM_ADAPTER_ROOT` 给出（launcher 注入 `<runtime>/adapters`，其下是用 `npm install --omit=dev` 生成的完整 `node_modules` 树，避开 pnpm 软链接，并包含与随包 Node 同架构的平台二进制）；acp 层先查该变量，再回退 `require.resolve`。
- 探测：对每个 adapter 拉起进程做 `initialize`（60 秒超时），记录 `agentInfo`、`agentCapabilities`、`authMethods`；`available = false` 时给出 `reason`。Claude 的 `bypassPermissions` 不在 `availableModes` 中（例如以 root 运行）时同样 `available = false`，不静默降级。
- 新建会话：`session/new { cwd, mcpServers: [] }` → `session/set_config_option` 把 mode 设为 full access（Claude `bypassPermissions`，Codex `agent-full-access`，Codex 同时注入 `INITIAL_AGENT_MODE=agent-full-access`）→ 按请求设置 model / effort → 写索引。`configOptions` 中的分组选项由 Node 展平后下发。
- 权限：`request_permission` 优先选 `allow_always`，否则 `allow_once`，记 `permission` 事件；`session/cancel` 时对挂起的请求回 `{ outcome: { outcome: "cancelled" } }`。
- 历史会话：`prompt_count = 0` 的会话在进程退出（关闭或空闲回收）时删除索引；打开历史会话即拉起进程并 `session/load`，回放通过 SSE 转发；load 失败时发 `session_error`，UI 提供"新建会话"。
- 上下文注入：仅当会话首轮或本次 prompt 的 `conversationKey` 与索引中的绑定不同时，在 user message 前加：

```text
<weibo-im-context conversation="group:123" name="..." kind="group" />
Fetch messages with `weibo-im messages group:123`; see `weibo-im --help`.
```

- 子进程环境：捕获的登录环境 + `PATH=$WEIBO_IM_CLI_DIR:$PATH` + `WEIBO_IM_SERVER` + `WEIBO_IM_DATA_DIR`；Codex 另加 `INITIAL_AGENT_MODE`。`WEIBO_IM_CLI_DIR` 由 launcher 注入并指向 `<runtime>/cli`，开发态回退到 `<cwd>/dist/cli`（需先 `pnpm build:cli`）。子进程环境额外剔除 `WEIBO_COOKIE`、`WEIBO_SESSION_FILE`、`WEIBO_IM_DB`。adapter 的 stdout 只承载 JSON-RPC；stderr 每行先经 `sanitizeErrorMessage` 脱敏再写日志，因此日志与 `session_error` 都不含 Cookie、会话路径或消息正文。
- 事件日志有上限，超出后丢弃最旧事件。订阅者按单调序号而非数组下标推进；被截断追上的订阅者会收到 `session_error { code: "LOG_TRUNCATED" }`，明确告知回放不完整，而不是静默停流。
- 探测会真实 `session/new`，结束时用 `session/delete`（agent 声明 `sessionCapabilities.delete` 时）或 `session/close` 归还，不在 Agent 自己的历史里留下空会话。

### 登录环境捕获（Rust）

- 命令：`$SHELL -ilc 'printf "\0__WEIBO_ENV__\0"; env -0'`，stdin 为 `/dev/null`，10 秒超时；只解析哨兵之后、匹配 `^[A-Za-z_][A-Za-z0-9_]*=` 的记录。交互式 shell 是为了拿到 `.zshrc` 里的 nvm、Homebrew、代理与各家 API key。失败回退 `-lc`，再失败回退固定 `PATH=/usr/local/bin:/usr/bin:/bin:/opt/homebrew/bin`。
- 传给 Node 服务时强制覆盖：`NODE_ENV=production`、`HOSTNAME=127.0.0.1`、`PORT`、`WEIBO_SESSION_FILE`、`WEIBO_DESKTOP_PARENT_PID`、`WEIBO_IM_DATA_DIR`、`WEIBO_IM_ADAPTER_ROOT`；强制剔除：`NODE_OPTIONS`、`NODE_PATH`、`WEIBO_COOKIE`、`WEIBO_IM_DB`。捕获到的环境不写入日志与清单。

## 结构与所有权

```text
src/server/store/            node:sqlite 连接、迁移、contacts/messages/ranges/agent_sessions 访问
src/server/im/               读穿服务：单飞、TTL、区间合并、异步补拉、撤回合并、账号标识
src/server/acp/              adapter 注册、探测、进程管理、会话、事件日志、SSE 广播、上下文注入
src/server/weibo/            协议与归一化不变；errors.ts 拆为错误类型与 HTTP 映射
src/proxy.ts                 只保留 Host 允许列表
src/app/api/weibo/           读穿路由 + search
src/app/api/agent/           agent 路由与 SSE
src/client/agent/            侧边栏 transport 与 controller
src/components/agent/        侧边栏 UI
src/cli/                     CLI 源码，esbuild 打包为 runtime/cli/cli.cjs
resources/agent-workspace/   AGENTS.md 模板（英文）
.claude/agents/              子 agent 定义（team leader 调度）
```

## 验证

- 单元：store（迁移、区间合并、撤回保留、`BigInt` 边界）、im（读穿、失败路径、会话过期分支）、acp（对 `tests/fixtures/fake-acp-agent.mjs` 的握手、会话、回放、自动 allow、事件日志回放）、cli（对 mock server 的契约与退出码）。
- 路由：`tests/route-integration.test.ts` 扩展 `ok` / `upstream` 与 search、agent 路由。
- 阶段 1 必须一并改动的既有测试与夹具（按所有权）：store-engineer 负责 `src/client/im/transport.ts` 的 `source` 断言、`tests/fixtures/synthetic-data.ts`、`tests/controller.test.ts`、`tests/astro-contracts.test.ts` 的响应形状、`tests/e2e/helpers/mock-network.ts` 与 `tests/e2e/weibo-im-p0.spec.ts` 中发出 `source` 的夹具；desktop-engineer 负责 `tests/astro-contracts.test.ts` 的跨站 `Origin` 用例、`tests/desktop-runtime.test.mjs`、`docs/testing/desktop-acceptance.md` 的 SEC-02。
- 浏览器：Playwright 用 fake agent 验收侧边栏。
- 桌面：`pnpm tauri:build` 安装到应用程序目录后做真实上游与真实 Agent 验收，探针脚本纳入 `docs/testing`。
- 分层证据口径沿用 `docs/retrospective-2026-09-05.md`。

## 替代方案与代价

- CLI 独立进程直连微博：不依赖 App，但绕过 Node 的频控与落库，两套上游访问；拒绝。
- MCP server 暴露 IM 工具：与 Agent 无关、权限最小，但多一套进程与协议；用户选择让 Agent 直接跑 CLI；不做。
- 保留 token 或 `Origin` 校验：与"本机开放"目标冲突；用户明确不保留。Host 允许列表保留，理由见 D2。
- transcript 落库：可离线查看，但与 Agent 侧历史双源；用户选择以 ACP 回放为准，代价是打开历史会话需要拉起进程。
- 按单条消息判断本地命中：实现简单，但会把不连续的历史当成连续返回；采用区间覆盖。
- 同步补拉：响应最坏可达数十秒；改为异步补拉，未补上的空洞由 older page 的覆盖判断自然触发上游拉取。

## 阶段与团队

| 阶段 | 内容 | 子 agent（model / effort） |
|---|---|---|
| 0 | 本 ADR、共享类型、agent 定义、AGENTS.md 模板 | team leader（fable / xhigh） |
| 1 | store + im 读穿 + search 路由 + 夹具改造；去鉴权 + 环境捕获 + launcher；CLI | store-engineer（opus / high）、desktop-engineer（fable / high）、cli-engineer（opus / high） |
| 2 | acp 服务 + agent 路由 + fake agent | acp-engineer（fable / high） |
| 3 | 侧边栏 UI；打包与清单 | ui-engineer（opus / high）、desktop-engineer |
| 4 | 集成、`desktop-report`、README 与 ADR 收口 | team leader + reviewer（fable / xhigh） |

每阶段：reviewer 独立审查，team leader 独立复跑 `pnpm test`、`pnpm exec tsc --noEmit`、`pnpm lint`、`pnpm build`、`pnpm test:desktop`，报告列出修改、命令退出码、未测项。
