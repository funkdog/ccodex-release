# Current-user Windows evidence only. Never activate an MSIX application.
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)

function Read-AppEntry($package) {
    try {
        $manifest = Get-AppxPackageManifest -Package $package.PackageFullName
        $apps = @($manifest.SelectNodes("/*[local-name()='Package']/*[local-name()='Applications']/*[local-name()='Application'][@Id='App']"))
        if ($apps.Count -ne 1) { return $null }
        $app = $apps[0]
        $aliases = @(
            foreach ($node in $app.SelectNodes("./*[local-name()='Extensions']/*[local-name()='Extension'][@Category='windows.appExecutionAlias']")) {
                foreach ($declared in $node.SelectNodes("./*[local-name()='AppExecutionAlias']/*[local-name()='ExecutionAlias']")) {
                    @{
                        name = $declared.GetAttribute('Alias')
                        executable = $node.GetAttribute('Executable')
                        entryPoint = $node.GetAttribute('EntryPoint')
                    }
                }
            }
        )
        return @{ executable = $app.GetAttribute('Executable'); entryPoint = $app.GetAttribute('EntryPoint'); aliases = $aliases }
    } catch { return $null }
}

function Read-FileAccess([string]$file) {
    try {
        $stream = [IO.File]::Open($file, [IO.FileMode]::Open, [IO.FileAccess]::Read,
            ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        $stream.Dispose()
        return 'readable'
    } catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] { return 'missing' }
    catch [UnauthorizedAccessException] { return 'access-denied' }
    catch { return 'unreadable' }
}

$installed = @(Get-AppxPackage -Name 'OpenAI.Codex' -PackageTypeFilter Main)
$packages = @(
    foreach ($package in $installed) {
        $entry = @{
            family = [string]$package.PackageFamilyName
            fullName = [string]$package.PackageFullName
            location = [string]$package.InstallLocation
            publisher = [string]$package.Publisher
            signatureKind = [string]$package.SignatureKind
            developmentMode = $package.IsDevelopmentMode
            architecture = [string]$package.Architecture
            version = [string]$package.Version
            status = [string]$package.Status
            app = Read-AppEntry $package
        }
        if ($entry.family -eq 'OpenAI.Codex_2p2nqsd0c76g0' -and $entry.signatureKind -eq 'Store' -and
            $entry.developmentMode -eq $false -and $entry.location -match '^[a-z]:[\\/]') {
            $entry.cliAccess = Read-FileAccess (Join-Path $entry.location 'app\resources\codex.exe')
            $entry.archiveAccess = Read-FileAccess (Join-Path $entry.location 'app\resources\app.asar')
        }
        $entry
    }
)

# Query the image, package, application and birth through one handle. An
# executable name only selects which PIDs to query, and no command lines are read.
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class MyCodexPackageProcess {
    private const uint QueryLimitedInformation = 0x1000;
    private const int InvalidParameter = 87, NoPackage = 15700, NoApplication = 15703;

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    private static extern bool QueryFullProcessImageName(SafeProcessHandle handle, int flags, StringBuilder image, ref int length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetProcessTimes(SafeProcessHandle handle, out long birth, out long exit, out long kernel, out long user);
    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int GetPackageFullName(SafeProcessHandle handle, ref int length, StringBuilder value);
    [DllImport("kernel32.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
    private static extern int GetApplicationUserModelId(SafeProcessHandle handle, ref int length, StringBuilder value);

    public sealed class Identity {
        public int pid { get; set; }
        public string fullName { get; set; }
        public string executable { get; set; }
        public string aumid { get; set; }
        public string lifetime { get; set; }
    }

    public static Identity Query(int pid) {
        using (var handle = OpenProcess(QueryLimitedInformation, false, pid)) {
            if (handle.IsInvalid) {
                int error = Marshal.GetLastWin32Error();
                if (error == InvalidParameter) return null;
                throw new Win32Exception(error);
            }
            var package = new StringBuilder(256);
            int length = package.Capacity;
            int errorCode = GetPackageFullName(handle, ref length, package);
            if (errorCode == NoPackage) return null;
            if (errorCode != 0) throw new Win32Exception(errorCode);
            string fullName = package.ToString();
            if (!fullName.StartsWith("OpenAI.Codex_", StringComparison.OrdinalIgnoreCase) ||
                !fullName.EndsWith("_2p2nqsd0c76g0", StringComparison.OrdinalIgnoreCase)) return null;

            var image = new StringBuilder(32768);
            length = image.Capacity;
            if (!QueryFullProcessImageName(handle, 0, image, ref length)) throw new Win32Exception(Marshal.GetLastWin32Error());
            var application = new StringBuilder(256);
            length = application.Capacity;
            errorCode = GetApplicationUserModelId(handle, ref length, application);
            if (errorCode != 0 && errorCode != NoApplication) throw new Win32Exception(errorCode);
            long birth, exit, kernel, user;
            if (!GetProcessTimes(handle, out birth, out exit, out kernel, out user)) throw new Win32Exception(Marshal.GetLastWin32Error());
            return new Identity {
                pid = pid, fullName = fullName, executable = image.ToString(),
                aumid = errorCode == 0 ? application.ToString() : null,
                lifetime = "windows:" + DateTime.FromFileTimeUtc(birth).Ticks
            };
        }
    }
}
'@

$unreadable = 0
$observed = @(
    foreach ($image in @('ChatGPT', 'Codex')) {
        foreach ($candidate in [Diagnostics.Process]::GetProcessesByName($image)) {
            try {
                $identity = [MyCodexPackageProcess]::Query($candidate.Id)
                if ($null -ne $identity) { $identity }
            }
            catch { $unreadable += 1 }
            finally { $candidate.Dispose() }
        }
    }
)
$aliasPresent = $null
try {
    $local = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
    if ($local) {
        $aliasItem = Get-Item -LiteralPath (Join-Path $local 'Microsoft\WindowsApps\OpenAI.Codex_2p2nqsd0c76g0\chatgpt-desktop.exe') -Force
        $aliasPresent = -not $aliasItem.PSIsContainer
    }
} catch [System.Management.Automation.ItemNotFoundException] { $aliasPresent = $false }
catch {}

@{
    schemaVersion = 1
    osArchitecture = [string][Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    productType = [string][Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\SYSTEM\CurrentControlSet\Control\ProductOptions', 'ProductType', '')
    packages = @($packages)
    processes = @($observed)
    unreadableProcesses = $unreadable
    aliasPresent = $aliasPresent
} | ConvertTo-Json -Depth 8 -Compress
