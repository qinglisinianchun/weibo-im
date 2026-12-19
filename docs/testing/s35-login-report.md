# S-35 登录恢复与质量修复验证

日期：2026-09-17（UTC+8）。代码提交：`1f19c31d67bd2a9dde8216f470b030d0c0d324dd`。本报告后续提交仅补充验证记录，不改变产物代码。

## 变更与证据

- 候选 Cookie 不再代表认证成功。`login_flow.rs` 管理等待、校验、拒绝、暂不可用与提交；`login_validation.rs` 直接调用只读 contacts 接口，不使用旧会话文件或本地缓存。
- 原生登录窗口在第一次导航前创建独立临时存储。`login-isolation` 探针调用生产窗口工厂，验证两个真实 WKWebView 的合成 SUB 相互隔离，以及重新打开没有旧 SUB。
- 同时只允许一个有效登录尝试。取消、退出与会话提交按尝试编号及互斥锁协调；测试覆盖退出后迟到成功、旧尝试结束时新尝试仍有效、文件保存失败保留旧会话、退出失败明确上报。
- 校验中 Cookie 变化必须再次验证；网络失败保留窗口并限速重试；拒绝、重定向、HTML、无成功结构的 JSON 均不能保存。HTTP 假服务测试实际检查请求携带合成 Cookie、重定向不跟随及请求超时。
- 前端合并重复点击，拒绝未验证的成功响应，退出后忽略迟到 IPC 结果；会话变更立即取消旧账号请求、清空显示，网络失败也不会恢复旧画面。
- `desktop.log` 新增脱敏阶段日志；ADR 与桌面验收规范明确自动化门禁和真实登录待验收项。

## 已执行

| 检查 | 结果 |
| --- | --- |
| `pnpm test` | 27 个文件、352 项通过 |
| `cargo test --manifest-path src-tauri/Cargo.toml --lib` | 36 项通过 |
| `pnpm test:login --native` | 登录专项 Rust/前端测试及真实 WKWebView 隔离检查通过；之后增加的文件保存失败测试也通过上述完整 Rust 测试 |
| `pnpm exec playwright test tests/e2e/weibo-im-p0.spec.ts --grep 'AUTH-0'` | 2 项通过；只作为浏览器入口验证 |
| `pnpm lint` | 通过 |
| `pnpm tauri:build` | Next 生产构建、Rust release、App 打包及本地 ad-hoc 签名校验通过；8271 个 payload 条目通过清单校验 |
| 从实际 App 包指定 `DESKTOP_RUNTIME_DIR` 后运行 `pnpm test:desktop` | 11 项通过，包含 Chromium/WebKit 生产资源、运行时搬移、CLI、依赖与服务生命周期 |

产物身份：`revision=1f19c31d67bd2a9dde8216f470b030d0c0d324dd`，`dirty=false`，`buildId=1Q5tqjZWAVgAa25WLazU3`，`builtAt=2026-09-17T03:47:17.981Z`，macOS arm64。

## 真实账号验收范围

没有替换或重启 `/Applications/Weibo IM.app`，没有删除正式会话、Cookie 或本地历史。自动化仅使用合成凭证和隔离数据目录。

真实微博扫码/短信认证需要账号所有者操作，**尚未完成实际交付 App 上的真实登录验收**。剩余检查：

1. 使用新构建打开登录窗口，完成认证；只有校验通过后才关闭，联系人请求恢复。
2. 会话过期后重新登录，窗口保持可操作，不再因残留 SUB 闪退。
3. 验证过程中断网再恢复，窗口给出提示并自动重试；关闭窗口或退出后不能被迟到结果重新登录。

现有账号标识策略（配置 UID 或 Cookie 哈希）保持不变；未配置 UID 时，Cookie 变化会进入新的历史命名空间，不能把“保留历史文件”宣称为“自动关联同一用户的全部历史”。
