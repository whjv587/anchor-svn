# AnchorSVN

高性能、流畅的跨平台 **Subversion 1.15** 桌面 GUI 工作台，基于 **Rust + Tauri v2** 构建。默认简体中文，支持一键切换 English，优先适配 macOS（Apple Silicon `arm64`），代码架构已预留 Windows 适配层。

## 主要特性

- **原生适配 Subversion 1.15.0**：
  - **按需原始副本（Pristines on Demand）**：检出支持 `--store-pristine=no|yes`，可减少约 50% `.svn/pristine` 磁盘占用。
  - **多工作副本格式兼容**：直接解析 `svn info --xml` 中的 `<wc-format>`（Format 31 / 32）、`<wc-compatible-version>` 与 `<store-pristine>`，支持 `checkout` / `upgrade --compatible-version=1.15|1.14|1.8`。
  - **磁盘空间检查器**：可视化对比工作区文件、`.svn/pristine` 缓存与元数据占用，支持 `cleanup --vacuum-pristines`。
- **主流 SVN 全功能工作流**：
  - 检出、更新、检查远程更新（`-u`）、提交（支持历史提交说明与多行中文 UTF-8）、还原、添加、删除/保留本地删除、重命名/移动。
  - 分支/标签（Copy）、合并（支持 **Dry-Run 试运行预览**）、切换（Switch）、重定位（Relocate）、冲突解决。
  - 锁定/解锁、变更集（Changelist）、属性管理与 `svn:ignore`、逐行追溯（Blame）、仓库浏览器（远程新建目录/删除/预览/导出）、补丁生成与应用、本地补丁暂存架（Shelves）。
- **高性能与原生体验**：
  - 所有 SVN 命令执行、XML 解析、字词级行内 Diff（`similar`）、图片并排对比、文件变更监听（`notify` 防抖）均在 Rust 端异步运行。
  - 原生 macOS `WKWebView` 渲染、透明叠加标题栏、流畅中文输入法、浅色/深色/跟随系统主题、密码 `--password-from-stdin` 脱敏与可取消任务。

## 下载与安装（macOS Apple Silicon）

前往 **[GitHub Releases](https://github.com/whjv587/anchor-svn/releases)** 下载最新版 `AnchorSVN_0.1.0_aarch64.dmg`（及对应 `SHA256SUMS.txt`）。

1. **前置依赖**：确保本机已安装 Subversion 1.15 CLI：
   ```bash
   brew install subversion
   svn --version --quiet   # 确认 >= 1.15.0
   ```
2. **安装应用**：打开 `.dmg`，将 `AnchorSVN.app` 拖入 `/Applications`。
3. **未签名应用首次打开提示**：由于当前本地构建未进行 Apple Developer 签名与公证，若 macOS Gatekeeper 拦截，可在终端执行：
   ```bash
   xattr -cr /Applications/AnchorSVN.app
   ```

## 本地开发与构建

```bash
# 运行 Rust 单元测试与 SVN 1.15 端到端集成测试
cd src-tauri && cargo test

# 构建 macOS .app 与 .dmg 安装包
./scripts/build-macos.sh
```

> 若后续需要 Windows 安装包，可通过 `.github/workflows/release.yml` 的手动触发（`workflow_dispatch`）构建 macOS / Windows 产物。

---

## English Overview

**AnchorSVN** is a fast, native-feeling cross-platform **Apache Subversion 1.15** desktop GUI built with **Rust + Tauri v2** (React/TypeScript frontend), prioritizing macOS Apple Silicon (`arm64`) with Windows support ready in the backend layer.

- Full SVN 1.15 support: Pristines on Demand (`--store-pristine=no`), WC Format 31/32 inspection and upgrade (`--compatible-version`), disk usage breakdown, and `cleanup --vacuum-pristines`.
- Download installers from **[GitHub Releases](https://github.com/whjv587/anchor-svn/releases)** (install `brew install subversion` first on macOS; run `xattr -cr /Applications/AnchorSVN.app` if Gatekeeper warns about an unsigned build).
