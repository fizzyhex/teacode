# Install or update teacode on Windows:
#
#   irm https://github.com/fizzyhex/teacode/releases/latest/download/install.ps1 | iex
#
# Downloads the teacode setup from GitHub Releases, checks it against the release's
# SHA256SUMS.txt and opens it. It installs for you only (no admin) into
# %LOCALAPPDATA%\teacode and adds teacode to Start. Run it again to update; your
# sessions and settings stay.
#
# Options, as environment variables set before running it:
#
#   $env:TEACODE_VERSION = '0.0.1'   that version instead of the latest
#   $env:TEACODE_SILENT  = '1'       install without the installer window
#
# `iex` runs this in your own session, so everything happens inside the script block
# below: no variables or functions are left behind (and a top-level param() would bind
# into, or clash with, the session's own variables).
#
# ASCII only: Windows PowerShell 5 may read a downloaded script in the ANSI code page.

& {
    param([string]$Version, [bool]$Silent)
    $ErrorActionPreference = 'Stop'
    $repo = 'fizzyhex/teacode'
    # Where the release files are (tests point this at a local server).
    $from = if ($env:TEACODE_INSTALL_URL) { $env:TEACODE_INSTALL_URL.TrimEnd('/') } else { $null }

    function Say([string]$text, [string]$color = 'Gray') { Write-Host "  $text" -ForegroundColor $color }
    function Fail([string]$text) {
        Say $text 'Red'
        Say 'teacode was not installed.' 'DarkGray'
        Write-Host ''
        throw [OperationCanceledException]::new('teacode-install-failed')
    }

    # A short reason for a failed download, without .NET's stack of wrappers.
    function Why($err, [string]$what) {
        $ex = $err.Exception
        while ($ex.InnerException -and -not ($ex -is [Net.WebException])) { $ex = $ex.InnerException }
        if ($ex -is [Net.WebException]) {
            $status = $null
            if ($ex.Response -is [Net.HttpWebResponse]) { $status = [int]$ex.Response.StatusCode }
            if ($status -eq 404) { return "$what isn't there (404)." }
            if ($status -eq 403 -or $status -eq 429) { return "GitHub is limiting downloads from this network right now ($status). Try again in a few minutes." }
            if ($status) { return "$what failed: HTTP $status." }
            switch ($ex.Status) {
                'NameResolutionFailure' { return "Can't reach GitHub: check your internet connection." }
                'ConnectFailure' { return "Can't connect to GitHub: check your internet connection or proxy." }
                'Timeout' { return "Downloading $what timed out: check your connection and try again." }
                'TrustFailure' { return "The secure connection to GitHub failed (TLS). Check the date and time, or a proxy that inspects HTTPS." }
            }
        }
        return "$what failed: $($ex.Message)"
    }

    # Downloads $url to $file with a progress line (PowerShell's own progress bar makes
    # Invoke-WebRequest crawl on Windows PowerShell 5).
    function Fetch([string]$url, [string]$file, [string]$label) {
        $req = [Net.WebRequest]::Create($url)
        $req.Timeout = 30000
        if ($req -is [Net.HttpWebRequest]) {
            $req.UserAgent = 'teacode-install'
            $req.ReadWriteTimeout = 60000
        }
        $res = $req.GetResponse()
        try {
            $total = $res.ContentLength
            $in = $res.GetResponseStream()
            $out = [IO.File]::Create($file)
            try {
                $buf = New-Object byte[] (1MB)
                $done = 0L
                $shown = -1
                # Redrawing one line needs a console; in a log, show every 25%.
                $step = 1
                try { if ([Console]::IsOutputRedirected) { $step = 25 } } catch {}
                while (($n = $in.Read($buf, 0, $buf.Length)) -gt 0) {
                    $out.Write($buf, 0, $n)
                    $done += $n
                    if ($label -and $total -gt 0) {
                        $pct = [int][Math]::Floor(100 * $done / $total)
                        if ($pct -ne $shown -and ($pct % $step -eq 0 -or $done -eq $total)) {
                            $shown = $pct
                            $bar = ('#' * [int][Math]::Floor($pct / 4)).PadRight(25, '.')
                            $text = '  {0} [{1}] {2,3}%  {3:N0} / {4:N0} MB ' -f $label, $bar, $pct, [Math]::Floor($done / 1MB), [Math]::Round($total / 1MB)
                            if ($step -eq 1) { Write-Host "`r$text" -NoNewline } else { Write-Host $text }
                        }
                    }
                }
                if ($label -and $step -eq 1) { Write-Host '' }
            } finally {
                $out.Dispose()
                $in.Dispose()
            }
        } finally {
            $res.Close()
        }
    }

    try {
        if ([Environment]::OSVersion.Platform -ne 'Win32NT') { Fail 'This installer is for Windows. On macOS and Linux, build teacode from source for now.' }
        if (-not [Environment]::Is64BitOperatingSystem) { Fail 'teacode needs 64-bit Windows 10 or 11.' }
        try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}

        # Which release: the pinned one, or whatever releases/latest points at. Both read only
        # github.com downloads, not the rate-limited GitHub API.
        $pin = if ($Version) { $Version.Trim().TrimStart('v') } else { $null }
        $base = if ($from) { $from } elseif ($pin) { "https://github.com/$repo/releases/download/v$pin" } else { "https://github.com/$repo/releases/latest/download" }

        $dir = Join-Path ([IO.Path]::GetTempPath()) ('teacode-install-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
        try {
            Write-Host ''
            Write-Host '  teacode installer' -ForegroundColor Green
            Write-Host ''

            $sums = Join-Path $dir 'SHA256SUMS.txt'
            try { Fetch "$base/SHA256SUMS.txt" $sums '' } catch {
                if ($pin) { Fail ((Why $_ "teacode $pin") + " See https://github.com/$repo/releases for the versions there are.") }
                Fail (Why $_ 'Finding the latest teacode')
            }
            $line = Get-Content $sums | Where-Object { $_ -match '^[0-9a-fA-F]{64}\s+\*?teacode-setup-(\S+)-x64\.exe\s*$' } | Select-Object -First 1
            if (-not $line) { Fail "That release's SHA256SUMS.txt lists no teacode setup." }
            $want = ($line -split '\s+')[0].ToLower()
            $name = ($line -split '\s+')[1].TrimStart('*')
            $version = $name -replace '^teacode-setup-(.+)-x64\.exe$', '$1'
            if ($pin -and $pin -ne $version) { Fail "Asked for teacode $pin, but that release holds $version." }

            # What's there now (the setup installs into the sandbox when TEACODE_INSTALL_SANDBOX is set).
            $local = if ($env:TEACODE_INSTALL_SANDBOX) { Join-Path $env:TEACODE_INSTALL_SANDBOX 'LocalAppData' } else { $env:LOCALAPPDATA }
            $installed = Join-Path $local 'teacode'
            $marker = Join-Path $installed 'install.json'
            $now = $null
            $stamp = $null
            if (Test-Path $marker) {
                try { $now = (Get-Content -Raw $marker | ConvertFrom-Json).version } catch {}
                $stamp = (Get-Item $marker).LastWriteTimeUtc
            }
            if ($now -and $now -eq $version) {
                Say "teacode $version is already installed: installing it again." 'DarkGray'
            } elseif ($now) {
                Say "Updating teacode $now to $version." 'White'
            } elseif (Test-Path (Join-Path $installed 'teacode-ui.exe')) {
                Say "Replacing the development build in $installed with teacode $version." 'White'
                Say 'Your sessions and settings stay.' 'DarkGray'
            } else {
                Say "Installing teacode $version." 'White'
            }
            $running = @(Get-Process -Name 'teacode-ui', 'teacode-daemon' -ErrorAction SilentlyContinue | Where-Object {
                try { $_.Path -and $_.Path.StartsWith($installed, [StringComparison]::OrdinalIgnoreCase) } catch { $false }
            })
            if ($running.Count) { Say 'teacode is running: the installer closes it and opens it again when it is done.' 'DarkGray' }
            Write-Host ''

            $setup = Join-Path $dir $name
            try { Fetch "$base/$name" $setup 'Downloading' } catch { Write-Host ''; Fail (Why $_ "Downloading $name") }
            $got = (Get-FileHash -Algorithm SHA256 $setup).Hash.ToLower()
            if ($want -ne $got) { Fail "The download doesn't match SHA256SUMS.txt (expected $want, got $got). Nothing was installed; try again." }
            Say 'Checksum OK (SHA-256 matches the release).' 'DarkGray'

            $log = Join-Path ([IO.Path]::GetTempPath()) 'teacode-setup.log'
            if ($Silent) {
                Say 'Installing...'
                $p = Start-Process -FilePath $setup -ArgumentList '--silent' -PassThru -Wait
            } else {
                Say 'The installer window is open: choose Install there.'
                $p = Start-Process -FilePath $setup -PassThru -Wait
            }
            if ($p.ExitCode -ne 0) { Fail "The installer stopped with exit code $($p.ExitCode). Its log: $log" }
            $after = $null
            if ((Test-Path $marker) -and (Get-Item $marker).LastWriteTimeUtc -ne $stamp) {
                try { $after = (Get-Content -Raw $marker | ConvertFrom-Json).version } catch {}
            }
            Write-Host ''
            if ($after -eq $version) {
                Say "teacode $version is installed. Open it from Start, or type teacode in a new terminal." 'Green'
            } else {
                Say 'The installer closed without installing teacode. Run this again whenever you like.' 'Yellow'
            }
            Write-Host ''
        } finally {
            Remove-Item -Recurse -Force -ErrorAction SilentlyContinue $dir
        }
    } catch {
        # Fail has said why; anything else is a surprise worth showing whole.
        if ($_.Exception.Message -ne 'teacode-install-failed') {
            Write-Host ''
            Say "Something went wrong: $($_.Exception.Message)" 'Red'
            Say 'teacode was not installed. Please report this at https://github.com/fizzyhex/teacode/issues' 'DarkGray'
            Write-Host ''
        }
        $global:LASTEXITCODE = 1
    }
} $env:TEACODE_VERSION ($env:TEACODE_SILENT -eq '1')
