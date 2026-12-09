# Install teacode on Windows:
#
#   irm https://github.com/fizzyhex/teacode/releases/latest/download/install.ps1 | iex
#
# Downloads the latest teacode setup from GitHub Releases, checks it against the
# release's SHA256SUMS.txt and opens it. It installs for you only (no admin) into
# %LOCALAPPDATA%\teacode and adds teacode to Start.
#
#   $env:TEACODE_VERSION = '0.0.1'   a particular version instead of the latest
#   $env:TEACODE_SILENT  = '1'       install without the window (then run teacode from Start)
#
# ASCII only: Windows PowerShell 5 may read a downloaded script in the ANSI code page.

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $repo = 'fizzyhex/teacode'

    function Say([string]$text, [string]$color = 'Gray') { Write-Host "  $text" -ForegroundColor $color }

    if ([Environment]::OSVersion.Platform -ne 'Win32NT') { throw 'This installer is for Windows.' }
    if (-not [Environment]::Is64BitOperatingSystem) { throw 'teacode needs 64-bit Windows.' }
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

    if ($env:TEACODE_VERSION) {
        $tag = 'v' + $env:TEACODE_VERSION.Trim().TrimStart('v')
    } else {
        $latest = Invoke-RestMethod -UseBasicParsing -Headers @{ 'User-Agent' = 'teacode-install' } "https://api.github.com/repos/$repo/releases/latest"
        $tag = $latest.tag_name
    }
    $version = $tag.TrimStart('v')
    $name = "teacode-setup-$version-x64.exe"
    $base = "https://github.com/$repo/releases/download/$tag"

    Write-Host ''
    Write-Host '  teacode ' -ForegroundColor Green -NoNewline
    Write-Host $version -ForegroundColor White
    Write-Host ''

    $dir = Join-Path ([IO.Path]::GetTempPath()) ('teacode-install-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    try {
        $setup = Join-Path $dir $name
        $sums = Join-Path $dir 'SHA256SUMS.txt'
        Say 'Downloading...'
        Invoke-WebRequest -UseBasicParsing "$base/$name" -OutFile $setup
        Invoke-WebRequest -UseBasicParsing "$base/SHA256SUMS.txt" -OutFile $sums
        $line = Get-Content $sums | Where-Object { $_ -match ('\s\*?' + [regex]::Escape($name) + '\s*$') } | Select-Object -First 1
        if (-not $line) { throw "SHA256SUMS.txt doesn't list $name." }
        $want = ($line -split '\s+')[0].ToLower()
        $got = (Get-FileHash -Algorithm SHA256 $setup).Hash.ToLower()
        if ($want -ne $got) { throw "The download doesn't match its checksum (expected $want, got $got). Nothing was installed." }
        $mb = [math]::Round((Get-Item $setup).Length / 1MB)
        Say "Downloaded $mb MB, checksum OK" 'DarkGray'

        $arguments = @()
        if ($env:TEACODE_SILENT -eq '1') {
            $arguments += '--silent'
            Say 'Installing...'
        } else {
            Say 'Opening the installer...'
        }
        $p = if ($arguments.Count) { Start-Process -FilePath $setup -ArgumentList $arguments -PassThru -Wait } else { Start-Process -FilePath $setup -PassThru -Wait }
        if ($p.ExitCode -ne 0) { throw "The installer stopped with exit code $($p.ExitCode). Its log: $env:TEMP\teacode-setup.log" }
        Write-Host ''
        Say 'teacode is installed. Find it in Start.' 'Green'
        Write-Host ''
    } finally {
        Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $dir
    }
}
