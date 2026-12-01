param([Parameter(Mandatory = $true)][string]$Name)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
if ($Name -cnotmatch '^MyCodex-Pilot-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$') { throw 'Invalid Windows gateway directory name.' }

$base = [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::LocalApplicationData)
if ($base -notmatch '^[a-z]:\\') { throw 'Windows gateway requires a local user application data directory.' }
$info = [System.IO.DirectoryInfo]::new($base)
$drive = [System.IO.DriveInfo]::new($info.Root.FullName)
if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -ne 'NTFS') { throw 'Windows gateway requires a fixed NTFS volume.' }
for ($ancestor = $info; $null -ne $ancestor; $ancestor = $ancestor.Parent) {
    if (!$ancestor.Exists -or ($ancestor.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
        throw 'Windows gateway application data path is unavailable or redirected.'
    }
}

$user = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [System.Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($user)
$acl.SetAccessRuleProtection($true, $false)
$inherit = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$rule = [System.Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', $inherit, 'None', 'Allow')
$acl.AddAccessRule($rule)

$directory = [System.IO.Path]::Combine($base, $Name)
# Apply the protected descriptor at creation, before any capability is written.
if (Test-Path -LiteralPath $directory) { throw 'Windows gateway run directory already exists.' }
$created = [System.IO.Directory]::CreateDirectory($directory, $acl)
$actual = $created.GetAccessControl()
$rules = @($actual.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
if (($created.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -or
    !$actual.AreAccessRulesProtected -or !$actual.GetOwner([System.Security.Principal.SecurityIdentifier]).Equals($user) -or
    $rules.Count -ne 1 -or !$rules[0].IdentityReference.Equals($user) -or $rules[0].IsInherited -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    $rules[0].InheritanceFlags -ne $inherit -or $rules[0].PropagationFlags -ne 'None') {
    # An unverified path may be someone else's. No capability has been written.
    throw 'Windows gateway directory ACL could not be verified.'
}
[Console]::WriteLine($created.FullName)
