# Watches free RAM while Mistral Nano loads and runs on Strata, and ends it (only python.exe and strata-nemochonk.exe
# from C:\strata-nano) when less than -FloorMB stays available. Before that, below -TrimMB, it hands pages Strata isn't
# using back to Windows; the experts it has pinned in RAM can't be handed back. Runs on this machine, so it works
# without SSH. Ends a minute after Nano has gone.
# It also takes Nano out of Windows' efficiency mode, which a process without a window falls into: its CPU threads then
# share the 8 slow cores, and replies come many times slower (measured with Seppia, 22 December 2026).
param([int]$FloorMB = 4096, [int]$TrimMB = 6144, [string]$Log = 'C:\strata-nano\logs\guard.log')
[Diagnostics.Process]::GetCurrentProcess().PriorityClass = 'High'
New-Item -ItemType Directory -Force (Split-Path $Log) | Out-Null
function Get-Nano { foreach ($n in 'strata-nemochonk', 'python') { foreach ($p in [Diagnostics.Process]::GetProcessesByName($n)) { $path = ''; try { $path = $p.MainModule.FileName } catch {}; if ($path -like 'C:\strata-nano\*') { $p } } } }
Add-Type -Namespace Nano -Name Memory -MemberDefinition '[DllImport("psapi.dll", SetLastError = true)] public static extern bool EmptyWorkingSet(IntPtr process);'
Add-Type -Namespace Nano -Name Power -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct State { public uint Version; public uint ControlMask; public uint StateMask; }
[DllImport("kernel32.dll", SetLastError = true)] public static extern bool SetProcessInformation(IntPtr process, int kind, ref State state, int size);
'@
$full = New-Object Nano.Power+State; $full.Version = 1; $full.ControlMask = 1; $full.StateMask = 0
$awake = @{}
$free = New-Object Diagnostics.PerformanceCounter('Memory', 'Available MBytes')
[void]$free.NextValue()
"$(Get-Date -f 'HH:mm:ss') guard $PID on: floor $FloorMB MB, now $([int]$free.NextValue()) MB" | Add-Content $Log
$looked = [DateTime]::MinValue; $trims = 0; $trimmed = [DateTime]::MinValue; $low = 0; $lowest = 1e9; $said = Get-Date; $seen = Get-Date
while (((Get-Date) - $seen).TotalSeconds -lt 60) {
  if (((Get-Date) - $looked).TotalSeconds -ge 1) {
    $looked = Get-Date
    foreach ($p in Get-Nano) {
      if (-not $awake[$p.Id]) { $awake[$p.Id] = $true; "$(Get-Date -f 'HH:mm:ss') $($p.ProcessName) $($p.Id) out of efficiency mode: $([Nano.Power]::SetProcessInformation($p.Handle, 4, [ref]$full, 12))" | Add-Content $Log }
    }
  }
  $mb = $free.NextValue()
  if ($mb -lt $lowest) { $lowest = $mb }
  if ($mb -lt $FloorMB) { $low++ } else { $low = 0 }
  if ($mb -lt $TrimMB -and ((Get-Date) - $trimmed).TotalSeconds -ge 10) {
    foreach ($p in Get-Nano) { try { if ([Nano.Memory]::EmptyWorkingSet($p.Handle)) { $trims++ } } catch {} }
    $trimmed = Get-Date
  }
  # Two looks in a row (half a second), or once far below.
  if ($low -ge 2 -or $mb -lt $FloorMB / 2) {
    foreach ($p in Get-Nano) {
      try { $p.Kill(); "$(Get-Date -f 'HH:mm:ss') STOPPED $($p.ProcessName) $($p.Id): $([int]$mb) MB free" | Add-Content $Log } catch { "kill $($p.Id): $_" | Add-Content $Log }
    }
    $low = 0; Start-Sleep 20
  }
  if (((Get-Date) - $said).TotalSeconds -ge 15) {
    if (Get-Nano) { $seen = Get-Date }
    if ((Get-Item $Log).Length -gt 2MB) { Move-Item $Log "$Log.old" -Force }
    "$(Get-Date -f 'HH:mm:ss') free $([int]$mb) MB, lowest $([int]$lowest) MB, handed back $trims times" | Add-Content $Log; $said = Get-Date; $lowest = $mb; $trims = 0
  }
  Start-Sleep -Milliseconds 250
}
"$(Get-Date -f 'HH:mm:ss') guard $PID off" | Add-Content $Log
