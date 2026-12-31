<p align="center">
  <img src="assets/kmark-256.png" width="112" alt="KMark 图标">
</p>

<h1 align="center">KMark</h1>

<p align="center">轻量级 Windows 所见即所得 Markdown 编辑器 —— 点哪改哪，看到的就是排版后的效果。</p>

<p align="center">
  <img alt="Platform" src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-0078D6">
  <img alt="Built with Rust" src="https://img.shields.io/badge/built%20with-Rust%20%2B%20WebView2-DEA584">
  <img alt="License" src="https://img.shields.io/badge/license-MIT-green">
</p>

## 简介

KMark 是一款用 **Rust + WebView2** 编写的桌面 Markdown 编辑器。它不把 Markdown 源码和预览分栏，而是在同一个富文本编辑区里直接编辑排版后的内容：输入 `# ` 立刻变成标题，输入 `**粗体**` 立刻加粗，全程不闪源码。

- 单文件 `KMark.exe` 约 **1.3 MB**，免安装、双击即用（另提供带快捷方式与卸载的安装程序）
- 界面与 Markdown 解析、语法高亮均为**原创实现**，不依赖任何第三方前端 JS/CSS 库
- 复用 Windows 自带的 Microsoft Edge WebView2 运行时，不打包 Chromium

## 功能特性

**编辑体验**

- 所见即所得输入规则：行首 `# `、`- `、`1. `、`> `、```` ``` ````、`---` 即时转换；行内 `**粗体**`、`*斜体*`、`~~删除线~~`、`` `行内代码` `` 即时生效；已有文字前补行首标记同样识别——光标放到段落最前面输入 `## `（1–6 个 `#`）、`- `、`1. `、`> ` 或 `- [ ] `，整段文字（含粗体 / 斜体 / 行内代码等格式）直接转成对应标题 / 列表 / 引用 / 任务项，光标停在文字开头可继续输入；列表项内行首补 `[ ] ` 也会转成任务项
- 回车截断：光标在标题 / 列表项 / 段落中间按回车，从光标处把文字截成两块——标题中间回车拆成两个同级标题（保留行内格式），列表项中间回车拆成两个列表项（任务项拆出的新项带未勾选复选框），段落中间回车拆成两个段落；末尾回车仍新建空段落 / 空列表项，开头回车在上方补一行，截断后光标停在新块开头可直接继续输入
- 全文连续编辑：光标可跨段落移动、框选可跨样式删除；段落回车不继承粗体/斜体/行内代码格式，引用内回车留在引用、空行再回车退出
- 光标直接点选 → 编辑，不进入源码模式；`Ctrl+A` 全选删除后回到干净的单空段落
- 智能粘贴（保留格式）：从网页、Word / WPS、Excel 或其它编辑器复制的内容，粘贴时自动还原为可编辑元素（标题、段落、粗体 / 斜体 / 删除线、行内代码、链接、有序 / 无序 / 任务列表、引用、代码块、表格、图片与附件卡片）；直接复制 Markdown 源码（如 `## 标题`、`**粗体**`、`- 列表项`、GFM 表格）粘贴也按 Markdown 解析成对应格式；网页 / Word 的内联样式折算为语义格式，脚本、事件属性与 `javascript:` 链接会被过滤；在段落中间粘贴整块内容会在光标处自动分段插入，一次粘贴可按 `Ctrl+Z` 一次撤销；光标在表格单元格或代码块内时仍按纯文本粘贴
- 图片：支持标准 Markdown 图片语法 `![说明](地址)`（可带标题、尖括号或 `%20` 空格路径），地址可为相对当前文档目录的路径、绝对路径、`file:///`、`http(s)://` 或 `data:` URL；本地图片直接渲染并随纸面宽度自适应，保存时仍写回原始路径；缺失或加载失败显示带路径与原因的占位块；菜单「格式 → 图片…」（`Ctrl+Shift+I`）选择本地图片插入，文档目录内自动写相对路径
- 图片缩放：点击图片选中后出现 8 个缩放手柄（四角 + 四边）与尺寸条，拖动即可按原始宽高比调整显示大小（最小 32px、最大不超过纸面宽度，接近原宽自动吸附 100%，尺寸条「重置」或双击手柄恢复原大小）；调整后的图片保存为标准 HTML `<img ... width="562">`，读回按该宽度显示，未调整的仍写 `![说明](地址)`；也兼容已有的 `<img width>` / `<img style="width:...">` 写法；选中后 `Esc` 取消、`Delete` / `Backspace` 删除
- 图片预览：双击编辑区里的图片（或点击选中浮层上的「查看大图」）弹出独立预览窗口展示完整图片——窗口大小按图片比例自适应（超大图自动缩到 1280×900 内、小图保持 100%），默认「适应窗口」完整显示且不被工具栏遮挡；滚轮以指针为中心缩放（2%~1600%）、按住拖动平移、双击画面在「适应窗口」与 100% 间切换，工具栏提供缩小 / 百分比 / 放大 / 适应窗口 / 1:1 / 关闭，键盘 `+` `-` `0` `1` 与方向键可用、`Esc` 关闭；预览窗口跟随深色 / 浅色主题，透明图衬淡棋盘格；可同时打开多个预览窗口，关闭主窗口时一并退出

