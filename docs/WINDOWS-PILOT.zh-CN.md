# Windows 11 x64 源码试用

适用于自愿提供反馈的测试者。准备 Windows 11 x64、当前 Windows 用户已安装的官方 ChatGPT/Codex 桌面应用（`OpenAI.Codex` MSIX）、Git 和 Node.js 24 x64（含 npm）。全程使用非管理员 Windows PowerShell 和机器现有的执行策略。遇到策略拦截就停在该步，记录脱敏错误。官方安装说明和试用进展见 [Windows 安装指南](https://learn.chatgpt.com/docs/windows/windows-app)与 [GitHub PR #1](https://github.com/funkdog/ccodex-release/pull/1)。

## 1. 获取源码并运行定向测试

在空目录中逐条执行。记录 `git rev-parse HEAD` 的输出，后续反馈使用同一个提交号。若构建或测试失败，记录失败，仍可做下节无需构建的只读诊断。

```powershell
git clone --branch codex/mycodex-windows-host-diagnostics --single-branch https://github.com/funkdog/ccodex-release.git
cd ccodex-release
git rev-parse HEAD
node -p "process.version + ' ' + process.arch"
npm.cmd ci
node tools/typescript-task.mjs build
.\tools\Invoke-HeavyTask.ps1 'node --test --test-concurrency=6 tests/windows-current-host-test.mjs tests/windows-gateway-transport-test.mjs'
```

如果另有可信的独立 Windows x64 `codex.exe`，可在当前 PowerShell 中把 `$env:MYCODEX_TEST_WINDOWS_CODEX_EXE` 设为它的绝对路径，再运行最后一条测试命令。该用例使用临时 profile 测试 CLI 版本和 stdio 握手。未设置时将跳过该用例。桌面试用使用官方包内的 CLI。

## 2. 只读诊断

从源码目录执行以下命令。它可在官方应用运行时调用。

```powershell
node platforms/windows/current-host.mjs
```

构建成功后，也可用 `node bridge/desktop-launch.mjs --inspect-windows-host`。记下 `status`、`processState`、`alias.state`、`bundledCli.access` 和可见的官方包身份。若诊断未返回 `package`，可另查当前用户的注册信息。

```powershell
Get-AppxPackage -Name OpenAI.Codex -PackageTypeFilter Main |
    Select-Object Name,Version,Architecture,PackageFamilyName,Publisher,SignatureKind,Status
```

提交 `93ef2cb` 提供只读诊断。只有 PR #1 标明源码试用候选且你检出的提交包含该候选时，才继续下面的启动步骤。首个候选识别的包版本是 `26.1120.6357.0`。`activation-unvalidated` 表示包布局匹配，仍需由试用入口核对启动身份和 CLI 握手。若包版本或身份无法核验，记录状态并通过开始菜单使用官方应用。

## 3. 启动试用并核对原生会话

在试用候选的源码目录补跑启动和网关的定向测试。

```powershell
.\tools\Invoke-HeavyTask.ps1 'node --test --test-concurrency=6 tests/windows-desktop-pilot-test.mjs tests/windows-pilot-gateway-test.mjs'
```

构建和定向测试通过后，用开始菜单打开官方应用，确认登录与历史可见，并确认 Codex 使用 Windows 原生 agent。等正在进行的任务结束，通过应用正常退出，再运行一次只读诊断。继续试用需要 `status` 为 `activation-unvalidated`、`processState` 为 `none-observed`，且 `observedBundledCliCount` 为 `0`。应用或其 CLI 仍在运行，或状态为 `indeterminate` 时，保留现有进程，记录状态后使用开始菜单。

将以下配置存为单独的 `%LOCALAPPDATA%\MyCodexPilot\config.json`，使用无 BOM 的 UTF-8。把 `desktopApp` 换成第 2 步返回的 `package.location`，按 JSON 写法将路径中的 `\` 写成 `\\`。应用继续使用原有账号和 profile。

```json
{
  "configVersion": 1,
  "defaultInstance": "windows-pilot",
  "instances": [
    {
      "id": "windows-pilot",
      "mode": "app-server-gateway",
      "host": "current",
      "desktopApp": "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1120.6357.0_x64__2p2nqsd0c76g0",
      "gateway": { "defaultEngine": null, "engines": [] }
    }
  ]
}
```

如已有可用的外部引擎，将其现有引擎条目填入试用配置的 `gateway.engines`，并把 `defaultEngine` 设为该条目的 `id`。例如，已有可用的 Claude Code 和 Claude Agent SDK 时，可将 `gateway` 替换为下列对象，并填入本机的绝对路径。登录和授权使用外部引擎本身的流程。

```json
{
  "defaultEngine": "claude",
  "engines": [
    {
      "id": "claude",
      "adapter": "claude-code",
      "executable": "C:\\path\\to\\claude.exe",
      "sdkPath": "C:\\path\\to\\@anthropic-ai\\claude-agent-sdk\\sdk.mjs"
    }
  ]
}
```

从开始菜单新开一个普通 Windows PowerShell，进入源码根目录并执行下列命令。启动器会使用系统的 .NET Framework x64 C# 编译器为本次试用编译转接器。试用期间保持该终端开启。

```powershell
node bridge/desktop-launch.mjs --config "$env:LOCALAPPDATA\MyCodexPilot\config.json" --activate --windows-pilot
```

终端通过 `windowsPilot` 报告 `preflight`、`gateway`、`shim-build`、`activate`、`host-identity`、`shim-handshake`、`ready`。默认等待新进程身份 10 秒、原生 app-server 握手 90 秒。窗口出现后，在等待期间打开 Codex。

终端同一条回执出现 `"windowsPilot":"verified"` 和 `"nativeHandshake":true` 时，才记为 CLI marker 通过。启动器已核验本次官方进程使用转接 CLI，以及包内原生 CLI 的 app-server 初始化响应。回执里的 `"rendererVerified":false` 表示界面仍待真机验证。启动失败时记录 `Windows pilot [阶段]` 和首条脱敏错误。

在试用窗口确认原有登录和历史可见，用本地原生 Codex 在新会话里发送一条无敏感内容的消息并等到回复。若平时使用官方云端会话，也核对它仍能按原路径访问。

外部引擎另开一个本地会话。若模型菜单显示已配置的引擎，明确选中该引擎下的模型，发一条无敏感内容的消息并等到一轮回复。记下引擎名和结果。缺少引擎、账号授权或模型菜单无对应选项时，记下所缺的条件。Windows 渲染器与 Squad Studio 的真机验证待补。

## 4. 正常退出并恢复官方启动

等测试会话结束后，通过应用正常退出，等终端报告 `"windowsPilot":"desktop-exited"` 并返回。用同一条命令重开一次，确认 CLI 握手通过、刚才的原生试用会话可见。再次正常退出后，从开始菜单打开官方应用，确认原有登录、历史和窗口正常，原生新会话仍能收到回复。

启动失败或终端报告 `cleanup-pending` 时，如果已经出现应用窗口，先通过应用正常退出，再从开始菜单恢复。若退出后诊断仍报告正在运行或无法确认身份，记录复现条件和诊断状态。

## 5. 反馈到 PR #1

在 PR #1 的 Conversation 留一条评论。填写已有的结果，受阻或未执行的项目填写原因。[打开 PR #1](https://github.com/funkdog/ccodex-release/pull/1)

```text
源码提交 / Windows build / Node 版本及架构：
官方包版本、架构、包族、Publisher、SignatureKind：
构建及定向测试（通过 / 失败 / 跳过）：
诊断 status / processState（退出前后）/ alias.state / bundledCli.access：
试用启动 / 最后阶段 / CLI marker（verified 与 nativeHandshake）：
原生登录 / 历史 / 聊天 / 云端会话：
外部引擎名称和单轮回复结果：
正常退出 / 重开试用 / 开始菜单恢复：
失败步骤和首条脱敏错误：
```

只摘录以上字段。请删去用户名、账户标识、本机路径、PID、凭据和会话内容，避免粘贴完整的诊断、配置、marker、日志或截图。
