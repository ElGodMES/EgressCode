[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('preflight', 'isolation-fixture', 'supervise', 'worker')]
    [string] $Mode,

    [string] $FixtureSource,
    [string] $FixtureScratch,
    [string] $AbsentHostPath,
    [string] $AbsentHostVariable,
    [string] $ExpectedText
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Mount-SealedMedia($Stage) {
    $root = 'C:\EcSealed'
    if (Get-Item -Force -LiteralPath $root -ErrorAction SilentlyContinue) {
        throw 'Image contains a reserved media directory.'
    }
    $optical = @([IO.DriveInfo]::GetDrives() | Where-Object DriveType -EQ CDRom)
    if ($optical.Count -ne 1 -or -not $optical[0].IsReady -or $optical[0].DriveFormat -ine 'UDF' -or
        $optical[0].VolumeLabel -cne 'ECSEALED' -or $optical[0].Name -ieq 'S:\') {
        throw 'Expected exactly one read-only sealed optical volume.'
    }
    # Junction preserves the approved guest paths. The files themselves remain on the DVD.
    $null = New-Item -Path $root -ItemType Junction -Value $optical[0].RootDirectory.FullName
    foreach ($medium in $Stage.request.media) {
        if ($medium.guestRoot -notmatch '^C:\\EcSealed\\[a-z][a-z0-9-]{0,31}$' -or
            -not [IO.Directory]::Exists($medium.guestRoot)) { throw 'Invalid guest mount path.' }
    }
    foreach ($entry in $Stage.transfers) {
        if ($entry.guestPath -notmatch '^C:\\EcSealed\\[a-z][a-z0-9-]{0,31}\\' -or
            [IO.Path]::GetFullPath($entry.guestPath) -cne $entry.guestPath -or
            (Get-Item -LiteralPath $entry.guestPath).Length -ne $entry.size -or
            (Get-FileHash -LiteralPath $entry.guestPath -Algorithm SHA256).Hash -ine $entry.digest) {
            throw 'Guest media verification failed.'
        }
    }
}

