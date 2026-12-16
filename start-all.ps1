param(
    [switch]$WaitForDocker,
    [switch]$OnlyChat,
    [ValidateRange(1, 65535)][int]$Port
)

$ErrorActionPreference = 'Stop'

$logs = Join-Path $PSScriptRoot 'data'
New-Item -Path $logs -ItemType Directory -Force | Out-Null

function Write-StartupLog([string]$Message) {
    $line = '[{0:yyyy-MM-dd HH:mm:ss}] {1}' -f (Get-Date), $Message
    Add-Content -LiteralPath (Join-Path $logs 'startup.log') -Value $line -Encoding UTF8
    Write-Host $line
}

function Wait-Until([scriptblock]$Check, [int]$Seconds, [string]$Failure) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (& $Check) { return }
        Start-Sleep -Seconds 2
    } while ($timer.Elapsed.TotalSeconds -lt $Seconds)
    throw $Failure
}

function Read-Api([string]$Url, [hashtable]$Headers = @{}) {
    try {
        return Invoke-RestMethod -Uri $Url -Headers $Headers -TimeoutSec 4 -UseBasicParsing -ErrorAction Stop
    } catch {
        return $null
    }
}

function Test-Listening([int]$ServicePort) {
    return [bool](Get-NetTCPConnection -LocalPort $ServicePort -State Listen -ErrorAction SilentlyContinue)
}

function Get-DockerExecutable {
    $docker = Get-Command docker.exe -ErrorAction SilentlyContinue
    if ($docker) { $dockerExe = $docker.Source }
    else { $dockerExe = Join-Path $env:LOCALAPPDATA 'Programs/DockerDesktop/resources/bin/docker.exe' }
    if (!(Test-Path -LiteralPath $dockerExe)) { throw 'Cannot find Docker Desktop CLI.' }
    return $dockerExe
}

if ($WaitForDocker) {
    $dockerExe = Get-DockerExecutable
    Write-StartupLog 'Waiting for Docker Desktop.'
    while ($true) {
        if (Get-Process -Name 'Docker Desktop' -ErrorAction SilentlyContinue) {
            try {
                $version = & $dockerExe --host 'npipe:////./pipe/docker_engine' version --format '{{.Server.Version}}' 2>$null
                if ($LASTEXITCODE -eq 0 -and $version) { break }
            } catch {
                # The Docker Desktop window can open before its engine is ready.
            }
        }
        Start-Sleep -Seconds 5
    }
    Write-StartupLog "Docker Desktop engine ready ($version)."
}

$node = (Get-Command node.exe -ErrorAction Stop).Source
$envFile = Join-Path $PSScriptRoot '.env'
$nodeOptions = @()
if (Test-Path -LiteralPath $envFile) { $nodeOptions += "--env-file=$envFile" }
$configuration = & $node @nodeOptions -p 'JSON.stringify({port:process.env.PORT,lm:process.env.LM_STUDIO_URL,key:process.env.LM_STUDIO_API_KEY,chat:process.env.LM_STUDIO_MODEL,embedding:process.env.LM_STUDIO_EMBEDDING_MODEL,fast:process.env.FASTSD_URL,fastApiPort:process.env.FASTSD_API_PORT,fastWebPort:process.env.FASTSD_WEBUI_PORT,minio:process.env.MINIO_ENDPOINT,milvus:process.env.MILVUS_URL,milvusToken:process.env.MILVUS_TOKEN})'
if ($LASTEXITCODE -ne 0) { throw 'Could not read AIChat settings.' }
$configuration = $configuration | ConvertFrom-Json
if (!$Port) { $Port = if ($configuration.port) { [int]$configuration.port } else { 3190 } }
$chatUrl = "http://127.0.0.1:$Port"
$lm = [uri]$(if ($configuration.lm) { $configuration.lm } else { 'http://127.0.0.1:1234/v1' })
$fast = [uri]$(if ($configuration.fast) { $configuration.fast } else { 'http://127.0.0.1:8178/api' })
$minio = [uri]$(if ($configuration.minio) { $configuration.minio } else { 'http://127.0.0.1:9310' })
$milvus = [uri]$(if ($configuration.milvus) { $configuration.milvus } else { 'http://127.0.0.1:19530' })
$lmModelsUrl = $lm.AbsoluteUri.TrimEnd('/') + '/models'
$fastInfoUrl = $fast.AbsoluteUri.TrimEnd('/') + '/info'
$fastApiPort = if ($configuration.fastApiPort) { [int]$configuration.fastApiPort } else { 8178 }
$fastWebPort = if ($configuration.fastWebPort) { [int]$configuration.fastWebPort } else { 7860 }
$lmHeaders = @{}
if ($configuration.key) { $lmHeaders.Authorization = 'Bearer ' + $configuration.key }
$chatModel = if ($configuration.chat) { $configuration.chat } else { 'minicpm-v-4.6' }
$embeddingModel = if ($configuration.embedding) { $configuration.embedding } else { 'text-embedding-bge-small-zh-v1.5' }

