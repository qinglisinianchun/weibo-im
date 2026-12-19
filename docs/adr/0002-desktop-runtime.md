# ADR-0002：桌面运行时不能依赖不存在的静态 API

- 日期：2026-09-05
- 状态：修订，采用随包生产 Node 服务；原“未来 Rust command”方案保留为候选，不代表已实现
- 修订（2026-09-05 由 ADR-0003 决定，2026-09-06 S-38 阶段 1 落地）：启动 token、`/desktop-start` cookie 交换、健康检查 token 头与 `Origin` 校验移除，服务对本机进程与浏览器开放，只保留 Host 允许列表；`env_clear()` 改为捕获登录 shell 环境后透传。loopback 绑定、端口独占、随包 Node 与 build ID 校验不变。

`tauri.conf.json` 指向 `../out`，但默认 `pnpm build` 产出 `.next`；静态导出又不能承载凭 Cookie 请求的动态 route handlers。不存在“构建成功即独立桌面客户端可用”的推论。

## 事实与决策

本次实际检查发现旧 App 的 Mach-O 修改时间为 9 月 5 日 03:31:44（UTC+8），`out/index.html` 为 03:29:01；浏览器则运行后来提交的 `d330818`。14:07 新增的 shell 入口只启动开发服务器再 exec 旧二进制，既没有重编译前端，也没有把 WebView 导航到服务地址。这是已接受的 Web 修复没有进入桌面产物，而非 Web 已读逻辑在相同代码下失效。

采用 `Next output: standalone` + 随包 Node + Rust 生命周期管理，复用已经验收的 UI、控制器和 API。此时重写整个微博网络层到 Rust 会再制造一套协议实现，扩大回归面，不是当前根因修复。Tauri 的 `frontendDist` 只包含无数据启动页；真实窗口必须导航到本次启动并验证过 build ID 的 loopback 服务。`devUrl` 只供开发，不是生产地址。

## 约束

- App 内含 Node、standalone server、static 和 public；不依赖源码路径、nvm、pnpm、3000 或终端。构建每次清空 staging，生成 build ID/revision/dirty 标志及文件 SHA256 清单；禁止复用 `out`。
- 服务固定绑定 `127.0.0.1:43183`，保留 WebView localStorage 的稳定 origin；端口占用就失败，绝不复用陌生服务。随机端口会丢失现有按 origin 保存的静音/归档，因此本轮不采用。多实例/端口冲突恢复列为后续工作。
- 每次启动随机 token；bootstrap 换取 HttpOnly、SameSite=Strict 的会话 cookie；校验 Host/Origin；健康检查也鉴权。只允许同 origin 导航，不向外站开放 Tauri IPC 权限。
- Next 生产路由内部 URL 的 hostname 可能不同于 WebView 的公开地址；已读 CSRF 校验复用受信配置生成的 desktop origin，不能以内部 `request.nextUrl.origin` 拒绝合法的127.0.0.1请求，也不能改成信任任意 Origin。
- Rust 等待认证健康检查与预期 build ID，失败不显示旧消息；退出回收子进程，Node 检测父进程消失后退出。原生启动失败会退出并留下日志；尚无图形化故障恢复向导。
- 用户 Cookie 在应用数据目录 `weibo-session.json`，不在 bundle、静态 JS、Git 或日志；目录 700，文件应为 600。独立启动不继承开发进程 Cookie。当前手工配置；Keychain 与登录 UI 未实现。
- macOS arm64 本机内部交付，尚无 Developer ID 公证/自动升级，不能当作跨平台公开发行包。

## 资料依据

[Tauri Next.js 指南](https://v2.tauri.app/start/frontend/nextjs/)的静态导出示例不提供 Next 服务端；本项目动态 API 需要额外运行时。[Next standalone 文档](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)说明 server.js 以及必须另行复制的 static/public。具体行为以安装版本文档和本仓构建测试为准。

正式发布门槛：见 `docs/testing/desktop-acceptance.md`。Web mock 绿灯不能替代原生冷启动与真实上游验收；原生自动化权限缺失时必须明确缺口。