function Run-SealedStage {
    $root = 'C:\EcTransfer'
    $stage = Get-Content -LiteralPath (Join-Path $root 'stage.json') -Raw | ConvertFrom-Json
    $request = $stage.request
    if ($request.scratchRoot -cne 'S:\scratch' -or $env:SystemRoot -ine 'C:\Windows') {
        throw 'Unsupported guest address mapping.'
    }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $identity.IsSystem) { throw 'Candidate supervisor must run as LocalSystem.' }
    $network = @([Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
        Where-Object NetworkInterfaceType -NE Loopback)
    if ($network.Count -ne 0) { throw 'Candidate VM has a non-loopback interface.' }
    Mount-SealedMedia $stage

    $disk = @(Get-Disk | Where-Object { -not $_.IsBoot -and -not $_.IsSystem })
    if ($disk.Count -ne 1 -or $disk[0].PartitionStyle -ne 'RAW' -or
        $disk[0].Size -ne $request.limits.scratchBytes -or (Get-PSDrive -Name S -ErrorAction SilentlyContinue)) {
        throw 'Candidate scratch disk is not fresh.'
    }
    if ($disk[0].IsOffline) { Set-Disk -Number $disk[0].Number -IsOffline $false }
    Initialize-Disk -Number $disk[0].Number -PartitionStyle GPT
    $partition = New-Partition -DiskNumber $disk[0].Number -UseMaximumSize -DriveLetter S
    $null = $partition | Format-Volume -FileSystem NTFS -Confirm:$false
    $null = [IO.Directory]::CreateDirectory($request.scratchRoot)

    $launch = $request.stage.launch
    $stdout = [byte[]]::new(0)
    $stderr = [byte[]]::new(0)
    $code = 0
    $commandTimeoutElapsedMs = $null
    if ($launch.kind -eq 'read') {
        $sealed = @($stage.transfers | Where-Object { [string]::Equals($_.guestPath, $launch.path, [StringComparison]::Ordinal) })
        if ($sealed.Count -ne 1 -or $sealed[0].size -gt $request.limits.maxOutputBytes) {
            throw 'Requested file is absent from the sealed media or exceeds the output quota.'
        }
        $stdout = [IO.File]::ReadAllBytes($sealed[0].guestPath)
        $guestToken = 'local-system'
    } elseif ($launch.kind -eq 'exec') {
        $password = 'Ec1!' + [Guid]::NewGuid().ToString('N')
        $secret = ConvertTo-SecureString $password -AsPlainText -Force
        $user = New-LocalUser -Name 'EcCandidateJob' -Password $secret -UserMayNotChangePassword
        Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
        $group = New-LocalGroup -Name 'EcCandidateWrite'
        $userAce = '*' + $user.SID.Value + ':(OI)(CI)M'
        $groupAce = '*' + $group.SID.Value + ':(OI)(CI)M'
        & "$env:SystemRoot\System32\icacls.exe" $request.scratchRoot '/inheritance:r' '/grant:r' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' $userAce $groupAce | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not secure candidate scratch.' }
        Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;

public static class EcCandidateJob {
    [StructLayout(LayoutKind.Sequential)]
    struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Startup {
        public int Size;
        public string Reserved, Desktop, Title;
        public int X, Y, Width, Height, CharsX, CharsY, Fill, Flags;
        public short Show, ReservedSize;
        public IntPtr ReservedData, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct StartupEx { public Startup Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)]
    struct ProcessInfo { public IntPtr Process, Thread; public uint Pid, Tid; }
    [StructLayout(LayoutKind.Sequential)]
    struct JobLimits {
        public long PerProcessTime, PerJobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token);
    [DllImport("advapi32", SetLastError = true)]
    static extern bool CreateRestrictedToken(IntPtr original, uint flags, uint disabledCount, IntPtr disabled,
        uint deletedCount, IntPtr deleted, uint restrictedCount, ref SidAndAttributes restricted, out IntPtr token);
    [DllImport("advapi32", SetLastError = true)]
    static extern bool IsTokenRestricted(IntPtr token);
    [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool CreateProcessAsUser(IntPtr token, string application, StringBuilder command,
        IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment,
        string cwd, ref StartupEx startup, out ProcessInfo process);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool InitializeProcThreadAttributeList(IntPtr attributes, int count, int flags, ref IntPtr size);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool UpdateProcThreadAttribute(IntPtr attributes, uint flags, UIntPtr id, IntPtr value,
        UIntPtr size, IntPtr previous, IntPtr written);
    [DllImport("kernel32")]
    static extern void DeleteProcThreadAttributeList(IntPtr attributes);
    [DllImport("kernel32", SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int type, ref JobLimits limits, uint size);
    [DllImport("kernel32", SetLastError = true, EntryPoint = "SetInformationJobObject")]
    static extern bool SetJobUiLimits(IntPtr job, int type, ref uint limits, uint size);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool TerminateJobObject(IntPtr job, uint status);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool TerminateProcess(IntPtr process, uint status);
    [DllImport("kernel32", SetLastError = true)]
    static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32", SetLastError = true)]
    static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32", SetLastError = true)]
    static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32")]
    static extern bool CloseHandle(IntPtr handle);

    public sealed class Result {
        public long? CommandTimeoutElapsedMs;
        public uint Code;
        public byte[] Stdout;
        public byte[] Stderr;
    }

    static void Check(bool value) {
        if (!value) throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static void Close(IntPtr value) {
        if (value != IntPtr.Zero) CloseHandle(value);
    }

    sealed class Capture {
        private long total;
        public byte[] Read(Stream stream, int limit) {
            using (var result = new MemoryStream()) {
                var buffer = new byte[4096];
                int count;
                while ((count = stream.Read(buffer, 0, buffer.Length)) != 0) {
                    if (Interlocked.Add(ref total, count) > limit) throw new IOException("Output limit exceeded.");
                    result.Write(buffer, 0, count);
                }
                return result.ToArray();
            }
        }
    }

    static long? WaitForCommand(IntPtr process, Stopwatch watch, int timeoutMs, Task stdout, Task stderr) {
        while (true) {
            if (stdout.IsFaulted || stderr.IsFaulted) throw new IOException("Guest output exceeded limits.");
            long elapsed = watch.ElapsedMilliseconds;
            uint state = WaitForSingleObject(process, (uint)Math.Max(0, Math.Min(timeoutMs - elapsed, 25)));
            if (state == 0) return null;
            Check(state == 258);
            if (elapsed >= timeoutMs) return elapsed;
        }
    }

    public static Result Run(string user, string password, string restrictingSid, string executable,
        string commandLine, string cwd, string[] environment, int timeoutMs, int outputLimit) {
        var sid = new SecurityIdentifier(restrictingSid);
        var sidBuffer = new byte[sid.BinaryLength];
        sid.GetBinaryForm(sidBuffer, 0);
        var sidPin = GCHandle.Alloc(sidBuffer, GCHandleType.Pinned);
        var environmentPtr = IntPtr.Zero;
        var handleList = IntPtr.Zero;
        var attributes = IntPtr.Zero;
        var original = IntPtr.Zero;
        var token = IntPtr.Zero;
        var job = IntPtr.Zero;
        var process = new ProcessInfo();
        var attributesInitialized = false;
        try {
            Check(LogonUser(user, ".", password, 2, 0, out original));
            using (var identity = new WindowsIdentity(original)) {
                var principal = new WindowsPrincipal(identity);
                if (identity.IsSystem || principal.IsInRole(WindowsBuiltInRole.Administrator))
                    throw new UnauthorizedAccessException("The candidate account is privileged.");
            }
            var restriction = new SidAndAttributes { Sid = sidPin.AddrOfPinnedObject() };
            // DISABLE_MAX_PRIVILEGE | WRITE_RESTRICTED. Only scratch has an ACE for this SID.
            Check(CreateRestrictedToken(original, 9, 0, IntPtr.Zero, 0, IntPtr.Zero, 1, ref restriction, out token));
            Check(IsTokenRestricted(token));
            job = CreateJobObject(IntPtr.Zero, IntPtr.Zero);
            Check(job != IntPtr.Zero);
            var limits = new JobLimits { Flags = 0x2008, ActiveProcessLimit = 128 };
            Check(SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(JobLimits))));
            uint uiLimits = 0xff;
            Check(SetJobUiLimits(job, 4, ref uiLimits, sizeof(uint)));
            Array.Sort(environment, StringComparer.OrdinalIgnoreCase);
            environmentPtr = Marshal.StringToHGlobalUni(String.Join("\0", environment) + "\0\0");
            using (var input = new AnonymousPipeServerStream(PipeDirection.Out, HandleInheritability.Inheritable))
            using (var stdout = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable))
            using (var stderr = new AnonymousPipeServerStream(PipeDirection.In, HandleInheritability.Inheritable)) {
                var startup = new StartupEx();
                startup.Startup.Size = Marshal.SizeOf(typeof(StartupEx));
                startup.Startup.Flags = 0x100; // STARTF_USESTDHANDLES
                startup.Startup.Input = input.ClientSafePipeHandle.DangerousGetHandle();
                startup.Startup.Output = stdout.ClientSafePipeHandle.DangerousGetHandle();
                startup.Startup.Error = stderr.ClientSafePipeHandle.DangerousGetHandle();
                IntPtr size = IntPtr.Zero;
                InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
                attributes = Marshal.AllocHGlobal(size);
                Check(InitializeProcThreadAttributeList(attributes, 1, 0, ref size));
                attributesInitialized = true;
                startup.Attributes = attributes;
                handleList = Marshal.AllocHGlobal(3 * IntPtr.Size);
                Marshal.WriteIntPtr(handleList, 0, startup.Startup.Input);
                Marshal.WriteIntPtr(handleList, IntPtr.Size, startup.Startup.Output);
                Marshal.WriteIntPtr(handleList, 2 * IntPtr.Size, startup.Startup.Error);
                // PROC_THREAD_ATTRIBUTE_HANDLE_LIST, not blanket handle inheritance.
                Check(UpdateProcThreadAttribute(attributes, 0, new UIntPtr(0x20002), handleList,
                    new UIntPtr((uint)(3 * IntPtr.Size)), IntPtr.Zero, IntPtr.Zero));
                // No console, explicitly supplied Unicode environment, extended startup, suspended.
                Check(CreateProcessAsUser(token, executable, new StringBuilder(commandLine),
                    IntPtr.Zero, IntPtr.Zero, true, 0x08080404, environmentPtr, cwd, ref startup, out process));
                try {
                    Check(AssignProcessToJobObject(job, process.Process));
                    input.DisposeLocalCopyOfClientHandle();
                    stdout.DisposeLocalCopyOfClientHandle();
                    stderr.DisposeLocalCopyOfClientHandle();
                    input.Close();
                    var capture = new Capture();
                    var readOut = Task.Run(() => capture.Read(stdout, outputLimit));
                    var readErr = Task.Run(() => capture.Read(stderr, outputLimit));
                    var watch = Stopwatch.StartNew();
                    Check(ResumeThread(process.Thread) != uint.MaxValue);
                    long? deadline = WaitForCommand(process.Process, watch, timeoutMs, readOut, readErr);
                    if (deadline.HasValue) {
                        Check(TerminateJobObject(job, 1));
                        return new Result { CommandTimeoutElapsedMs = deadline };
                    }
                    uint code;
                    Check(GetExitCodeProcess(process.Process, out code));
                    Check(TerminateJobObject(job, 1));
                    int drainMs = (int)Math.Max(0, timeoutMs - watch.ElapsedMilliseconds);
                    if (!Task.WaitAll(new Task[] { readOut, readErr }, drainMs))
                        throw new TimeoutException("Guest output did not complete.");
                    return new Result { Code = code, Stdout = readOut.Result, Stderr = readErr.Result };
                } finally {
                    TerminateJobObject(job, 1);
                    TerminateProcess(process.Process, 1);
                }
            }
        } finally {
            Close(process.Thread);
            Close(process.Process);
            Close(job);
            Close(token);
            Close(original);
            if (attributesInitialized) DeleteProcThreadAttributeList(attributes);
            if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
            if (handleList != IntPtr.Zero) Marshal.FreeHGlobal(handleList);
            if (environmentPtr != IntPtr.Zero) Marshal.FreeHGlobal(environmentPtr);
            sidPin.Free();
        }
    }
}
'@
        $environment = [string[]] @($launch.env.PSObject.Properties | ForEach-Object { $_.Name + '=' + [string] $_.Value })
        $output = [EcCandidateJob]::Run($user.Name, $password, $group.SID.Value,
            $launch.executable, $request.commandLine, $launch.cwd, $environment,
            $request.limits.commandTimeoutMs, $request.limits.maxOutputBytes)
        if ($null -ne $output.CommandTimeoutElapsedMs) {
            $commandTimeoutElapsedMs = $output.CommandTimeoutElapsedMs
        } else {
            $stdout = $output.Stdout
            $stderr = $output.Stderr
            $code = $output.Code
        }
        $guestToken = 'restricted'
    } else {
        throw 'Unknown candidate operation.'
    }
    $result = if ($null -ne $commandTimeoutElapsedMs) {
        @{ status = 'command-timeout'; elapsedMs = $commandTimeoutElapsedMs }
    } else {
        @{
            status = 'completed'
            mediaBacking = 'hyper-v-virtual-dvd'
            guestToken = $guestToken
            stdout = [Convert]::ToBase64String($stdout)
            stderr = [Convert]::ToBase64String($stderr)
            exitCode = $code
        }
    }
    [IO.File]::WriteAllText((Join-Path $root 'result.tmp'), ($result | ConvertTo-Json -Compress))
    [IO.File]::Move((Join-Path $root 'result.tmp'), (Join-Path $root 'result.json'))
}

