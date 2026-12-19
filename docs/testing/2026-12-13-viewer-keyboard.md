# 大图查看器方向键验收

[Issue #32](https://github.com/someblue/weibo-im/issues/32) · 2026-12-13 · 基线 `4d7c190b721cfcba5de53bc46fab480c742957d0`。在同一会话按顺序放入三张虚构图片，打开第二张，保持「使用系统应用打开原图」按钮的初始焦点，按一次 ←。两组截图都取自按键后，图片文件名和底部序号可相互核对。

| 无头引擎，1280 × 720 | 修复前 | 修复后 |
| --- | --- | --- |
| WebKit 26.5 | [仍为 2 / 3](viewer-32/before-webkit.png) | [切到 1 / 3](viewer-32/after-webkit.png) |
| Chromium 151.0.7922.34 | [仍为 2 / 3](viewer-32/before-chromium.png) | [切到 1 / 3](viewer-32/after-chromium.png) |

## 对照与原因

- 同日体验复测中，微博官方网页的按钮和左右键都可以往返，官方 Android 横滑有效，模拟方向键未切图。桌面按网页键盘体验验收。官方客户端具体版本、Android 实体键盘和两端其他快捷键表现未知。
- 此前 0.4.1 的 macOS WKWebView 记录显示，聚焦工具栏时 ← 停在 2 / 2，↑ 停在 100%，+ 可放大至 125%。同一组双图在隔离 WebKit 和 Chromium 各三轮，初开按 ← 均未切图。
- 本次在两个引擎跟踪 keydown，窗口捕获阶段能看到按钮上的 ← 和 ↑，冒泡阶段收不到。停止传播的调用栈落在 Base UI 1.7.0 的 DialogPopup.onKeyDown。作为对照，= 和 0 能到达窗口。[查看器](../../src/components/im/ImageViewerModal.tsx) 原来只在窗口冒泡阶段处理快捷键。
- 修复后由弹窗处理自身的按键。翻页按钮消失可能使焦点回到 BODY，窗口只补这一种情况。菜单或子弹窗在上层时查看器让出按键。Chromium 快速重开菜单时，菜单已可见，焦点可能下一帧才转入。此时拒绝关闭底层查看器，让 Esc 继续交给菜单。

## 检查范围

在 Mac 上用 Playwright 1.62.1、临时数据目录、内存数据库和模拟接口串行运行[键盘回归](../../tests/e2e/viewer-keyboard.spec.ts)与[原图回归](../../tests/e2e/original-image.spec.ts)。两种引擎各 5 项通过。仓库默认项目为 Chromium，可用 `pnpm exec playwright test viewer-keyboard.spec.ts original-image.spec.ts` 复跑；本次另用临时配置指定 WebKit 和 Chromium。

- 从初始按钮、Tab 到关闭按钮、聚焦弹窗、上一张按钮按回车消失、鼠标点下一张后均可继续操作。核对首尾不循环、图片来源、可访问名称、说明和实时序号。另以 blur 明确落到 BODY 验证回退路径。
- 缩至 640 × 420，↑↓ 和 =、- 在 100% 与 125% 间单步切换。Shift 加四个方向键各平移 40 像素，0 复位，序号不变。
- 右键菜单内 ↓ 聚焦菜单项，= 不缩放，← 按 Base UI 的嵌套菜单规则收起菜单且不切图。重开后 Esc 先关菜单，仍能切图，再按 Esc 关闭查看器。
- 用页面内合成事件检查菜单交接时的 BODY 和弹窗按键、组合键、输入法合成、已消费事件、输入控件与嵌套对话框。嵌套对话框用 DOM 角色及打开标记模拟。原图失败重试、缩放和模拟保存也通过。

本轮按授权只验隔离无头页面。未在修复后的 macOS 安装版、Windows WebView2、真实账号、实体键盘或读屏器上复验。无头结果不代表这些环境已通过。
