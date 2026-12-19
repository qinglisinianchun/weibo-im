# S-45 验收执行结果

日期：2026-09-07。范围见 `docs/adr/0004-message-kind-and-design-tokens.md`，用例见 `docs/testing/e2e-acceptance.md` 的「S-45 新增用例」。本文件只记录**实际执行过的命令与退出码**，未执行项明确标注。

## 命令

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `pnpm exec tsc --noEmit` | 0 | 全仓无类型错误 |
| `pnpm lint` | 0 | 无 error，无 warning |
| `pnpm test` | 0 | 24 个文件 / 310 个用例通过（改动前 296） |
| `pnpm build` | 0 | 生产构建通过，17 条路由 |
| `pnpm test:e2e` | 0 | 34 通过 / 1 跳过（截图用例默认跳过，需 `SHOT_PREFIX`） |
| `SHOT_PREFIX=s45 pnpm exec playwright test tests/e2e/screenshots.spec.ts` | 0 | 侧边栏 18 张截图 |
| `pnpm test:desktop` | **未执行** | 见下 |

## 未执行项

**更正（2026-09-07 晚）**：下面这条限制的结论是错的 —— 拒绝打包的不是这台机器，是**默认的 Node**。本机 `nvm` 下有静态链接的 v22.20.0（`node_shared=false`），把它放到 `PATH` 最前面后 `pnpm tauri:build` 完整跑通：release 编译 1m35s、payload 校验 8245 项、ad-hoc 签名通过，产出 `src-tauri/target/release/bundle/macos/Weibo IM.app`。正确的做法是构建前切一个官方 Node：

```
export PATH="$HOME/.nvm/versions/node/v22.20.0/bin:$PATH"
pnpm tauri:build
```

以下为原记录，说明为什么用默认 Node 会失败：

`pnpm test:desktop` 依赖 `src-tauri/runtime`，而 `pnpm desktop:prepare` 在默认 Node 下拒绝运行：

```
Error: Refusing to bundle a dynamically linked Node (/opt/homebrew/Cellar/node/25.2.1/bin/node)
```

`scripts/prepare-desktop.mjs` 有意拒绝用 Homebrew 的动态链接 Node 打包（`node_shared`），否则产物只能在构建机上跑。`scripts/prepare-desktop.mjs` 有意拒绝用 Homebrew 的动态链接 Node 打包（`node_shared`），否则产物只能在构建机上跑。换成上面的静态 Node 即可，无需换机器。

同样地，本轮全部使用合成 fixture 与浏览器级 mock，**没有真实微博账号联调**。`docs/testing/e2e-acceptance.md` 的通过标准要求真实账号读回确认，本轮不满足，只能报告「自动化回归通过，真实/桌面待验收」。

## 静态检查（TOKEN-01）

```
grep -rE "text-\[[0-9]+px\]" src/                      → 仅 globals.css 注释命中
grep -rE "#[0-9A-Fa-f]{6}" src/components src/app/page.tsx → 空
grep -rE "\b(stone|orange|rose|emerald|amber|violet)-[0-9]{2,3}\b" src/components src/app → 空
```

调色板字面量只剩 `src/app/globals.css` 的 `:root`，那是它应该在的地方。

## 图片与头像：为什么第一批截图看不出来

第一批截图里头像和图片都是灰块，看起来像没加载。实际是 e2e 的图片代理 mock 返回了一个 `40x40`、填充色 `#E5DFD5` 的 SVG —— 而 `#E5DFD5` 正是 border 令牌的值，所以「加载成功的图片」和「空盒子」在截图里长得一模一样。原来的断言也只检查 `src` 属性，`src` 正确和图片真的解码是两回事，代理挂掉时那条断言照样通过。

两处都已修：

- mock 改成醒目的、带文件名、按用途分尺寸（头像 96 见方，附件 480×300 横版）的图，截图里一眼能看出字节到没到。
- 断言改为 `naturalWidth > 0` + `complete === true`，即浏览器确认解码了真实字节。并做了变异验证：把 mock 改成 502，`RENDER-03` / `RENDER-04` 必须失败 —— 实测两条都失败（`Expected: > 0, Received: 0`），确认这条断言不是摆设。

## 真实链路验证（非 mock）

在本机预览服务上，用真实微博图床做了端到端验证，全程没有 mock：

```
node dist/cli/cli.cjs --server http://127.0.0.1:3010 \
  image "https://tvax1.sinaimg.cn/default/images/default_avatar_male_50.gif" --out /tmp/a.gif
→ {"ok":true,"bytes":693,"contentType":"image/gif"}   file: GIF image data, 50 x 50
```

浏览器侧同一路径：`new Image().decode()` 指向 `/api/avatar?url=<真实 sinaimg 地址>`，返回 `{decoded:true, naturalWidth:50, naturalHeight:50}`。

也就是说 **头像链路（sinaimg.cn，公开、不带 Cookie）已对真实微博 CDN 验证通过**。仍未验证的是分享图的 `msget` 认证链路 —— 它需要真实会话，逻辑有契约测试兜底但没有真号证据。

## 证据


截图取自浏览器套件的合成数据，不含任何真实会话内容。
