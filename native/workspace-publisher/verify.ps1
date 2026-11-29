[CmdletBinding(DefaultParameterSetName = 'Build')]
param(
    [Parameter(ParameterSetName = 'Build')]
    [switch]$Build,
    [Parameter(Mandatory, ParameterSetName = 'TestOnly')]
    [string]$PublisherPath,
    [Parameter(Mandatory, ParameterSetName = 'TestOnly')]
    [ValidatePattern('^[0-9a-fA-F]{64}$')]
    [string]$Sha256
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run the publisher integration on Windows.' }
$previousPath = $env:EC_TEST_WORKSPACE_PUBLISHER
$previousHash = $env:EC_TEST_WORKSPACE_PUBLISHER_SHA256
Push-Location (Join-Path $PSScriptRoot '../..')
try {
    if ($PSCmdlet.ParameterSetName -eq 'Build') {
        $manifest = Join-Path $PSScriptRoot Cargo.toml
        & cargo test --locked --manifest-path $manifest
        if ($LASTEXITCODE -ne 0) { throw 'Locked native tests failed.' }
        $messages = & cargo build --locked --manifest-path $manifest --bin ec-workspace-publisher --message-format=json-render-diagnostics
        if ($LASTEXITCODE -ne 0) { throw 'Locked publisher build failed.' }
        $artifacts = @($messages | ForEach-Object { ConvertFrom-Json $_ } | Where-Object {
            $_.reason -eq 'compiler-artifact' -and $_.target.name -eq 'ec-workspace-publisher' -and $_.executable
        })
        if ($artifacts.Count -ne 1) { throw 'Expected one Cargo executable artifact.' }
        $PublisherPath = $artifacts[0].executable
        $Sha256 = (Get-FileHash -LiteralPath $PublisherPath -Algorithm SHA256).Hash
    }
    $env:EC_TEST_WORKSPACE_PUBLISHER = (Get-Item -LiteralPath $PublisherPath).FullName
    $actual = (Get-FileHash -LiteralPath $env:EC_TEST_WORKSPACE_PUBLISHER -Algorithm SHA256).Hash
    if ($actual -ne $Sha256) { throw "Publisher SHA-256 mismatch. Observed $actual" }
    $env:EC_TEST_WORKSPACE_PUBLISHER_SHA256 = $Sha256
    Write-Output "Publisher: $env:EC_TEST_WORKSPACE_PUBLISHER"
    Write-Output "SHA-256: $Sha256"
    $suites = @(
        'apps/server/src/workspace/WorkspacePublisher.test.ts'
        'apps/server/src/workspace/WorkspaceFileSystem.test.ts'
        'apps/server/src/mcp/toolkits/workspace/handlers.test.ts'
        'apps/server/src/provider/AgentContextBudget.test.ts'
    )
    & .\node_modules\.bin\vp.cmd test run @suites
    if ($LASTEXITCODE -ne 0) { throw 'Server verification failed.' }
}
finally {
    $env:EC_TEST_WORKSPACE_PUBLISHER = $previousPath
    $env:EC_TEST_WORKSPACE_PUBLISHER_SHA256 = $previousHash
    Pop-Location
}
