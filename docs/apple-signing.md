# 个人开发者怎样签名和公证 macOS 安装包

Apple Developer Program 按会员年收费，美国价格为 99 美元，实际付款以注册地区显示的金额和币种为准。同一个有效会员可为多个 macOS 和 iOS App 开发、测试和分发。每个 App 使用自己的 Bundle ID。将来上架 iOS 时，在同一团队下配置 Apple Distribution、对应的描述文件及 App Store Connect 记录，再走 TestFlight 或 App Review。[会员权益](https://developer.apple.com/programs/whats-included/) · [注册条件与费用](https://developer.apple.com/programs/enroll/)

Weibo IM 通过 GitHub 直接分发 DMG。这条路径使用 **Developer ID Application** 签名，并由 Apple 公证。Developer ID Installer 用于签署安装程序包（.pkg）。[Apple 的证书说明](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)

## 1. 注册个人会员并找到 Team ID

1. 给自己的 Apple Account 开启双重认证，核对账户里的法定姓名。
2. 打开 Apple Developer 注册页，选择开始注册，以个人身份选择 **Individual / Sole Proprietor**。按页面提示验证身份。如当地要求使用 Apple Developer App，就在 App 的「账户」中继续。
3. 阅读协议，核对本地年费后付款。等会员状态生效，打开开发者账户的 **Membership details**，记下十位 **Team ID**。以个人身份在 App Store 分发时，商店会显示你的法定姓名。[开始注册](https://developer.apple.com/programs/enroll/) · [开发者账户](https://developer.apple.com/account/)

## 2. 在自己的 Mac 上申请证书

1. 打开「钥匙串访问」，菜单选择「钥匙串访问 → 证书助理 → 从证书颁发机构请求证书」。输入邮箱和常用名称，CA 邮箱留空，选「存储到磁盘」，保存 CSR。对应的私钥留在这台 Mac 的登录钥匙串中。[创建 CSR](https://developer.apple.com/help/account/certificates/create-a-certificate-signing-request/)
2. 用 Account Holder 身份进入 **Certificates, Identifiers & Profiles → Certificates → +**，选择 **Developer ID Application**。当前 Xcode 按页面指引选 G2，上传 CSR，生成并下载 .cer。[创建 Developer ID 证书](https://developer.apple.com/help/account/certificates/create-developer-id-certificates/)
3. 在生成 CSR 的同一台 Mac 双击 .cer。在「钥匙串访问 → 登录 → 我的证书」展开 **Developer ID Application: 姓名 (Team ID)**，应看到一把私钥。选择这个身份，右键「导出」，选 .p12，并设置独立导出密码。将 .p12 与密码分别保存在私密位置。
4. 在终端运行下面的命令，确认列表中出现该 Developer ID Application 身份。

   ```sh
   security find-identity -v -p codesigning
   ```

## 3. 生成公证专用密码并配置 GitHub

登录 Apple Account，打开 **Sign-In and Security → App-Specific Passwords**，新建一条并取名为 `Weibo IM notarization`。复制这次生成的专用密码。Apple 账户的日常登录密码留在自己手中。[Apple Account](https://account.apple.com/) · [专用密码帮助](https://support.apple.com/en-us/102654)

打开仓库的 **Settings → Secrets and variables → Actions → New repository secret**，填写以下五项。证书通过终端传入，避免手工复制长字符串。[仓库 Actions Secrets](https://github.com/someblue/weibo-im/settings/secrets/actions)

| Secret | 填什么 |
| --- | --- |
| `APPLE_CERTIFICATE_P12` | 第 2 步导出的 .p12 的 Base64 内容，可用下面的命令直接写入 |
| `APPLE_CERTIFICATE_PASSWORD` | 导出 .p12 时自己设置的密码 |
| `APPLE_ID` | Apple 开发者账户的登录邮箱 |
| `APPLE_APP_PASSWORD` | 刚生成的 App 专用密码 |
| `APPLE_TEAM_ID` | Membership details 中的十位 Team ID |

在已登录 GitHub CLI 的终端，把引号内的示例路径换成自己的文件路径。

```sh
base64 -i "/path/to/developer-id.p12" | gh secret set APPLE_CERTIFICATE_P12 --repo someblue/weibo-im
```

应用内更新另用 `TAURI_SIGNING_PRIVATE_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。已配置的更新签名密钥继续使用，客户端里保存着对应公钥。

## 4. 完成第一次正式发布

1. 按发布流程同步版本、准备版本说明并确认 main 的检查通过。向已验收的提交推送匹配的稳定标签，如 `v0.3.0`。带 `-preview` 的标签会跳过正式发布任务。[仓库发布流程](releasing.md)
2. 在 Actions 打开 **macOS release**。工作流导入证书，签署 App，调用 `notarytool` 提交 App 和 DMG，装订票据，并生成 GitHub 草稿 Release。公证拒绝时，用提交 ID 查看 `notarytool log` 的具体原因。[工作流](../.github/workflows/release.yml) · [Apple 公证指南](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)
3. 从草稿下载 DMG，先验证票据，再挂载并拖到「应用程序」。在干净的 Mac 账户里从 Finder 启动，确认 Gatekeeper 接受、登录和通知正常，再发布草稿。

   ```sh
   xcrun stapler validate "$HOME/Downloads/Weibo-IM-macOS-arm64.dmg"
   spctl --assess --type execute --verbose "/Applications/Weibo IM.app"
   ```
