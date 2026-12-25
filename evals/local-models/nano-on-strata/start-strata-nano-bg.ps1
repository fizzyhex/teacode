# Starts Mistral Nano on Strata detached, with the guard that ends it when free RAM runs out (guard-strata-nano.ps1): a
# machine without RAM can't be reached any more. -Config: another run configuration, for a trial. Does nothing when it already runs.
param([string]$Config = 'C:\strata-nano\strata-nano.json', [int]$FloorMB = 4096)
$port = 18455
$busy = Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue
if ($busy) { "already running: port $port is held by PID $($busy[0].OwningProcess)"; exit 0 }
function Get-Mine { Get-CimInstance Win32_Process -Filter "Name='strata-nemochonk.exe' OR Name='python.exe'" | Where-Object { $_.ExecutablePath -like 'C:\strata-nano\*' } }
$mine = @(Get-Mine)
if ($mine) { "already loading: PID $($mine[0].ProcessId)"; exit 0 }
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*C:\strata-nano\guard-strata-nano.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
# Once in a while, right after another model was stopped, the guard doesn't come up at the first try.
$up = $false; $why = @()
for ($try = 1; $try -le 3 -and -not $up; $try++) {
  $g = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\strata-nano\guard-strata-nano.ps1 -FloorMB $FloorMB" }
  if ($g.ReturnValue -eq 0) {
    # Up means: it has written its first line, so it is watching.
    for ($i = 0; $i -lt 40 -and -not $up; $i++) {
      Start-Sleep -Milliseconds 500
      if (-not (Get-Process -Id $g.ProcessId -ErrorAction SilentlyContinue)) { break }
      $up = [bool](Get-Content C:\strata-nano\logs\guard.log -Tail 5 -ErrorAction SilentlyContinue | Where-Object { $_ -like "*guard $($g.ProcessId) on*" })
    }
  }
  if (-not $up) {
    $why += "try ${try}: created $($g.ReturnValue), PID $($g.ProcessId), after $($i / 2) s"
    "$(Get-Date -f 'HH:mm:ss') guard didn't start: $($why[-1])" | Add-Content C:\strata-nano\logs\guard.log
    if ($g.ProcessId) { Stop-Process -Id $g.ProcessId -Force -ErrorAction SilentlyContinue }
  }
}
if (-not $up) { "the RAM guard did not start, so Nano was not started: $($why -join '; ')"; exit 1 }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = "conhost.exe --headless cmd.exe /c C:\strata-nano\strata-nano.cmd $Config"; CurrentDirectory = 'C:\strata-nano'
}
if ($r.ReturnValue -ne 0) { "start failed: $($r.ReturnValue)"; exit 1 }
# The server listens only once the model is loaded, so a load that fails is seen here: its processes go away.
for ($i = 0; $i -lt 100; $i++) {
  Start-Sleep 1
  if (Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction SilentlyContinue) { "ready after $i s, guard PID $($g.ProcessId)"; exit 0 }
  if ($i -ge 8 -and -not (Get-Mine)) {
    'it ended while loading:'; Get-Content C:\strata-nano\logs\server.log -Tail 8; Get-Content C:\strata-nano\logs\guard.log -Tail 2; exit 1
  }
}
"still loading: PID $($r.ProcessId), guard PID $($g.ProcessId)"