function Start-ComposeService([string]$Service) {
    $dockerExe = Get-DockerExecutable
    $ErrorActionPreference = 'Continue'
    $output = & $dockerExe --host 'npipe:////./pipe/docker_engine' compose --project-directory $PSScriptRoot up -d $Service 2>&1
    if ($LASTEXITCODE -ne 0) { throw "Could not start $Service in Docker Desktop: $($output -join ' ')" }
}

function Test-MinIO {
    try {
        $response = Invoke-WebRequest -Uri ([uri]::new($minio, '/minio/health/ready')) -TimeoutSec 3 -UseBasicParsing
        return $response.StatusCode -eq 200
    } catch {
        return $false
    }
}

function Start-MinIO {
    if ($minio.IsLoopback -and !(Test-MinIO)) {
        Start-ComposeService 'minio'
    }
    Wait-Until { Test-MinIO } 35 "MinIO unavailable at $minio."
    Write-StartupLog "MinIO ready at $minio."
}

function Test-Milvus {
    $headers = @{}
    if ($configuration.milvusToken) { $headers.Authorization = 'Bearer ' + $configuration.milvusToken }
    try {
        $result = Invoke-RestMethod -Uri ([uri]::new($milvus, '/v2/vectordb/collections/list')) `
            -Method Post -ContentType 'application/json' -Body '{}' -Headers $headers -UseBasicParsing -TimeoutSec 3
        return $null -ne $result.code -and $result.code -eq 0
    } catch {
        return $false
    }
}

function Start-Milvus {
    if ($milvus.IsLoopback -and !(Test-Milvus)) { Start-ComposeService 'milvus' }
    Wait-Until { Test-Milvus } 90 "Milvus unavailable at $milvus."
    Write-StartupLog "Milvus ready at $milvus."
}

function Start-AIChat {
    $status = Read-Api "$chatUrl/api/status"
    if ($null -eq $status.knowledgeCount -and !(Test-Listening $Port)) {
        $previousPort = $env:PORT
        try {
            $env:PORT = "$Port"
            Start-Process -FilePath $node -WorkingDirectory $PSScriptRoot -WindowStyle Hidden `
                -ArgumentList '--env-file-if-exists=.env', 'server.js' `
                -RedirectStandardOutput (Join-Path $logs 'server.log') -RedirectStandardError (Join-Path $logs 'server-error.log')
        } finally {
            $env:PORT = $previousPort
        }
    }
    Wait-Until { $null -ne (Read-Api "$chatUrl/api/status").knowledgeCount } 30 "AIChat unavailable at $chatUrl. See data/server-error.log."
    Write-StartupLog "AIChat ready at $chatUrl."
}

function Start-FastSD {
    $fastWebUrl = "http://127.0.0.1:$fastWebPort"
    if (Test-Listening $fastWebPort) {
        Wait-Until {
            try {
                (Invoke-WebRequest -Uri $fastWebUrl -TimeoutSec 4 -UseBasicParsing).StatusCode -eq 200
            } catch { $false }
        } 30 "FastSD CPU WebUI unavailable at $fastWebUrl."
        Write-StartupLog "FastSD CPU WebUI ready at $fastWebUrl."
    } else {
        Write-StartupLog "FastSD CPU WebUI 未运行：请双击 $PSScriptRoot\start.bat 在本机启动 7860。"
    }
}

function Invoke-Lms([string[]]$Arguments) {
    $ErrorActionPreference = 'Continue'
    $result = & $lms @Arguments 2>&1
    if ($LASTEXITCODE -ne 0) { throw "LM Studio command failed ($($Arguments[0])): $($result -join ' ')" }
    return $result
}

function Start-LMStudio {
    if ($lm.IsLoopback) {
        $command = Get-Command lms.exe -ErrorAction SilentlyContinue
        $lms = if ($command) { $command.Source } else { Join-Path $env:USERPROFILE '.lmstudio/bin/lms.exe' }
        if (!(Test-Path -LiteralPath $lms)) { throw 'Cannot find lms.exe.' }
        if (!(Get-Process -Name 'LM Studio' -ErrorAction SilentlyContinue) -and !(Read-Api $lmModelsUrl $lmHeaders)) {
            $desktop = if ($env:AICHAT_LM_STUDIO_EXE) { $env:AICHAT_LM_STUDIO_EXE } else { 'D:/Program Files/LM Studio/LM Studio.exe' }
            if (!(Test-Path -LiteralPath $desktop)) { throw "Cannot find LM Studio: $desktop" }
            Start-Process -FilePath $desktop -WindowStyle Hidden
        }
        Wait-Until { try { $null = (Invoke-Lms @('ps', '--json') | ConvertFrom-Json); $true } catch { $false } } `
            60 'LM Studio did not accept CLI commands.'
        if (!(Read-Api $lmModelsUrl $lmHeaders) -and !(Test-Listening $lm.Port)) {
            $null = Invoke-Lms @('server', 'start', '--port', [string]$lm.Port, '--bind', '127.0.0.1')
        }
        $loaded = @(Invoke-Lms @('ps', '--json') | ConvertFrom-Json)
        if ($chatModel -notin $loaded.identifier) {
            $null = Invoke-Lms @('load', $chatModel, '--identifier', $chatModel, '--yes')
        }
        if ($embeddingModel -notin $loaded.identifier) {
            $null = Invoke-Lms @('load', $embeddingModel, '--identifier', $embeddingModel, '--gpu', 'off', '--yes')
        }
    }
    Wait-Until {
        $models = (Read-Api $lmModelsUrl $lmHeaders).data.id
        $chatModel -in $models -and $embeddingModel -in $models
    } 30 "LM Studio API or configured models unavailable at $lmModelsUrl."
    Write-StartupLog "LM Studio ready at $lmModelsUrl ($chatModel, $embeddingModel)."
}

$startupLock = [Threading.Mutex]::new($false, "Local\AIChat-Startup-$Port")
$locked = $false
try {
    try { $locked = $startupLock.WaitOne([TimeSpan]::FromMinutes(4)) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw 'Another AIChat startup is still in progress.' }

    if ($OnlyChat) {
        Start-AIChat
        return
    }

    $failures = @()
    foreach ($start in 'Start-Milvus', 'Start-MinIO', 'Start-LMStudio', 'Start-FastSD', 'Start-AIChat') {
        try { & $start } catch {
            $failures += $_.Exception.Message
            Write-StartupLog $_.Exception.Message
        }
    }
    if ($failures.Count) { throw 'One or more services failed to start. See data/startup.log.' }
} finally {
    if ($locked) { $startupLock.ReleaseMutex() }
    $startupLock.Dispose()
}
