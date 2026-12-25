# Stops Mistral Nano on Strata: only the server (python.exe) and engine (strata-nemochonk.exe) that run from
# C:\strata-nano. Returns once they are gone with their memory and the log is closed.
function Get-Mine { @(Get-CimInstance Win32_Process -Filter "Name='strata-nemochonk.exe' OR Name='python.exe'" | Where-Object { $_.ExecutablePath -like 'C:\strata-nano\*' }) }
$procs = Get-Mine
if (-not $procs) {
  # A process started over SSH runs as administrator; teacode's daemon doesn't, and can't see or stop it.
  if (Get-NetTCPConnection -State Listen -LocalPort 18455 -ErrorAction SilentlyContinue) { 'It was started as administrator (over SSH): stop it from there.'; exit 1 }
  'not running'; exit 0
}
function Test-Gone($id, $seconds) {
  for ($i = 0; $i -lt $seconds * 4; $i++) {
    if (-not (Get-CimInstance Win32_Process -Filter "ProcessId=$id" -Property ProcessId)) { return $true }
    Start-Sleep -Milliseconds 250
  }
  return $false
}
# The server first, so that it doesn't start its engine again.
$launchers = @($procs | Where-Object Name -eq 'python.exe' | ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$($_.ParentProcessId)" } | Where-Object { $_.CommandLine -like '*C:\strata-nano\strata-nano.cmd*' })
foreach ($p in @($procs | Sort-Object { $_.Name -ne 'python.exe' })) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
foreach ($p in Get-Mine) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
foreach ($p in $procs) { if (-not (Test-Gone $p.ProcessId 50)) { "PID $($p.ProcessId) is still ending"; exit 1 } }
foreach ($l in $launchers) { [void](Test-Gone $l.ProcessId 10) }
"stopped $($procs.ProcessId -join ', ')"
