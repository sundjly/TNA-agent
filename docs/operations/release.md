# 发布

推一个 `v<版本号>` 标签，`.github/workflows/release.yml` 就会：跑完整 CI；构建并冒烟测试 npm 包 → 发 npm、推容器镜像 → 建 GitHub Release → 从公网把发出去的东西核对一遍（见[发出去之后的核对](#发出去之后的核对)）。桌面与手机应用同时在三个系统和两种手机模拟器上打包并真的走一遍，打出来的安装包挂到同一个 Release 上。版本号必须与根目录、`apps/desktop`、`apps/mobile` 三份 `package.json` 一致，更新日志里必须有同名的一节（`## 1.0.0`），缺一样都会停下。

**npm 和镜像不等应用。** 应用打包失败时，包照样发出去，Release 照样建，说明里会写明安装包不全，整次运行显示为失败。修好后在 Actions 里重跑失败的任务，补出来的安装包会挂到已有的 Release 上，npm 不会重发。

## 第一次发布前

这几件事只有仓库和 npm 账号的主人能做：

1. **占住包名。** npm 上 `tna` 已被一个不相干的包占用，所以包名是 `tna-cli`（写这份文档时还没有人用），装好后的命令仍是 `tna`。可信发布要求包已经存在，第一次得手动发。首发是试用版也用 `latest`：这时没有别的版本，不然照 README 装的人会找不到：

   ```bash
   npm run build
   ```

   ```bash
   npm publish ./dist --access public --tag latest
   ```

2. **登记可信发布者。** npmjs.com → 包的 Settings → Trusted Publisher → GitHub Actions，填仓库、工作流 `release.yml`、环境 `npm`。之后的发布不需要任何令牌，并自动带来源证明。
3. **仓库改名之后。** 仓库已经从 `sundjly/perimeter-agent` 改名为 `sundjly/TNA-agent`，旧地址由 GitHub 自动跳转。`package.json` 里的 `homepage`、`repository`、`bugs` 已经换成新地址。可信发布者里登记的仓库名要手动改成新名字：npm 拿发布时的仓库名去比，对不上就拒绝发布。
4. **建 GitHub 环境 `npm`**，按需要加审批人：发布会停在这里等人点头。

首发用 `1.0.0-rc.1`。发完再推 `v1.0.0-rc.1` 标签：npm 那一步看到版本已存在会跳过，镜像和 GitHub Release 照常出。登记好可信发布者之后，`v1.0.0` 起就只要推标签。

## 应用的签名与上架

都是 GitHub 仓库的 Settings → Secrets and variables → Actions 里的条目。**一项都不配也能发布**，只是少掉对应的东西。苹果的几项可以一直不办：Mac 用户第一次打开时多放行一步，iPhone 用户经[中转](../tna/relay.md)扫码、把网页版添加到主屏幕。

| 条目 | 从哪来 | 不配会怎样 |
|---|---|---|
| `MAC_CSC_LINK`、`MAC_CSC_KEY_PASSWORD` | Apple Developer 账号（每年 99 美元）的 Developer ID Application 证书，导出 `.p12` 后转 base64，以及它的密码 | macOS 首次打开会被拦下，要到「隐私与安全性」里放行 |
| `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` | 同一账号；专用密码在 account.apple.com 生成 | 不做公证，同上 |
| `WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD` | 代码签名证书，`.pfx` 转 base64，以及它的密码 | Windows SmartScreen 会警告 |
| `MYGO_UPDATER_PRIVATE_KEY` | 桌面应用更新包的签名私钥，见下面[桌面应用的自动更新](#桌面应用的自动更新)。**丢了，装出去的应用就再也收不到更新** | 桌面应用不会自己更新，有新版时只提示去下载 |
| `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS` | `keytool -genkeypair` 自己生成，**丢了就再也不能升级已装的应用** | 发布里没有 Android 安装包 |
| `APP_STORE_CONNECT_KEY`、`APP_STORE_CONNECT_KEY_ID`、`APP_STORE_CONNECT_ISSUER_ID` | App Store Connect → 用户与访问 → 集成，角色选 App Manager；`.p8` 文件的内容原样填 | 不上传 TestFlight，iPhone 上没法装 |
| 变量 `TNA_EXPO_PROJECT_ID` | expo.dev 建一个免费项目，并在那里填好苹果与谷歌的推送密钥 | 没有系统推送，改由手机隔一阵自己来问 |
| `GOOGLE_SERVICES_JSON` | Firebase 项目里 Android 应用的 `google-services.json` 内容 | Android 没有系统推送 |

- 上架前先在 App Store Connect 建好应用，包名是 `io.github.sundjly.tna`，另要登记应用组 `group.io.github.sundjly.tna`（从别的应用分享文字进来要用）。Google Play 用发布里的 `.aab` 手动上传。
- 模板自带的 Android 签名钥匙是公开的，拿它签的包谁都能冒充升级，所以没配自己的钥匙时不放进发布。
- 签名、公证、TestFlight 这几步还没有用真实账号跑过。先推一个 `v1.0.0-rc.1` 试一遍。

### 桌面应用的自动更新

桌面应用（`apps/desktop`，用 [MyGo](https://github.com/egoist/mygo) 写的）只装用自己那把钥匙签过的更新包。钥匙要仓库的主人生成一次：

```bash
cd apps/desktop && go tool mygo keygen -o .
```

- `mygo-update.pub` 是公钥，提交进仓库（`apps/desktop/mygo-update.pub`）：打包时编进应用。
- `mygo-update.key` 是私钥，**不要提交**：内容存成仓库密钥 `MYGO_UPDATER_PRIVATE_KEY`，另在密码管理器里留一份，然后把文件删掉。
- 两样都配好之后，每个平台的安装包旁边多出一个更新包和一份 `update-<系统>-<架构>.json`，一起挂到 Release 上。装着的应用每 6 小时看一次，有新版就问人：macOS 和 AppImage 先在后台下好；Windows 和解压到目录里的 Linux 版等人点了、本机服务停了才下载替换（那两种装法换的是服务正在用的文件）。
- 仓库里有公钥、发版时却没给私钥，打包会失败，不会悄悄发出一版收不到更新的应用。
- 两样都没有也能发：应用有新版时只提示去下载。系统包管理器装的（`.deb`）一直是这样。
- 试用版（`1.0.0-rc.2` 这样的）会接着收试用版，直到正式版出来；装着正式版的人不收试用版。

`go tool mygo build` 在 `apps/desktop/out/<系统>-<架构>/` 下出包，`apps/desktop/scripts/collect.js` 把要发的收到 `out/release/`：安装包、更新包和更新清单。预发布版的 `.deb` 文件名里有 `~`，GitHub 会把它改掉，所以收的时候就换成 `-`。

两步之间还有一步 `apps/desktop/scripts/deb-apparmor.js`：给 `.deb` 补上 `/etc/apparmor.d/tna-desktop`（内容在 `apps/desktop/linux/tna-desktop.apparmor`）和装完当场装载它的 `postinst`。MyGo 打的 `.deb` 里放不了 `/etc` 下的文件；少了这一份，Ubuntu 24.04 起页面沙箱建不起来，应用只能关着沙箱跑。`npm run dist` 和 CI 都带着这一步，手动只跑 `go tool mygo build` 的话要自己补上。这份授权只放开「建用户命名空间」一项，不限制别的；应用启动的本机服务和 agent 跟着也有这一项，和 Ubuntu 23.10 以前任何程序都有的一样。CI 在 Ubuntu 24.04 上装这个 `.deb`，核对页面进程确实是包在 `bwrap` 里跑的。

## 每次发布

1. 改三份 `package.json`（根目录、`apps/desktop`、`apps/mobile`）的 `version`，在 `CHANGELOG.md` 顶部写这一版的变化。
2. 合并到默认分支，等 CI 通过。
3. 推标签：

   ```bash
   git tag v1.0.0 && git push origin v1.0.0
   ```

`1.1.0-beta.1` 这样的预发布版发到 npm 的 `next`，不影响 `latest`。

## 发出去之后的核对

`release.yml` 的最后一个任务 `verify` 在一台干净的机器上跑 `scripts/verify-release.ts`，像陌生人那样从公网把这一版取一遍。前面的绿灯只说明构建成了、上传的命令没报错；这一步对不上，整次发版显示为失败。

| 核对什么 | 怎么算对上 |
|---|---|
| npm | 注册表上有这个版本；它给的包和它声明的校验和一致，并且和这次构建的 tgz 是同一个文件；正式版在 `latest` 上（不写版本号的 `npx tna-cli` 拿的是它），流水线发的预发布版在 `next` 上 |
| npx | 空目录里 `npx -y tna-cli@<版本> --version` 输出的就是这个版本 |
| 镜像 | 不登录能拉到 `ghcr.io/<owner>/tna:<标签>`，`--version` 对，声明的平台都在 |
| Release | 存在、不是草稿、「预发布」标记和版本号一致；这次打出来的每个文件都挂在上面，匿名下载回来逐字节一样 |
| 更新源 | Release 上每份 `update-<系统>-<架构>.json` 写的版本对，它指向的更新包都在 Release 上，按清单里的地址下载回来大小对得上，签名用仓库里的公钥（`apps/desktop/mygo-update.pub`）验得过。验的是应用自己验的那个 `signature2`（连「哪个应用、哪种包、哪个平台、哪一版」一起签的），外加 MyGo 打下一版增量包时要看的旧式 `signature`。没配更新密钥时这一行写「没法比」；应用里带着公钥、Release 上却没有清单，算失败 |

几条要知道的：

- **清单不写死。** 要核对哪些文件，取自发布那一步下载的同一批构建产物，和更新源自己列的更新包。
- **抓不到算失败。** 连不上、返回 404、超时，都按没对上处理，不算跳过。注册表和 CDN 有传播延迟，所以失败的项每 20 秒重试一次；整次核对一共最多等 10 分钟，只算等待，下载安装包花的时间不占它。
- **手动首发过的版本比不了包。** npm 上已经有这个版本时流水线不重发，核对里那一行写「没法比」并说明原因，不算失败，也不算对上。
- **镜像要是公开的。** GitHub 上新建的容器包缺省是私有的，第一次发版后要在包的设置里改成公开，否则这一项会失败。
- 安装包边下载边算校验和，不留在内存里；同一个文件在 Release 和更新源两项里只下载一次。
- 修好后在 Actions 里重跑失败的任务，`verify` 会跟着重跑。
- 还没验证过的：Release 上的文件超过 30 个时，GitHub 接口给的清单全不全。配齐更新密钥时桌面应用是 20 个文件（8 个安装包、6 个更新包、6 份清单），加上手机和命令行的还不到 30 个；不全的话会报「没挂在 Release 上」，是往失败的方向错。

手动核对某一版（`built/` 里放这次打出来的文件）：

```bash
node scripts/verify-release.ts v1.0.0 --built built --platforms linux/amd64,linux/arm64
```

## 本地检查安装包

```bash
npm run build && node scripts/package-smoke.ts dist
```

会打出真实的 tgz、装进空目录，只用命令行走完委派、确认、审阅、验收到交付，约 20 秒。

## 撤回

npm 发布 72 小时内可以 `npm unpublish tna-cli@<版本>`，但版本号不能再用。更稳妥的是 `npm deprecate`，再发一个修复版。数据库只向前迁移：退回旧版前先还原升级前的备份。