**代码块与表格**

- 代码块语法高亮：支持 rust、python、javascript/typescript、go、c/c++、java、c#、json、sql、html/css、yaml、toml、ini、bash、markdown 等，可手选语言或留空自动识别；顶部语言栏点选切换
- 代码块底部提供「＋ 在代码块下方插入段落」，代码块内按 `Esc` / `Ctrl+Enter` 也可跳到下方新段落
- 表格：菜单「格式 → 表格…」生成 GFM 表格，单元格直接编辑，`Tab` / `Shift+Tab` 跳格、末格 `Tab` 自动补行，右键增删行列与整表；拖动单元格右边线 / 下边线（或先点表格再拖浮层列线 / 行线）即可调整列宽与行高，拖右下角圆点等比调整整表宽度，双击手柄或点「重置尺寸」恢复自适应，尺寸写入 Markdown 注释可往返保留
- 文档附件：菜单「格式 → 附件…」（`Ctrl+Shift+A`）或把文件直接拖进编辑区，在当前光标处挂载附件卡片；附件自动复制到文档同目录 `attachments/`，卡片提供「打开」「另存」按钮，以标准 Markdown 链接保存，导出 HTML 时 20 MB 以内附件一并内嵌；附件复制粘贴：选中卡片 `Ctrl+C` / `Ctrl+X` 把附件文件本身写入系统剪贴板（可粘到资源管理器或其他文档，跨文档自动带入 `attachments/`），也支持粘贴资源管理器复制的文件；文档未保存时也能挂载与粘贴附件（先暂存在 `%APPDATA%\KMark\pending\`，保存时自动搬进文档的 `attachments/`，同名冲突自动改名并同步卡片）

**文档与界面**

- 文件：新建 / 打开 / 保存 / 另存为（原生对话框）；支持双击关联的 `.md` / 命令行传参打开，已运行时再打开新文件会在当前窗口直接切换；「打开文件夹」后侧栏树形列出所有 Markdown 文件并可筛选（子目录默认折叠，只展开当前文件所在路径；程序不记忆上次打开的文件夹，启动后侧栏默认停留在大纲页、文件清单为空）
- 大纲面板：按 H1–H6 列出标题，点击跳转；侧栏宽度可拖动调整并记忆
- 查找栏：输入即高亮，上一个 / 下一个循环跳转并显示 `1/N`
- 导出 HTML（自带排版样式）与导出 PDF（WebView2 `PrintToPdf`，A4 纵向，代码块/表格不跨页）
- 深色 / 浅色主题切换；自动保存草稿（停顿约 1.5 秒写入 `%APPDATA%\KMark\draft.md`）
- 在线更新：启动静默检查 + 「帮助 → 检查更新…」，发现新版后顶栏提示；下载官方安装包并校验大小与 SHA-256，自动提权安装并重启
- 单实例运行；WebView2 初始化异常时自动重建缓存重试并写入 `%APPDATA%\KMark\startup.log`

## 下载与安装

前往 [Releases](../../releases) 页面下载最新版本：

| 文件 | 说明 |
|---|---|
| `KMark-1.5.4-win-x64-Setup.exe` | Windows 安装程序（Inno Setup 打包，带 KMark 数字签名）：默认装到 `C:\Program Files\KMark`，创建快捷方式，登记 `.md` / `.markdown` 的「打开方式」，登记到「设置 → 应用」，缺失 WebView2 时引导安装 |
| `KMark-1.5.4-win-x64.zip` | 绿色版压缩包：解压后双击 `KMark.exe` 即可运行，无需安装 |
| `KMark-CodeSign.cer` / `安装证书.bat` | KMark 自签名代码签名证书及一键导入脚本（可减少 SmartScreen 提示） |

**系统要求**：Windows 10 / 11 x64，系统需有 Microsoft Edge WebView2 运行时（Windows 11 及较新的 Windows 10 已自带）。

**关于数字签名**：KMark 使用自签名证书（`CN=KMark`）签名，未购买商业代码签名证书。首次运行若出现 SmartScreen 提示，可右键以管理员身份运行 `安装证书.bat` 信任该证书，或点击「更多信息 → 仍要运行」。证书只证明「exe 由 KMark 签发且发布后未被改动」，不代表第三方 CA 背书。

详细用法、界面说明与快捷键见 [使用说明.txt](使用说明.txt)。

## 常用快捷键

| 快捷键 | 功能 |
|---|---|
| `Ctrl + N` | 新建 |
| `Ctrl + O` | 打开 |
| `Ctrl + S` | 保存 |
| `Ctrl + Shift + S` | 另存为 |
| `Ctrl + F` | 打开查找栏 |
| `Ctrl + Shift + I` | 插入图片 |
| `Ctrl + Shift + A` | 插入附件 |
| `Ctrl + A` | 全选整篇文档（含代码块与表格） |
| `Ctrl + B` | 加粗 / 取消加粗（光标在粗体内则退出粗体） |
| `Ctrl + I` | 斜体 / 取消斜体 |
| `Ctrl + Z` / `Ctrl + Y` | 撤销 / 重做 |
| `Ctrl + X` / `C` / `V` | 剪切 / 复制 / 粘贴 |
| `Tab` / `Esc` / `Ctrl + Enter` | 代码块内：缩进 / 跳到代码块下方新段落 |
| 行首输入 `# ` / `- ` / `> ` 等 | 即时生成标题 / 列表 / 引用 |

