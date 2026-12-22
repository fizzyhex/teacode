# Stops Mistral Nano: only seppia.exe processes that run from C:\seppia-nano (Qwen4's run from D:\seppia).
# Returns once they are gone with their memory and the log is closed.
$procs = @(Get-CimInstance Win32_Process -Filter "Name='seppia.exe'" | Where-Object { $_.ExecutablePath -like 'C:\seppia-nano\*' })
if (-not $procs) {
  # A process started over SSH runs as administrator; teacode's daemon doesn't, and can't see or stop it.
  if (Get-NetTCPConnection -State Listen -LocalPort 18453 -ErrorAction SilentlyContinue) { 'It was started as administrator (over SSH): stop it from there.'; exit 1 }
  'not running'; exit 0
}
function Test-Gone($id, $seconds) {
  for ($i = 0; $i -lt $seconds * 4; $i++) {
    if (-not (Get-CimInstance Win32_Process -Filter "ProcessId=$id" -Property ProcessId)) { return $true }
    Start-Sleep -Milliseconds 250
  }
  return $false
}
foreach ($p in $procs) {
  Stop-Process -Id $p.ProcessId -Force
  if (-not (Test-Gone $p.ProcessId 100)) { "PID $($p.ProcessId) is still ending"; exit 1 }
  # Its launcher (the .cmd) writes the last line of the log, then ends.
  $parent = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)"
  if ($parent.CommandLine -like '*C:\seppia-nano\*.cmd*') { [void](Test-Gone $parent.ProcessId 10) }
  "stopped $($p.ProcessId)"
}
