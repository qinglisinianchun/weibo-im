# 开源桌面应用怎样介绍自己、交付安装包和更新

调研于 2026-12-01。选了四个差异较大的项目：Mac 原生播放器、跨平台传输工具、Electron 图像工具，以及个人维护的桌面宠物。下文用正式 Release 核对下载格式，用源码核对更新行为，并区分发布配置和成品验证。

## README 第一屏要让人看到什么

| 项目 | 打开 README 和官网时，用户先看到什么 | Weibo IM 可以借用什么 |
| --- | --- | --- |
| IINA | README 是图标、产品名、一句面向 Mac 用户的播放器定位，然后是官网和 Release。官网用一张播放器界面展示成品，下载按钮旁边直接写版本和最低 macOS。两处的文案一致，官网替用户做了版本选择。[README](https://github.com/iina/iina/tree/v1.5.2#readme) · [官网](https://iina.io/) | 在截图、下载按钮旁写清「微博私信桌面客户端」「macOS 14+」「Apple Silicon」。搜索、通知、图片和视频都可以直接在界面里展示。 |
| LocalSend | 一句话说清把什么发给谁、需要什么条件：附近设备通过局域网传文件和消息。README 有截图和按渠道整理的下载表，网站下载页先让人选系统，报错入口直接通向 GitHub Issues。[README](https://github.com/localsend/localsend/tree/v1.19.0#readme) · [下载页](https://localsend.org/download) | 用动作介绍「收发私信、追群聊、搜历史、点通知回会话」。目前只支持一种 Mac 架构，一个下载按钮就够。 |
| Upscayl | README 按操作系统提供安装入口；官网把原图和增强后的同一张图放在一起。访客看到结果，就能判断有没有用。网站还承载云产品，两条产品线共用页面。[README](https://github.com/upscayl/upscayl/tree/v2.15.0#readme) · [官网](https://upscayl.org/) | 群聊摘要也适合做前后对照：左侧是几百条群聊，右侧是议题、分歧、某位成员的看法。挑一句有分歧的观点点回原话，这一步最值得展示。 |
| BongoCat | README 顶部提供 Windows、macOS 入口，并排放两张平台截图，紧跟着用一句话描述猫爪怎样随键鼠动作。仓库的主页链接指向社区模型目录，发布和下载留在 GitHub。项目把展示、下载和社区扩展分在三个明确的入口。[README](https://github.com/ayangweb/BongoCat/tree/v2.4.1#readme) · [模型目录](https://github.com/ayangweb/Awesome-BongoCat) | 一个有代表性的场景，比罗列支持几种 Agent 更容易让人记住。群聊演示按计划先占位，之后用虚构消息制作。 |

**给 Weibo IM 的首屏文案**

> **Weibo IM · 微博私信桌面客户端**
>
> 在 Mac 上收发微博私信、接收新消息通知、搜索聊天记录。群里一下午聊了几百条？让你的 Agent 梳理大家讨论了什么、小林怎么看，再点引用回到原话。

下面放一张虚构会话的客户端截图。下载区域使用「下载 macOS 版」，旁边显示版本、Apple Silicon、macOS 14+ 和更新说明。随后展示群聊摘要的录屏占位、日常聊天功能、安装登录和反馈。源码构建、Agent 开发约定从文末进入。可以先用 README 承担首页，独立网站值得做的时机，是有稳定下载地址和适合分享的演示之后。届时一页即可，用同一份 Release 提供下载和更新说明。

## 签名、安装格式与应用内更新

| 样本与正式产物 | 发布者的签名做法 | 用户怎样更新 |
| --- | --- | --- |
| [IINA 1.5.2](https://github.com/iina/iina/releases/tag/v1.5.2) · 单个 Mac DMG | 正式包实测为个人名义的 Developer ID Application 签名。Gatekeeper 返回 Notarized Developer ID，DMG 上的公证票据验证通过。 | 原生应用配置了 Sparkle 的 appcast 与 EdDSA 公钥。官网也保留手动下载入口。[客户端配置](https://github.com/iina/iina/blob/v1.5.2/iina/Info.plist) · [更新源](https://www.iina.io/appcast.xml) |
| [LocalSend 1.19.0](https://github.com/localsend/localsend/releases/tag/v1.19.0) · Mac DMG，Windows x64 EXE 和 ZIP，另有 ARM64 ZIP | Windows workflow 用 Azure Trusted Signing 签 EXE/DLL，再用 Inno Setup 签安装器和内嵌卸载器。实际 EXE 的证书链显示 Tien Do Nam 和 Microsoft ID Verified，官网政策仍写 SignPath。Mac DMG 是个人 Developer ID 签名，Gatekeeper 显示已公证，DMG 票据验证通过。[正式版本 workflow](https://github.com/localsend/localsend/blob/v1.19.0/.github/workflows/build_windows_exe.yml) · [官网签名政策](https://localsend.org/code-signing) | README 明说独立应用没有通用的自动更新，建议从应用商店或包管理器安装以获得更新。不同渠道有不同体验。[下载说明](https://github.com/localsend/localsend/tree/v1.19.0#download) |
| [Upscayl 2.15.0](https://github.com/upscayl/upscayl/releases/tag/v2.15.0) · Mac DMG 和 ZIP，Windows EXE 和 ZIP | Electron Builder 签完后调用公证脚本。实际 Mac App 是个人 Developer ID 签名，Gatekeeper 接受，公证票据装订在 App 上。[打包配置](https://github.com/upscayl/upscayl/blob/v2.15.0/package.json) · [公证脚本](https://github.com/upscayl/upscayl/blob/v2.15.0/notarize.js) | electron-updater 配合 Release 上的版本清单和 blockmap。下载完会问是否重启安装，也可暂缓或查看更新说明。[更新交互](https://github.com/upscayl/upscayl/blob/v2.15.0/electron/commands/auto-update.ts) |
| [BongoCat 2.4.1](https://github.com/ayangweb/BongoCat/releases/tag/v2.4.1) · 两种 Mac 架构分别发 DMG，Windows 发 EXE | Actions 会挂载真正要分发的 DMG，检查 App 签名及 Applications 拖放入口。下载的 arm64 正式版实测为 ad-hoc，Gatekeeper 拒绝，App 和 DMG 均没有装订票据。项目另用 Minisign 私钥签更新载荷。[发布流程](https://github.com/ayangweb/BongoCat/blob/v2.4.1/.github/workflows/app-release.yml) | 公开 Release 中给首次安装者的 DMG、给 Mac 更新器的 app.tar.gz、对应的 .sig 和 latest.json 各有用途。客户端内嵌公钥验证下载的载荷。[更新设计](https://github.com/ayangweb/BongoCat/blob/v2.4.1/docs/adr/0034-detached-minisign-update-trust-model.md) |

**个人项目也可以发 DMG。** DMG 是磁盘映像，打开后把 App 拖进「应用程序」，适合 Weibo IM 这种将运行时装进单个 App 的应用。PKG 适合需要安装到多个系统位置、安装服务或运行安装脚本的软件。首发提供一个 arm64 DMG 就足够；多个样本附带 ZIP 是为了便携或更新，它不必成为首页上的第二个选择。[Tauri 的 DMG 分发说明](https://v2.tauri.app/distribute/dmg/)

**是否需要 Developer ID，取决于你承诺的首次打开体验。** GitHub 可以提供未经公证的 DMG 下载。经过浏览器下载的应用首次启动时，Gatekeeper 会检查开发者身份和公证状态；未经认可的版本可能被拦截，需要用户在系统设置中单独放行。面向普通微博用户，建议用个人开发者身份加入 Apple Developer Program，用 Developer ID Application 签 App 和内嵌可执行代码，提交 Apple 公证并装订票据。下载完成后，macOS 仍可能显示正常的首次打开确认。Apple 公布的标准会费为每年 99 美元或当地等值金额。这条路径可以在 GitHub 分发，无需上架 Mac App Store。[Apple Developer ID](https://developer.apple.com/developer-id/) · [Gatekeeper](https://support.apple.com/en-us/102445) · [会员费用](https://developer.apple.com/programs/whats-included/)

**应用内更新有另一把钥匙。** 系统签名让 macOS 验证发行者。更新器签名让已安装的客户端确认新版本来自项目维护者。对于 Weibo IM，可直接采用 Tauri v2 updater：在客户端内嵌更新公钥，发布时生成更新载荷和签名，使用 GitHub Releases 承载静态版本清单。设置里提供「检查更新」，显示版本和变更内容，让用户在群聊回复写完后自行重启。两把私钥分别保管，做一次旧版到新版的真实升级，覆盖更新失败后旧版能继续打开、登录态和本地聊天库能接续。[Tauri updater](https://v2.tauri.app/plugin/updater/)

成品核验使用上表各版本的正式下载资产。Mac 包以只读方式挂载，分别用 `codesign -dv` 查看身份、`spctl --assess --type execute` 检查 Gatekeeper 结论、`xcrun stapler validate` 检查 App 和 DMG 的票据。IINA、LocalSend 的票据在 DMG 上，Upscayl 的在 App 上。Windows 样本读取了安装器内的 Authenticode 证书链，未在 Windows 上测试 SmartScreen 首次运行。

## GitHub Actions 怎么分工

| 项目 | 实际能借用的设计 |
| --- | --- |
| IINA | 对 develop 的推送和 PR 编译 Nightly，生成 DMG 并上传 Actions artifact。适合审查者检验本次改动；普通用户从网站下载稳定版。[CI](https://github.com/iina/iina/blob/v1.5.2/.github/workflows/ci.yml) |
| LocalSend | 手动触发 Release Draft，调用各平台可独立执行的工作流，汇总安装包。Windows 签名和未签名构建分别有入口。这样私钥只需进入正式签名任务。[发布编排](https://github.com/localsend/localsend/blob/v1.19.0/.github/workflows/release.yml) |
| Upscayl | 版本标签可触发分平台的 Electron 构建与发布。Mac 分支负责 Universal 构建和 Apple 凭据。同一个版本还要生成各种更新清单，平台越多，维护矩阵越大。[发布流程](https://github.com/upscayl/upscayl/blob/v2.15.0/.github/workflows/main.yml) |
| BongoCat | 发布工作流同时验证人下载的安装包与机器下载的更新载荷。检查 DMG 可挂载、拖放链接存在、载荷与签名非空，再汇总 Release。这几项对个人维护者很划算。[发布流程](https://github.com/ayangweb/BongoCat/blob/v2.4.1/.github/workflows/app-release.yml) |

## Weibo IM 的发布顺序

1. **让陌生人看懂。** README 先展示桌面聊天与群聊摘要，下载旁写支持范围。当前 README 已有两条产品线和演示占位，安装入口仍以构建命令开头，首发时应替换成真实 DMG 链接。
2. **先交付一个架构。** 当前准备脚本支持 macOS arm64，随包包含 Node 和只读 CLI。把构建放到干净的 Apple Silicon runner，用锁文件安装依赖、校验原生二进制和随包清单，再从实际 DMG 启动验收。Intel 或 Windows 经完整验证后再出现下载按钮。[运行时准备脚本](../scripts/prepare-desktop.mjs) · [Tauri 配置](../src-tauri/tauri.conf.json)
3. **分开验证和发布。** 日常 CI 跑类型检查、lint、领域和协议测试、合成聊天的端到端测试。版本标签触发 macOS 打包、Developer ID 签名、公证、票据校验，生成 DMG 和 SHA-256，先写入草稿 Release。验收用浏览器下载的副本，在另一台 Mac 或新的干净用户环境走完拖放、首次启动、登录和通知。本仓库有一个具体的顺序要求：Node 和适配器内嵌的可执行文件签名后，文件字节会改变。应先签这些二进制，再生成运行时文件指纹，最后签外层 App、制作 DMG 并公证。当前脚本校验文件指纹后，只对外层 App 做本机 ad-hoc 签名。[现有签名脚本](../scripts/sign-desktop.mjs)
4. **让第一批用户接得到第二版。** 若希望首发用户自动收到后续更新，首个发布包就要内置更新公钥和检查入口。下一版先上传并验证 DMG、更新载荷及签名，最后公开对应版本清单。保留旧版可下载资产及数据库升级说明，方便定位升级回归。[Tauri 静态更新服务](https://v2.tauri.app/plugin/updater/#static-json-file)