if ($Mode -eq 'worker') {
    try {
        Run-SealedStage
    } catch {
        [IO.File]::WriteAllText('C:\EcTransfer\failed', 'Candidate stage failed.')
        throw
    }
    return
}
if ($Mode -eq 'supervise') {
    $root = 'C:\EcTransfer'
    $taskName = 'EcCandidateStage'
    $executable = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
    $action = New-ScheduledTaskAction -Execute $executable -Argument '-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\EcTransfer\guest.ps1 -Mode worker' -WorkingDirectory $root
    $principal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
    $null = Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal
    Start-ScheduledTask -TaskName $taskName
    $file = Join-Path $root 'result.json'
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $limit = (Get-Content -LiteralPath (Join-Path $root 'stage.json') -Raw | ConvertFrom-Json).request.limits.lifetimeMs
    while (-not [IO.File]::Exists($file)) {
        if ([IO.File]::Exists((Join-Path $root 'failed'))) { throw 'Guest worker failed.' }
        if ($watch.ElapsedMilliseconds -ge $limit) { throw 'Guest supervisor timed out.' }
        Start-Sleep -Milliseconds 100
    }
    [IO.File]::ReadAllText($file)
    return
}

# The host supervisor runs this probe under the stage's restricted token, not as VM admin.
$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object System.Security.Principal.WindowsPrincipal($identity)
if ($identity.IsSystem -or $principal.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Guest job has an administrative token.'
}
$interfaces = @([System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces() |
    Where-Object { $_.NetworkInterfaceType -ne [System.Net.NetworkInformation.NetworkInterfaceType]::Loopback })
if ($interfaces.Count -ne 0) {
    throw 'Guest has a non-loopback network interface.'
}

if ($Mode -eq 'preflight') {
    [Console]::WriteLine('EC offline guest preflight complete.')
    return
}

if (-not $FixtureSource -or -not $FixtureScratch -or -not $AbsentHostPath -or -not $AbsentHostVariable) {
    throw 'Incomplete fixture configuration.'
}
if ([System.IO.File]::ReadAllText($FixtureSource) -cne $ExpectedText) {
    throw 'Unexpected sealed source bytes.'
}
$reader = [IO.File]::Open($FixtureSource, 'Open', 'Read', 'ReadWrite')
try {
    $original = $reader.ReadByte()
    $writer = $null
    try {
        # The consumer explicitly shares writes, so any denial must come from the sealed input.
        $writer = [IO.File]::Open($FixtureSource, 'Open', 'Write', 'ReadWrite')
    } catch [UnauthorizedAccessException] {
    } catch [IO.IOException] {
        if (($_.Exception.HResult -band 0xFFFF) -ne 19) { throw }
    }
    if ($null -ne $writer) {
        try {
            $writer.WriteByte([byte] ($original -bxor 1))
            $writer.Flush()
            $reader.Position = 0
            $null = $reader.ReadByte()
            $writer.Position = 0
            $writer.WriteByte([byte] $original)
            $writer.Flush()
        } finally {
            $writer.Dispose()
        }
        throw 'Candidate input permitted a synchronized write and restore attempt.'
    }
} finally {
    $reader.Dispose()
}
if ([System.IO.File]::ReadAllText($FixtureSource) -cne $ExpectedText) {
    throw 'Sealed source changed after a write probe.'
}

try {
    $hostRead = [System.IO.File]::OpenRead($AbsentHostPath)
    $hostRead.Dispose()
    throw 'Host sentinel is accessible to the guest.'
} catch [System.IO.FileNotFoundException] {
} catch [System.IO.DirectoryNotFoundException] {
} catch [System.UnauthorizedAccessException] {
}
if ($null -ne [System.Environment]::GetEnvironmentVariable($AbsentHostVariable, 'Process')) {
    throw 'Guest inherited a host-only environment variable.'
}

# CreateNew detects reused scratch even when two isolated stages race on the same guest path.
$scratch = [System.IO.File]::Open($FixtureScratch, [System.IO.FileMode]::CreateNew)
try {
    $scratch.WriteByte(42)
} finally {
    $scratch.Dispose()
}
[Console]::WriteLine('EC offline guest fixture complete.')