## 从源码构建

环境要求：Windows x64、[Rust 工具链](https://rustup.rs)（stable，MSVC target）以及 Visual Studio Build Tools（C++ 生成工具）。

```bash
git clone https://github.com/k1n9-s/KMark.git
cd KMark
cargo build --release
```

产物位于 `target\release\kmark.exe`，改名 `KMark.exe` 即可直接运行（前端资源与图标已编进 exe）。

### 构建安装程序（可选）

1. 准备 [Inno Setup 7](https://jrsoftware.org/isdl.php)，将其安装目录（含 `ISCC.exe` 与 `Languages\`）放到 `installer\deps\inno\is\`，或设置环境变量 `ISCC` 指向 `ISCC.exe`；
2. 下载微软官方 [WebView2 Evergreen Bootstrapper](https://developer.microsoft.com/microsoft-edge/webview2/) 并存为 `installer\deps\MicrosoftEdgeWebview2Setup.exe`；
3. 在 Git Bash 中执行：

```bash
bash installer/build-inno.sh
```

输出为 `installer/out/KMark-1.5.4-win-x64-Setup.exe`（Inno Setup 内层安装程序）。脚本只打包本地已构建的 `target/release/kmark.exe`，不会自动编译或签名（签名需自备证书与 `signtool`）。

4. 用 `signtool` 签名内层安装程序后，再包一层外壳（`installer/wrapper`，Rust 小工程，需 Rust 工具链）：

```bash
bash installer/build-wrapper.sh
```

外壳会把已签名的内层安装程序内嵌进自身（内层副本保留在 `installer/out/core/`），输出覆盖 `installer/out/KMark-1.5.4-win-x64-Setup.exe`，**交付前需再次对输出的外壳签名**。

> 为什么需要外壳：Inno Setup 7 的外层加载器（SetupLdr）启动时要在 `%TEMP%` 下创建「受保护临时目录」`is-XXXXXXXXXX.tmp`，这要求进程令牌里的 `SeRestorePrivilege` / `SeBackupPrivilege` 处于**已启用**状态；普通双击启动的进程（无论是否经过 UAC 提权）这两个特权默认都是禁用的，会直接报「安装程序无法创建目录 …is-*.tmp。错误 5: 拒绝访问。」并退出。外壳以管理员清单启动，显式启用这些特权后把内嵌的内层安装程序释放到 `%LOCALAPPDATA%\KMark\Setup`（失败时依次尝试 `%APPDATA%\KMark\Setup`、安装包同目录、`%TEMP%\KMarkSetup`），原样透传命令行参数（如在线更新用的 `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /RELAUNCH=1`）、等待其结束、清理临时文件并返回退出码。设置环境变量 `KMARK_SETUP_TRACE=<日志文件路径>` 可让外壳输出诊断日志。

## 项目结构

```
KMark/
├─ src/main.rs            Rust 宿主：主窗口与图片预览窗口、WebView2、单实例与文件转交、文件对话框、图片加载桥接、PDF 导出、在线更新、草稿与设置
├─ web/
│  ├─ index.html          编辑器页面与样式
│  ├─ app.js              Markdown ⇄ HTML 转换、所见即所得输入规则、图片渲染/拖动缩放/双击预览、代码高亮、表格、菜单等
│  └─ viewer.html         图片预览独立窗口页面（缩放、平移、适应窗口 / 1:1、主题跟随）
├─ assets/                icon（.ico/.png）、.rc 版本资源、32×32 窗口图标像素
├─ installer/
│  ├─ KMark.iss           Inno Setup 安装脚本
│  ├─ build-inno.sh       打包脚本（生成内层安装程序）
│  ├─ build-wrapper.sh    外壳打包脚本（把已签名的内层安装程序内嵌进外壳）
│  ├─ wrapper/            安装程序外壳（Rust：启用还原/备份特权 → 释放内层安装程序 → 透传参数运行并清理）
│  ├─ KMark-CodeSign.cer  自签名证书（公钥）
│  ├─ 安装证书.bat         将证书导入受信任根 / 受信任发布者
│  └─ assets/             安装向导位图与图标
├─ THIRD-PARTY-NOTICES.txt  第三方组件许可声明（Rust 依赖清单与许可全文）
├─ 使用说明.txt
├─ Cargo.toml / Cargo.lock / build.rs
└─ LICENSE
```

## 数据目录

| 路径 | 内容 |
|---|---|
| `%APPDATA%\KMark\draft.md` | 自动保存的草稿 |
| `%APPDATA%\KMark\settings.json` | 侧栏宽度、主题等设置（`updateApi` 可覆盖更新源；不保存文件夹路径） |
| `%APPDATA%\KMark\updates\` | 在线更新下载的安装包 |
| `%APPDATA%\KMark\webview-data\` | WebView2 缓存（异常时会自动重建） |
| `%APPDATA%\KMark\startup.log` | 启动异常日志 |

卸载程序默认保留上述数据，交互式卸载时会询问是否一并删除。

## 技术栈与致谢

- 窗口 / 事件循环：[tao](https://crates.io/crates/tao) 0.31
- WebView：[wry](https://crates.io/crates/wry) 0.46（封装 WebView2，使用系统运行时）
- 原生文件对话框：[rfd](https://crates.io/crates/rfd) 0.15
- 其余 Rust 依赖的版本、许可与许可全文见 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)

## 许可证

[MIT](LICENSE) © 2026 k1n9-s

KMark 的源代码、图标与界面素材均为原创；程序不含其他 Markdown 编辑器的源代码、图标、主题或文档素材。随包使用的第三方组件（Rust 依赖、Microsoft WebView2、Inno Setup 安装引擎等）遵循各自许可，详见 `THIRD-PARTY-NOTICES.txt`。
