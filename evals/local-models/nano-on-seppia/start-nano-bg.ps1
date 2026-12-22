# Starts a Mistral Nano detached, with the guard that ends it when free RAM runs out (guard-nano.ps1): a machine
# without RAM can't be reached any more. -Name: uncensored or original, each with its own port. -Options: other tuning options for a trial run. Does nothing when it already runs.
param([string]$Name = 'uncensored', [int]$Port = $(if ($Name -eq 'original') { 18454 } else { 18453 }), [string]$Options = '', [int]$FloorMB = 4096)
$busy = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
if ($busy) { "already running: port $Port is held by PID $($busy[0].OwningProcess)"; exit 0 }
$mine = Get-CimInstance Win32_Process -Filter "Name='seppia.exe'" | Where-Object { $_.ExecutablePath -like 'C:\seppia-nano\*' }
if ($mine) {
  if (@($mine)[0].CommandLine -notlike "*--port $Port*") { "the other Mistral Nano is running (PID $(@($mine)[0].ProcessId)): stop it first"; exit 1 }
  "already loading: PID $(@($mine)[0].ProcessId)"; exit 0
}
Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" | Where-Object { $_.CommandLine -like '*C:\seppia-nano\guard-nano.ps1*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
$g = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File C:\seppia-nano\guard-nano.ps1 -FloorMB $FloorMB" }
Start-Sleep 3
if (-not (Get-Process -Id $g.ProcessId -ErrorAction SilentlyContinue)) { 'the RAM guard did not start, so Nano was not started'; exit 1 }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = "conhost.exe --headless cmd.exe /c C:\seppia-nano\$Name.cmd $Options".Trim(); CurrentDirectory = 'C:\seppia-nano'
}
if ($r.ReturnValue -ne 0) { "start failed: $($r.ReturnValue)"; exit 1 }
# Seppia listens only once the model is loaded, so a load that fails is seen here: its process goes away.
for ($i = 0; $i -lt 100; $i++) {
  Start-Sleep 1
  if (Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue) { "ready after $i s, guard PID $($g.ProcessId)"; exit 0 }
  if ($i -ge 5 -and -not (Get-CimInstance Win32_Process -Filter "Name='seppia.exe'" | Where-Object { $_.ExecutablePath -like 'C:\seppia-nano\*' })) {
    'it ended while loading:'; Get-Content "C:\seppia-nano\logs\$Name.log" -Tail 6; Get-Content C:\seppia-nano\logs\guard.log -Tail 2; exit 1
  }
}
"still loading: PID $($r.ProcessId), guard PID $($g.ProcessId)"
