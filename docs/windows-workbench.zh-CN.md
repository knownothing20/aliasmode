# Windows 环境工作台

此功能由本 Fork 添加，基于 AliasMode 0.1.0-beta.81。工作台用一个原生 Windows 窗口容纳多个独立的 Chromium 窗口。每个环境仍由 AliasMode 管理，保留原来的进程、数据目录和网络设置。工作台不连接 CDP、不写入环境数据库，也不读取网页内容。

## 使用

1. 在 AliasMode 本地模式打开一至四个 AliasMode Chromium 环境。每个环境保留一个主窗口，窗口内可打开多个网页。
2. 使用原版客户端时运行 `dist\aliasmode-workbench.exe`，勾选想组合的环境，点击「进入工作台」。列表为空时先检查环境是否已启动，再点「刷新」。
3. 使用本 Fork 桌面构建时，在环境列表勾选已运行的环境，点击「合并到工作台」。如果部分环境的窗口已经变化，请在选择框中重新核对。
4. 点击环境名切换单窗。「双栏」显示当前和下一个环境，最后一个环境的下一项是第一项。「四格」按列表顺序显示，三个环境时留出一格。
5. 点击「还原窗口」或正常关闭工作台即可拆分。关闭浏览器本身会退出对应环境。变更组合前先还原，再重新选择。

## 范围与限制

- 支持 Windows x64、默认本地数据目录和本版本固定的 AliasMode Chromium。工作台只匹配默认运行时路径以及 `%APPDATA%\com.aliasmode.desktop\profiles\<id>`。暂不接管云环境、迁移后的自定义目录、普通 Chrome、Firefox 或 CloakBrowser。
- 环境标签位于原生窗口外层。新建的弹窗、授权页和拖出的新窗口可能单独显示。主程序、弹窗仍可能有各自的任务栏图标。请正常退出工作台，避免强制终止宿主。
- 同一环境出现多个无所属者的可见窗口时会被跳过。多个实例、权限级别不一致、无响应窗口和应用更新都可能妨碍组合。
- 不会自动修改代理或指纹。多个环境是否共用公网 IP 取决于各自的网络配置。此功能不提供账号之间不可关联的保证。

## 构建与测试

独立工作台使用 Windows 自带的 .NET Framework 64 位编译器和 PowerShell 7。无需打包完整客户端。在项目根目录运行

```powershell
./src-tauri/windows/workbench/build.ps1
```

完整客户端按上游的 Windows 构建流程准备 Bun 1.2.21、Firefox 归档及哈希、Rust 和 Windows 工具链。构建脚本会编译工作台，Tauri 按 Windows 专用配置把程序放在客户端旁。前端或语言文件改动后须重新编译 sidecar。运行开发版之前，注意上游默认应用标识与正式版相同，勿与正式版同时操作真实数据。

```powershell
bun run typecheck
bun test web/workbench.test.ts web/locale-coverage.test.ts web/i18n.test.ts scripts/prepare-windows-bundle.test.ts dashboard-ui.test.ts
./src-tauri/windows/workbench/build.ps1 -Smoke
./src-tauri/target/workbench-test/workbench-test.exe $TestWorkspace
```

最后一条命令需要将 `$TestWorkspace` 设为专用的空白临时工作区路径。测试校验本机已安装的 AliasMode Chromium 可执行文件哈希，使用三个新建的临时数据目录与空白页。只操作本次创建的进程，覆盖窗口发现、切换、焦点、双栏、四格、尺寸调整、进程退出及还原。测试结束后按本机规则处理测试目录。真实账号、登录弹窗、跨屏 DPI、强制终止后的恢复和完整界面操作仍需独立验证。
