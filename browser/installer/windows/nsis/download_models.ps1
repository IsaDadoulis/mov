[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]::Tls13

$destDir = Join-Path $env:LOCALAPPDATA "Mov\pouli\models"
if (!(Test-Path $destDir)) {
    New-Item -ItemType Directory -Path $destDir -Force | Out-Null
}

$models = @(
    @{
        Name = "qwen2.5-3b-instruct-q4_k_m.gguf"
        MinBytes = 1900000000
        Url = "https://huggingface.co/MovPouli/mov-models/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf"
    },
    @{
        Name = "qwen2.5-7b-instruct-q4_k_m.gguf"
        MinBytes = 4300000000
        Url = "https://huggingface.co/MovPouli/mov-models/resolve/main/qwen2.5-7b-instruct-q4_k_m.gguf"
    }
)

$wc = New-Object Net.WebClient
$wc.Headers.Add("User-Agent", "MovInstaller/1.0")

foreach ($m in $models) {
    $finalPath = Join-Path $destDir $m.Name
    if ((Test-Path $finalPath) -and ((Get-Item $finalPath).Length -ge $m.MinBytes)) {
        Write-Output "Model $($m.Name) already verified. Skipping."
        continue
    }

    $tmpPath = "$finalPath.tmp"
    if (Test-Path $tmpPath) { Remove-Item -Force $tmpPath -ErrorAction SilentlyContinue }

    try {
        Write-Output "Downloading $($m.Name)..."
        $wc.DownloadFile($m.Url, $tmpPath)
        if ((Test-Path $tmpPath) -and ((Get-Item $tmpPath).Length -ge $m.MinBytes)) {
            Move-Item -Path $tmpPath -Destination $finalPath -Force
            Write-Output "Installed $($m.Name) successfully."
        } else {
            Write-Warning "File verification failed for $($m.Name)."
            if (Test-Path $tmpPath) { Remove-Item -Force $tmpPath -ErrorAction SilentlyContinue }
        }
    } catch {
        Write-Warning "Failed to download $($m.Name): $_"
        if (Test-Path $tmpPath) { Remove-Item -Force $tmpPath -ErrorAction SilentlyContinue }
    }
}
