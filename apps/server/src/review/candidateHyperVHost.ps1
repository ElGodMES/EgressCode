param([Parameter(Mandatory = $true)] $Data)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$WarningPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'

function Send-Result($Value) {
    [Console]::WriteLine(($Value | ConvertTo-Json -Compress -Depth 12))
}

$module = Join-Path $PSHOME 'Modules\Hyper-V\Hyper-V.psd1'
if (-not [IO.File]::Exists($module)) {
    # Current Windows client builds ship the module in a versioned subdirectory instead.
    $moduleRoot = Join-Path $PSHOME 'Modules\Hyper-V'
    $versioned = @(Get-ChildItem -LiteralPath $moduleRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { [IO.File]::Exists((Join-Path $_.FullName 'Hyper-V.psd1')) } |
        Sort-Object { [version] $_.Name } -Descending)
    if ($versioned.Count -ne 0) { $module = Join-Path $versioned[0].FullName 'Hyper-V.psd1' }
}
if (-not [IO.File]::Exists($module) -or -not (Get-Service -Name vmms -ErrorAction SilentlyContinue)) {
    Send-Result @{ cleanup = $true; error = 'Hyper-V management module or VMMS service is not installed.' }
    return
}
try {
    Import-Module $module
    if ((Get-Service -Name vmms).Status -ne 'Running') { throw 'VMMS not running' }
    $null = Get-VMHost
} catch {
    Send-Result @{ cleanup = $true; error = 'Hyper-V VMMS is not running or the worker lacks Hyper-V management access.' }
    return
}
if ($Data.mode -eq 'preflight') {
    Send-Result @{ cleanup = $true }
    return
}
if ($Data.mode -notin @('run', 'cleanup', 'paths')) { throw 'Invalid trusted worker operation.' }

function Assert-NativePath([string] $LiteralPath, [bool] $Directory) {
    $canonical = [IO.Path]::GetFullPath($LiteralPath)
    if ($canonical -notmatch '^[A-Z]:\\' -or $canonical -ine $LiteralPath) {
        throw 'Expected a canonical local path.'
    }
    $cursor = $canonical
    $first = $true
    while ($cursor) {
        $attributes = [IO.File]::GetAttributes($cursor)
        if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
            (($attributes -band [IO.FileAttributes]::Directory) -ne 0) -ne ($Directory -or -not $first)) {
            throw 'Reparse points and unexpected file types are not supported.'
        }
        $first = $false
        $cursor = [IO.Path]::GetDirectoryName($cursor)
    }
}

function Assert-OpenDigest([IO.FileStream] $Handle, [string] $Expected) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $actual = [BitConverter]::ToString($sha.ComputeHash($Handle)).Replace('-', '').ToLowerInvariant()
        if ($actual -cne $Expected) { throw 'Backing object digest mismatch.' }
    } finally {
        $sha.Dispose()
    }
}

