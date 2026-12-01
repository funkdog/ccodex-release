# Windows 11 x64 官方 Desktop 宿主

自愿测试者可从公开 PR 分支运行只读诊断和定向测试，按步骤提供脱敏结果。见 [Windows 11 x64 源码试用](../WINDOWS-PILOT.zh-CN.md)。

## 发行与启动证据

OpenAI 当前的 Windows 安装指南指向 Microsoft Store 产品 `9PLM9XGG6VKS`。企业部署指南另有官方 x64 和 ARM64 MSIX，列出的 Windows 包名为 `OpenAI.Codex`。原 ChatGPT Windows 帮助页中的 Store 产品 `9NT1R1C2HH7J` 属于另一发行线。诊断从当前用户的 AppX 注册查找宿主。参见 [Windows 安装指南](https://learn.chatgpt.com/docs/windows/windows-app)、[企业部署指南](https://learn.chatgpt.com/docs/enterprise/windows-deployment)和 [原 Windows 应用帮助页](https://help.openai.com/en/articles/9982051-using-the-chatgpt-windows-app)。

2026-12-01 通过 HTTPS Range 读取[官方 x64 MSIX](https://persistent.oaistatic.com/codex-app-prod/ChatGPT-x64.msix) 的 ZIP 目录与 `AppxManifest.xml`。当时的 ETag 为 `"0x8DF4A9FC2D1897A"`，清单 SHA-256 为 `bed3e533fb17f93b2116edb5953aeedf6bb36d649092df75b3d4b50a416b0887`。公开包检查提供静态证据，安装注册和实际运行进程由 Windows 诊断采集。

| 字段 | 公开 x64 包观测 |
| --- | --- |
| 包版本 | `26.1120.6357.0` |
| Identity / Publisher | `OpenAI.Codex` / `CN=50BDFD77-8903-4850-9FFE-6E8522F64D5B` |
| 包族与 App ID | `OpenAI.Codex_2p2nqsd0c76g0` / `App` |
| 主应用入口 | `app/ChatGPT.exe`，`Windows.FullTrustApplication`，声明 `runFullTrust` |
| 主应用执行别名 | `chatgpt-desktop.exe` |
| 包内文件 | `app/resources/codex.exe`、`app/resources/app.asar`、`app/Codex.exe` |

Microsoft 文档提供两种保留 MSIX 激活语义的入口。AUMID `OpenAI.Codex_2p2nqsd0c76g0!App` 可用于常规激活，`IApplicationActivationManager` 的参数没有进程环境块。执行别名支持命令行激活，包族专用路径为 `%LOCALAPPDATA%\Microsoft\WindowsApps\OpenAI.Codex_2p2nqsd0c76g0\chatgpt-desktop.exe`。普通别名可由其他包抢占或由用户停用。Win32 `CreateProcessW` 接受进程环境块。还要在 Windows 实测通过包族别名激活时，新宿主是否继承该环境，实际 PID、包身份和用户数据重定向是否符合预期。参见 [MSIX 命令行激活](https://devblogs.microsoft.com/insidemsix/activation-via-command-line/)、[AUMID 激活 API](https://learn.microsoft.com/en-us/windows/win32/api/shobjidl_core/nf-shobjidl_core-iapplicationactivationmanager-activateapplication)和 [CreateProcessW](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-createprocessw)。

Windows 上包内 CLI 的外部可读性和可执行性独立判断。官方文档提供单独安装的 Windows Codex CLI，公开协议支持 `codex app-server --listen stdio://`。包注册、文件可读、CLI 握手和 Desktop 选用 CLI 是四个独立的观测。OpenAI 官方仓库中有用户报告 Windows 版读取 `CODEX_CLI_PATH`，其中涵盖 WSL 误选和包内执行遭拒。报告可作为核对路径的线索，Windows 原生和 WSL 仍分别验收。参见 [Windows CLI 部署](https://learn.chatgpt.com/docs/enterprise/windows-deployment)、[app-server 协议](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)、[启动环境报告](https://github.com/openai/codex/issues/28086)和 [包内 CLI 执行权限报告](https://github.com/openai/codex/issues/29365)。

## 只读检查

在目标 Windows 用户的非提升 PowerShell 中，从源码根目录执行。使用系统 Windows PowerShell 和现有脚本执行策略。

```powershell
Get-AppxPackage -Name OpenAI.Codex -PackageTypeFilter Main |
    Select-Object Name,PackageFullName,PackageFamilyName,Architecture,Publisher,SignatureKind,Status,InstallLocation
Get-StartApps | Where-Object AppID -eq 'OpenAI.Codex_2p2nqsd0c76g0!App'
node platforms/windows/current-host.mjs
```

从源码编译后，`node bridge/desktop-launch.mjs --inspect-windows-host` 提供相同诊断。已有 `host: "current"` 的配置时，可用 `node bridge/desktop-launch.mjs --config <绝对路径> --inspect-only` 核对 `desktopApp` 是否指向注册位置或声明的应用入口。诊断以当前用户的包注册及清单为来源，并从同一进程句柄查询包全名、AUMID、映像路径和创建时间。没有权限查询的候选进程，以及同包族中身份不一致的进程，标记为 `indeterminate`。读取别名目录项仅提供存在性线索。报告不包含进程命令行、环境、会话或账号数据。参见 [Get-AppxPackage](https://learn.microsoft.com/en-us/powershell/module/appx/get-appxpackage)、[Get-AppxPackageManifest](https://learn.microsoft.com/en-us/powershell/module/appx/get-appxpackagemanifest)和 [Win32 进程包身份 API](https://learn.microsoft.com/en-us/windows/win32/appxpkg/functions)。

`activation-unvalidated` 表示公开包布局匹配。显式试用还需核验新进程的官方包身份和 CLI 握手。未知版本、架构、App ID 或发行形态各自有诊断。禁止把 Windows 路径送入 macOS 的 UI 版本表，或在 Windows 当前宿主上使用 macOS 的 shell shim。

## 可重复验证

```powershell
node tools/typescript-task.mjs build
.\tools\Invoke-HeavyTask.ps1 'node --test --test-concurrency=6 tests/windows-current-host-test.mjs tests/windows-gateway-transport-test.mjs'
```

要验证独立安装的原生 Windows CLI，在当前 PowerShell 会话把 `MYCODEX_TEST_WINDOWS_CODEX_EXE` 指向其可信 `codex.exe` 的绝对路径，再执行第二条命令。此测试在临时 profile 中只运行 `--version` 与 app-server 握手，最后关闭所创建的子进程。共享 IPC 测试使用一次性端点，验证令牌、代次、关闭和同名重开。实际端点是 Windows 命名管道或 Unix socket，取决于运行测试的系统。

Windows Desktop 接入需要真机补齐以下证据。

1. 在用户安排的正常退出前后运行只读诊断。由标准用户在新的启动环境中，通过包族专用别名只传入一个无敏感值的测试环境标记。核对新 PID、创建时间、AUMID 和进程中该标记。已有运行实例继续由用户决定何时退出。
2. 验证已登记版本在 Windows 原生模式读取进程级 `CODEX_CLI_PATH` 时的 CLI 选择、调用参数、文件访问和进程退出行为。为其准备经过验证的可执行转接入口。保留原生 profile 选择和云端/WebSocket 路由。
3. 为真实 gateway 验证当前用户的 Windows ACL、端点归属及服务退出回收。现有 Desktop backend 使用 Unix 文件权限、文件系统 socket 与 shell shim。命名管道的握手测试仅使用共享 IPC 协议；产品需要独立的 Windows 端点权限证明。参见 [Node IPC 生命周期](https://nodejs.org/download/release/v24.22.2/docs/api/net.html)和 [Windows 命名管道权限](https://learn.microsoft.com/en-us/windows/win32/ipc/named-pipe-security-and-access-rights)。
4. 用同一已识别版本确认原生历史与会话、云端路线、显式选择的一路外部引擎、MCP 和 Squad Studio。正常退出并重开增强入口后再走一次普通 Start 菜单启动，核对签名、原 profile、历史、窗口以及增强环境恢复情况。ARM64 独立执行。
