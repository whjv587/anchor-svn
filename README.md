# AnchorSVN

高性能、流畅的跨平台 **Subversion 1.15** 桌面 GUI 工作台，基于 **Rust + Tauri v2** 构建。默认简体中文，支持一键切换 English。**macOS 版本默认内置完整的自包含 SVN 1.15.0 运行时（无需额外安装 Homebrew 或 `svn` 命令行工具）**，同时支持在偏好设置中手动指定其他/更新版本的 `svn` 可执行文件以快速适配。

## 主要特性

- **开箱即用（内置 SVN 1.15.0）**：
  - `AnchorSVN.app/Contents/Resources/svn/` 内置可重定位的 `svn`、`svnadmin`、全部非系统动态库（`@loader_path` 自包含重定位 + arm64 ad-hoc 签名）以及 HTTPS CA 根证书 `cert.pem`。
  - **无需额外安装 `brew install subversion`**，安装后即可直接检出、提交、创建本地演示仓库与访问 HTTPS 仓库。
- **支持手动指定自定义 SVN 版本（快速适配新版本）**：
  - 在「偏好设置 → SVN 工具引擎」中可随时切换 **内置默认** 与 **自定义路径**。
  - 支持文件选择器手动挑选任意 `svn` 可执行文件、一键选择本机检测到的其他 SVN、严格路径校验（无效路径不会静默回退）。
  - 自动解析 `svn --version --verbose` 动态识别新版本（如未来的 SVN 1.16+）支持的 WC Format、`--compatible-version` 选项与 RA 协议（`http/https`、`svn://`、`file://`）。
- **原生适配 Subversion 1.15.0**：
  - 按需原始副本（`--store-pristine=no|yes`）、WC Format 31/32 检查与升级、磁盘空间占用对比、`cleanup --vacuum-pristines`。
- **主流 SVN 全功能工作流**：
  - 检出、更新、检查远程更新（`-u`）、提交（UTF-8 多行中文）、还原、增删改名、分支/标签、切换/重定位、冲突解决、锁定/解锁、变更集、属性与 `svn:ignore`、逐行追溯（Blame）、仓库浏览器、补丁生成与应用、本地补丁暂存架（Shelves）。
- **分支合并**：
  - 三种方式：合并整个分支、合并指定版本（cherry-pick，也可反向合并来撤销已提交的版本）、合并两处差异。
  - 从列表里选分支、标签或浏览仓库，直接看到哪些版本还没合并。
  - 合并前检查混合版本和未提交的改动，并可预览会改哪些文件、哪里会冲突。
  - 合并后按文件列出结果，可直接进入冲突解决；提交说明自动填好来源和版本列表。

## 下载与安装（macOS）

前往 **[GitHub Releases](https://github.com/whjv587/anchor-svn/releases)** 下载对应安装包（及 `SHA256SUMS.txt`）：

- **`AnchorSVN_0.5.4_aarch64.dmg`**：Apple Silicon（M1 / M2 / M3 / M4）版，内置 `arm64` SVN 1.15.0。
- **`AnchorSVN_0.5.4_x86_64.dmg`**：Intel Mac（x86_64）版，内置 `x86_64` SVN 1.15.0。

1. 双击挂载 `.dmg`，将 `AnchorSVN.app` 拖入 `/Applications` 即可直接使用（**无需额外安装 SVN CLI**）。
2. **未签名应用首次打开提示**：若 macOS Gatekeeper 拦截，在终端执行：
   ```bash
   xattr -cr /Applications/AnchorSVN.app
   ```

## 本地开发与构建

```bash
# 运行 Rust 单元测试与 SVN 1.15 端到端集成测试
cd src-tauri && cargo test

# 构建 Apple Silicon 版 macOS .app 与 .dmg
./scripts/build-macos.sh

# 构建 Universal（arm64 + x86_64）通用版 .app 与 .dmg
SVN_X86_64_BIN=/path/to/x86_64/bin/svn ./scripts/build-macos.sh --universal
```

> 若后续需要 Windows 安装包，可通过 `.github/workflows/release.yml` 手动触发（`workflow_dispatch`）构建。

---

## English Overview

**AnchorSVN** is a fast cross-platform **Apache Subversion 1.15** desktop GUI built with **Rust + Tauri v2**. On macOS Apple Silicon (`arm64`), it ships with a **self-contained built-in SVN 1.15.0 runtime** (no extra CLI installation required) and lets you switch to any custom `svn` binary in Settings to adapt to newer SVN versions immediately.

- Download installers from **[GitHub Releases](https://github.com/whjv587/anchor-svn/releases)**.
- Run `xattr -cr /Applications/AnchorSVN.app` if macOS Gatekeeper flags the unsigned local build.