function Open-AllocationLock([string] $Directory) {
    [IO.File]::Open((Join-Path $Directory 'allocation.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
}

function Wait-AllocationLock([string] $Directory) {
    $waiting = [Diagnostics.Stopwatch]::StartNew()
    while ($true) {
        try {
            return (Open-AllocationLock $Directory)
        } catch [IO.IOException] {
            if (($_.Exception.HResult -band 0xFFFF) -notin @(32, 33) -or
                $waiting.ElapsedMilliseconds -ge 10000) { throw }
            Start-Sleep -Milliseconds 100
        }
    }
}

function Write-VMJournal([string] $Directory, [Guid] $Id) {
    $journal = [IO.File]::Open((Join-Path $Directory 'vm-id'), 'CreateNew', 'Write', 'Read')
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes($Id.ToString('D'))
        $journal.Write($bytes, 0, $bytes.Length)
        $journal.Flush($true)
    } finally {
        $journal.Dispose()
    }
}

function New-DirectPipeline([PowerShell] $Pipeline, [Guid] $Id, [PSCredential] $Credential) {
    $null = $Pipeline.AddCommand('New-PSSession').AddParameter('VMId', $Id).
        AddParameter('Credential', $Credential).AddParameter('ErrorAction', 'Stop')
}

function Test-DirectBootError($ErrorRecord) {
    # PS Direct uses this transport error while the guest service is still booting.
    # Do not retry binding errors, bad credentials, or unrecognized failures.
    $null -ne $ErrorRecord -and
        $ErrorRecord.Exception -is [System.Management.Automation.Remoting.PSRemotingTransportException] -and
        $ErrorRecord.Exception.Message -match 'A remote session might have ended[.]?\s*$'
}

function Write-SealedIso([string] $Source, [string] $Path) {
    Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class EcIsoStream {
    public static void Write(object source, string path, long length) {
        IStream stream = (IStream)source;
        byte[] buffer = new byte[1024 * 1024];
        IntPtr read = Marshal.AllocHGlobal(sizeof(int));
        try {
            using (var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
                while (file.Length != length) {
                    int count = (int)Math.Min(buffer.Length, length - file.Length);
                    stream.Read(buffer, count, read);
                    int actual = Marshal.ReadInt32(read);
                    if (actual <= 0 || actual > count) throw new IOException("Incomplete optical image.");
                    file.Write(buffer, 0, actual);
                }
                file.Flush(true);
            }
        } finally {
            Marshal.FreeHGlobal(read);
        }
    }
}
'@
    $layout = New-Object -ComObject IMAPI2FS.MsftFileSystemImage
    # DVD-R capacity and UDF preserve mixed case, Unicode and long file names.
    $layout.ChooseImageDefaultsForMediaType(6)
    $layout.FileSystemsToCreate = 4
    $layout.VolumeName = 'ECSEALED'
    $layout.WorkingDirectory = [IO.Path]::GetDirectoryName($Path)
    $layout.Root.AddTree($Source, $false)
    $image = $layout.CreateResultImage()
    if ($image.BlockSize -ne 2048 -or $image.TotalBlocks -le 0) { throw 'Invalid optical image length.' }
    [EcIsoStream]::Write($image.ImageStream, $Path, ([long] $image.BlockSize * $image.TotalBlocks))
}

function Get-OwnedVM([Guid] $Id, [string] $Name, [string] $Directory) {
    $matches = @(Get-VM | Where-Object Id -EQ $Id)
    if ($matches.Count -gt 1) { throw 'VM lookup is ambiguous.' }
    if ($matches.Count -eq 1) {
        $location = [IO.Path]::GetFullPath($matches[0].ConfigurationLocation)
        if ($matches[0].Name -cne $Name -or
            ($location -ine $Directory -and -not $location.StartsWith(($Directory + '\'), [StringComparison]::OrdinalIgnoreCase))) {
            throw 'Tracked VM is outside the private run directory.'
        }
        return $matches[0]
    }
}

function Remove-OwnedVM([Guid] $Id, [string] $Name, [string] $Directory) {
    $owned = Get-OwnedVM $Id $Name $Directory
    if ($null -ne $owned) {
        if ($owned.State -ne 'Off') { Stop-VM -VM $owned -TurnOff -Force }
        Remove-VM -VM $owned -Force
    }
    if ($null -ne (Get-OwnedVM $Id $Name $Directory)) { throw 'VM still exists.' }
}

function Get-OperatorDescriptor([string] $Path, [bool] $Directory) {
    [Security.AccessControl.RawSecurityDescriptor]::new([EcOperatorPath]::ReadDescriptor($Path, $Directory), 0)
}

function Assert-OperatorAcl([string] $Path, [bool] $Directory, [string[]] $Allowed, [bool] $Leaf) {
    $raw = Get-OperatorDescriptor $Path $Directory
    if ($null -eq $raw.Owner -or $raw.Owner.Value -notin $Allowed -or $null -eq $raw.DiscretionaryAcl) {
        throw 'Untrusted owner or missing operator path DACL.'
    }
    # Generic write/all, DELETE, WRITE_DAC/OWNER, DELETE_CHILD and mutable data/attributes.
    # Ancestors may allow creating sibling directories, but not replacing existing entries.
    $mutable = if ($Leaf) { 0x500D0156 } else { 0x500D0152 }
    foreach ($ace in $raw.DiscretionaryAcl) {
        if ($ace -isnot [Security.AccessControl.QualifiedAce]) { throw 'Unsupported operator path DACL.' }
        if (-not $Leaf -and $ace.AceFlags.HasFlag([Security.AccessControl.AceFlags]::InheritOnly)) { continue }
        if ($ace.AceQualifier -eq 'AccessAllowed' -and ($ace.AccessMask -band $mutable) -ne 0 -and
            $ace.SecurityIdentifier.Value -notin $Allowed) {
            throw 'Non-operator principal can modify or replace an operator file or directory.'
        }
    }
}

function Assert-ProtectedNativePath([string] $LiteralPath, [bool] $Directory) {
    $canonical = [IO.Path]::GetFullPath($LiteralPath)
    if ($canonical -notmatch '^[A-Z]:\\[^:*?"<>|\x00-\x1f/]+$' -or
        -not [string]::Equals($canonical, $LiteralPath, [StringComparison]::OrdinalIgnoreCase)) {
        throw 'Expected a canonical local operator path.'
    }
    if (-not ('EcOperatorPath' -as [type])) {
        Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;

public static class EcOperatorPath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint QueryDosDevice(string device, StringBuilder target, int capacity);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security,
        uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern uint GetFinalPathNameByHandle(SafeFileHandle file, StringBuilder path, int capacity, uint flags);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetFileInformationByHandleEx(SafeFileHandle file, int type, out ulong attributesAndTag, uint size);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool GetKernelObjectSecurity(SafeFileHandle file, uint information, [Out] byte[] buffer,
        int length, out int needed);

    public static bool IsPhysical(string drive) {
        var target = new StringBuilder(32768);
        return QueryDosDevice(drive, target, target.Capacity) != 0 &&
            System.Text.RegularExpressions.Regex.IsMatch(target.ToString(), @"^\\Device\\HarddiskVolume[0-9]+$");
    }

    public static byte[] ReadDescriptor(string path, bool directory) {
        // READ_CONTROL | FILE_READ_ATTRIBUTES | FILE_READ_DATA, share read, no leaf reparse traversal.
        using (var file = CreateFile(path, 0x20081, 1, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero)) {
            if (file.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
            ulong attributesAndTag;
            if (!GetFileInformationByHandleEx(file, 9, out attributesAndTag, 8))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if ((attributesAndTag & 0x400) != 0 || ((attributesAndTag & 0x10) != 0) != directory)
                throw new IOException("Reparse points and unexpected operator path types are not supported.");
            var target = new StringBuilder(32768);
            uint length = GetFinalPathNameByHandle(file, target, target.Capacity, 0);
            if (length == 0 || length >= target.Capacity ||
                !String.Equals(@"\\?\" + path, target.ToString(), StringComparison.Ordinal))
                throw new IOException("Operator path uses a filesystem alias.");

            // Read the owner and DACL from the same non-delete-sharing handle as the attributes.
            int needed;
            GetKernelObjectSecurity(file, 5, null, 0, out needed);
            if (Marshal.GetLastWin32Error() != 122 || needed < 20 || needed > 131072)
                throw new IOException("Operator path security descriptor could not be sized.");
            byte[] descriptor = new byte[needed];
            if (!GetKernelObjectSecurity(file, 5, descriptor, descriptor.Length, out needed))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            return descriptor;
        }
    }
}
'@
    }
    $root = [IO.Path]::GetPathRoot($canonical)
    $drive = [IO.DriveInfo]::new($root)
    if (-not [EcOperatorPath]::IsPhysical($root.Substring(0, 2)) -or
        $drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -cne 'NTFS') {
        throw 'Operator paths require a directly mounted local fixed NTFS volume.'
    }
    $allowed = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, 'S-1-5-18', 'S-1-5-32-544',
        'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464') # Windows TrustedInstaller
    $components = $canonical.Substring($root.Length).Split('\')
    # With each parent secured first, an untrusted SID can neither redirect it nor unlink its child.
    $cursor = $root
    Assert-OperatorAcl $cursor $true $allowed $false
    for ($index = 0; $index -lt $components.Length; $index++) {
        $component = $components[$index]
        if (-not $component -or $component -match '[ .]$') { throw 'Noncanonical operator path component.' }
        $cursor = [IO.Path]::Combine($cursor, $component)
        $leaf = $index -eq ($components.Length - 1)
        Assert-OperatorAcl $cursor ($Directory -or -not $leaf) $allowed $leaf
    }
}

function Assert-PrivateDirectory([string] $Directory) {
    Assert-ProtectedNativePath $Directory $true
}

if ($Data.mode -eq 'paths') {
    try {
        Assert-PrivateDirectory $Data.host.workRoot
        Assert-PrivateDirectory $Data.host.imageRoot
        Assert-ProtectedNativePath $Data.host.credentialFile $false
        Assert-ProtectedNativePath $Data.host.supervisorFile $false
        Assert-ProtectedNativePath $Data.host.guestHelperFile $false
        Send-Result @{ cleanup = $true }
    } catch {
        Send-Result @{ cleanup = $true; error = 'Use canonical local NTFS Hyper-V operator paths with protected entries and private working directories.' }
    }
    return
}

if ($Data.mode -eq 'cleanup') {
    try {
        $directory = $Data.directory
        Assert-PrivateDirectory $Data.workRoot
        Assert-PrivateDirectory $directory
        if ([IO.Path]::GetDirectoryName($directory) -ine $Data.workRoot -or
            [IO.Path]::GetFileName($directory) -cnotmatch '^ec-candidate-[A-Za-z0-9]+$') {
            throw 'Invalid cleanup path.'
        }
        $name = 'ec-candidate-' + [Guid]::ParseExact($Data.invocationId, 'D').ToString('D')
        $journal = Join-Path $directory 'vm-id'
        if (-not [IO.File]::Exists((Join-Path $directory 'abort'))) { throw 'Run is not canceled.' }
        $allocation = Wait-AllocationLock $directory
        try {
            if ([IO.File]::Exists($journal)) {
                Assert-NativePath $journal $false
                $ownedId = [Guid]::ParseExact([IO.File]::ReadAllText($journal), 'D')
                Remove-OwnedVM $ownedId $name $directory
            } elseif (@(Get-VM | Where-Object Name -CEQ $name).Count -ne 0) {
                throw 'An unjournaled VM matched the invocation name.'
            }
        } finally {
            $allocation.Dispose()
        }
        Send-Result @{ cleanup = $true }
    } catch {
        Send-Result @{ cleanup = $false; error = 'Hyper-V VM destruction could not be confirmed. The run directory was retained.' }
    }
    return
}

$request = $Data.request
$directory = $Data.directory
$watch = [Diagnostics.Stopwatch]::StartNew()
$abortFile = Join-Path $directory 'abort'

function Assert-Active {
    if ([IO.File]::Exists($abortFile)) { throw 'Candidate stage cancellation requested.' }
    if ($watch.ElapsedMilliseconds -ge $request.limits.lifetimeMs) { throw 'Candidate stage deadline elapsed.' }
}

$vmId = $null
$session = $null
$direct = $null
$isoPin = $null
$remoteJob = $null
$pin = $null
$credentialPin = $null
$commandTimeoutElapsedMs = $null
$phase = 'Hyper-V operator paths, image, or credentials are invalid.'
$result = @{ cleanup = $false }
try {
    $runId = [Guid]::ParseExact($request.invocationId, 'D')
    $vmName = 'ec-candidate-' + $runId.ToString('D')
    Assert-PrivateDirectory $Data.host.workRoot
    Assert-PrivateDirectory $directory
    Assert-PrivateDirectory $Data.host.imageRoot
    Assert-ProtectedNativePath $Data.host.credentialFile $false
    if ([IO.Path]::GetDirectoryName($directory) -ine $Data.host.workRoot -or
        [IO.Path]::GetFileName($directory) -cnotmatch '^ec-candidate-[A-Za-z0-9]+$' -or
        $request.imageDigest -cnotmatch '^[0-9a-f]{64}$') { throw 'Invalid run location.' }

    $credentialPin = [IO.File]::Open($Data.host.credentialFile, 'Open', 'Read', 'Read')
    $credential = Import-Clixml -LiteralPath $Data.host.credentialFile
    if ($credential -isnot [PSCredential]) { throw 'No dedicated image credential.' }
    $image = Join-Path $Data.host.imageRoot ($request.imageDigest + '.vhdx')
    Assert-ProtectedNativePath $image $false
    # Deny writes and deletes from this open through final VM removal.
    $pin = [IO.File]::Open($image, 'Open', 'Read', 'Read')
    Assert-OpenDigest $pin $request.imageDigest
    $vhd = Get-VHD -Path $image
    if ($vhd.VhdFormat -ne 'VHDX' -or $vhd.VhdType -notin @('Dynamic', 'Fixed') -or $vhd.ParentPath) {
        throw 'Only a standalone VHDX image is supported.'
    }

    $phase = 'Hyper-V could not transfer sealed candidate inputs.'
    $transferRoot = Join-Path $directory 'transfer'
    $null = [IO.Directory]::CreateDirectory($transferRoot)
    $helper = Join-Path $directory 'guest.ps1'
    [IO.File]::Move($helper, (Join-Path $transferRoot 'guest.ps1'))
    $mediaRoot = Join-Path $directory 'media'
    $null = [IO.Directory]::CreateDirectory($mediaRoot)
    foreach ($medium in $request.media) {
        if ($medium.guestRoot -notmatch '^C:\\EcSealed\\[a-z][a-z0-9-]{0,31}$') { throw 'Invalid guest mount path.' }
        $null = [IO.Directory]::CreateDirectory((Join-Path $mediaRoot ([IO.Path]::GetFileName($medium.guestRoot))))
    }
    $prefix = 'C:\EcSealed\'
    foreach ($transfer in $Data.transfers) {
        Assert-Active
        if ($transfer.name -cnotmatch '^blob-[0-9]+$' -or
            -not $transfer.guestPath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Invalid staged artifact name or location.'
        }
        $target = [IO.Path]::Combine($mediaRoot, $transfer.guestPath.Substring($prefix.Length))
        if ([IO.Path]::GetFullPath($target) -cne $target) { throw 'Invalid optical media path.' }
        $null = [IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($target))
        [IO.File]::Move((Join-Path $directory $transfer.name), $target)
    }
    $iso = Join-Path $directory 'inputs.iso'
    Write-SealedIso $mediaRoot $iso
    $isoPin = [IO.File]::Open($iso, 'Open', 'Read', 'Read')
    $manifest = @{ request = $request; transfers = @($Data.transfers) }
    $manifestPath = Join-Path $transferRoot 'stage.json'
    $manifest | ConvertTo-Json -Compress -Depth 32 | Set-Content -LiteralPath $manifestPath -Encoding UTF8
    $manifestDigest = (Get-FileHash -LiteralPath $manifestPath -Algorithm SHA256).Hash

    $phase = 'Hyper-V could not create a fresh offline candidate VM.'
    Assert-Active
    if (@(Get-VM | Where-Object Name -CEQ $vmName).Count -ne 0) { throw 'VM name already exists.' }
    $os = Join-Path $directory 'os.vhdx'
    $scratch = Join-Path $directory 'scratch.vhdx'
    $null = New-VHD -Path $os -ParentPath $image -Differencing
    $null = New-VHD -Path $scratch -SizeBytes $request.limits.scratchBytes -Dynamic
    $allocation = Open-AllocationLock $directory
    try {
        Assert-Active
        $vm = New-VM -Name $vmName -Path $directory -Generation 2 -NoVHD -MemoryStartupBytes ($request.limits.memoryMiB * 1MB)
        $vmId = $vm.Id
        Write-VMJournal $directory $vmId
        $result.vmId = $vmId.ToString('D')
    } finally {
        $allocation.Dispose()
    }

    Set-VM -VM $vm -AutomaticStartAction Nothing -AutomaticStopAction TurnOff -CheckpointType Disabled
    Set-VMMemory -VM $vm -DynamicMemoryEnabled $false
    Set-VMProcessor -VM $vm -Count $request.limits.vcpus -ExposeVirtualizationExtensions $false
    Get-VMNetworkAdapter -VM $vm | Remove-VMNetworkAdapter
    Get-VMIntegrationService -VM $vm | Disable-VMIntegrationService
    Add-VMHardDiskDrive -VM $vm -ControllerType SCSI -ControllerNumber 0 -ControllerLocation 0 -Path $os
    Add-VMHardDiskDrive -VM $vm -ControllerType SCSI -ControllerNumber 0 -ControllerLocation 1 -Path $scratch
    Add-VMDvdDrive -VM $vm -ControllerNumber 0 -ControllerLocation 2 -Path $iso
    $dvd = @(Get-VMDvdDrive -VM $vm)
    $boot = Get-VMHardDiskDrive -VM $vm | Where-Object ControllerLocation -EQ 0
    Set-VMFirmware -VM $vm -FirstBootDevice $boot -EnableSecureBoot On -SecureBootTemplate MicrosoftWindows
    if (@(Get-VMNetworkAdapter -VM $vm).Count -ne 0 -or
        @(Get-VMIntegrationService -VM $vm | Where-Object Enabled).Count -ne 0 -or
        @(Get-VMHardDiskDrive -VM $vm).Count -ne 2 -or
        $dvd.Count -ne 1 -or $dvd[0].Path -ine $iso -or
        @(Get-VMComPort -VM $vm | Where-Object Path).Count -ne 0) { throw 'Unexpected VM devices.' }

    Assert-Active
    $phase = 'Dedicated candidate VM did not start PowerShell Direct.'
    Start-VM -VM $vm
    $connect = [Diagnostics.Stopwatch]::StartNew()
    do {
        Assert-Active
        $direct = [PowerShell]::Create()
        New-DirectPipeline $direct $vmId $credential
        $pending = $direct.BeginInvoke()
        while (-not $pending.IsCompleted) {
            Assert-Active
            if ($connect.ElapsedMilliseconds -ge 90000) { throw 'PowerShell Direct open timed out.' }
            Start-Sleep -Milliseconds 100
        }
        try {
            $sessions = @($direct.EndInvoke($pending))
        } catch {
            $reported = @($direct.Streams.Error)
            $cause = if ($reported.Count -eq 1) {
                $reported[0]
            } elseif ($_.Exception.InnerException -is [Management.Automation.RuntimeException]) {
                $_.Exception.InnerException.ErrorRecord
            } else { $_ }
            if (-not (Test-DirectBootError $cause)) {
                $phase = 'PowerShell Direct rejected the VM connection or credentials.'
                throw
            }
            $sessions = @()
        }
        if ($sessions.Count -eq 1 -and $sessions[0] -is [System.Management.Automation.Runspaces.PSSession]) {
            $session = $sessions[0]
        } else {
            $direct.Dispose()
            $direct = $null
            if ($connect.ElapsedMilliseconds -ge 90000) { throw 'PowerShell Direct open timed out.' }
            Start-Sleep -Milliseconds 250
        }
    } while ($null -eq $session)

    $phase = 'Hyper-V could not copy the trusted guest helper and stage manifest.'
    Assert-Active
    Invoke-Command -Session $session -ScriptBlock {
        $path = 'C:\EcTransfer'
        if (Test-Path -LiteralPath $path) { throw 'Image contains a reserved transfer location.' }
        $null = [IO.Directory]::CreateDirectory($path)
        & 'C:\Windows\System32\icacls.exe' $path '/inheritance:r' '/grant:r' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not secure guest transfer.' }
    }
    $files = @(Get-ChildItem -LiteralPath $transferRoot -File | ForEach-Object FullName)
    Copy-Item -LiteralPath $files -Destination 'C:\EcTransfer' -ToSession $session

    $phase = 'Guest supervisor failed, exceeded limits, or was canceled.'
    Assert-Active
    $remoteJob = Invoke-Command -Session $session -AsJob -ArgumentList @($manifestDigest, $request.guestHelperDigest) -ScriptBlock {
        param([string] $ManifestDigest, [string] $HelperDigest)
        $ErrorActionPreference = 'Stop'
        $root = 'C:\EcTransfer'
        foreach ($checked in @(@('stage.json', $ManifestDigest), @('guest.ps1', $HelperDigest))) {
            if ((Get-FileHash -LiteralPath (Join-Path $root $checked[0]) -Algorithm SHA256).Hash -ine $checked[1]) {
                throw 'Transferred control bytes failed validation.'
            }
        }
        & ([ScriptBlock]::Create([IO.File]::ReadAllText((Join-Path $root 'guest.ps1')))) -Mode supervise
    }
    while ($remoteJob.State -in @('NotStarted', 'Running')) {
        Assert-Active
        $null = Wait-Job -Job $remoteJob -Timeout 1
    }
    Assert-Active
    $output = @(Receive-Job -Job $remoteJob)
    if ($remoteJob.State -ne 'Completed' -or $output.Count -ne 1) { throw 'Guest result missing.' }
    $report = $output[0] | ConvertFrom-Json
    if ($report.status -ceq 'command-timeout') {
        if ($request.stage.launch.kind -cne 'exec' -or @($report.PSObject.Properties).Count -ne 2 -or
            ($report.elapsedMs -isnot [int] -and $report.elapsedMs -isnot [long]) -or
            $report.elapsedMs -lt $request.limits.commandTimeoutMs) { throw 'Guest timeout result invalid.' }
        $commandTimeoutElapsedMs = $report.elapsedMs
    } else {
        $expectedToken = if ($request.stage.launch.kind -ceq 'read') { 'local-system' } else { 'restricted' }
        if ($report.status -cne 'completed' -or
            $report.mediaBacking -cne 'hyper-v-virtual-dvd' -or $report.guestToken -cne $expectedToken -or
            $report.stdout -isnot [string] -or
            $report.stderr -isnot [string] -or ($report.exitCode -isnot [int] -and $report.exitCode -isnot [long]) -or
            ([Convert]::FromBase64String($report.stdout).Length + [Convert]::FromBase64String($report.stderr).Length) -gt $request.limits.maxOutputBytes) {
            throw 'Guest result invalid.'
        }
        $result.mediaBacking = $report.mediaBacking
        $result.guestToken = $report.guestToken
        $result.stdout = $report.stdout
        $result.stderr = $report.stderr
        $result.exitCode = $report.exitCode
    }
} catch {
    $result.error = $phase
} finally {
    try {
        if ($null -ne $vmId) {
            $allocation = Open-AllocationLock $directory
            try {
                Remove-OwnedVM $vmId $vmName $directory
            } finally {
                $allocation.Dispose()
            }
        } elseif ($phase -eq 'Hyper-V could not create a fresh offline candidate VM.' -and
                  @(Get-VM | Where-Object Name -CEQ $vmName).Count -ne 0) {
            throw 'A VM could have been created without a returned identity.'
        }
        $result.cleanup = $true
        if ($null -ne $commandTimeoutElapsedMs) {
            $result.status = 'command-timeout'
            $result.elapsedMs = $commandTimeoutElapsedMs
        }
    } catch {
        $result.error = 'Hyper-V VM destruction could not be confirmed. The run directory was retained.'
    } finally {
        if ($null -ne $remoteJob) { Remove-Job -Job $remoteJob -Force -ErrorAction SilentlyContinue }
        if ($null -ne $session) { Remove-PSSession -Session $session -ErrorAction SilentlyContinue }
        if ($null -ne $isoPin) { $isoPin.Dispose() }
        if ($null -ne $pin) { $pin.Dispose() }
        if ($null -ne $credentialPin) { $credentialPin.Dispose() }
        if ($null -ne $direct) { $direct.Dispose() }
    }
}
Send-Result $result
