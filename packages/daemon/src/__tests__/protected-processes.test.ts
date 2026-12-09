import { describe, expect, test } from "bun:test";
import { scanKillCommand } from "../tools/kill-scan.ts";
import {
  protectedNote,
  localPort,

  protectedHits,
  resolveProtected,
  type ProcessRow,

} from "../tools/protected-processes.ts";

/**
 * The machine from incident c17193b2: the daemon (bun 500) under the tray
 * (teacode-ui 400); Strata's server.py (9480) listening on 18451 under its
 * launcher (14016); the agent's own shell (bash 600) and a python it started (601).
 */
const PROCS: ProcessRow[] = [
  { pid: 4, ppid: 0, name: "System", commandLine: "" },
  { pid: 100, ppid: 4, name: "services.exe", commandLine: "" },
  { pid: 200, ppid: 100, name: "explorer.exe", commandLine: "" },
  { pid: 400, ppid: 200, name: "teacode-ui.exe", commandLine: "teacode-ui.exe" },
  { pid: 500, ppid: 400, name: "bun.exe", commandLine: "bun run packages/daemon/src/index.ts" },
  { pid: 600, ppid: 500, name: "bash.exe", commandLine: "bash -c 'python test.py'" },
  { pid: 601, ppid: 600, name: "python.exe", commandLine: "python test.py" },
  { pid: 14016, ppid: 200, name: "python.exe", commandLine: "python launch_strata.py" },
  { pid: 9480, ppid: 14016, name: "python.exe", commandLine: "python server.py --port 18451" },
  { pid: 7000, ppid: 200, name: "ollama.exe", commandLine: "ollama serve" },
  { pid: 7100, ppid: 200, name: "notepad.exe", commandLine: "notepad" },
];
const PORTS = new Map<number, number[]>([[18451, [9480]]]);
const ENDPOINTS = [{ label: "Strata", baseUrl: "http://127.0.0.1:18451/v1" }];

function entries(userEntries: string[] = []) {
  return resolveProtected({ selfPid: 500, procs: PROCS, portOwners: PORTS, endpoints: ENDPOINTS, userEntries });
}

function hitsOf(command: string, userEntries: string[] = []): number[] {
  return protectedHits(scanKillCommand(command), entries(userEntries), PROCS)
    .map((h) => h.pid)
    .sort((a, b) => a - b);
}

describe("kill scan", () => {
  test("the exact c17193b2 command: two taskkills by PID in Git Bash's // form", () => {
    const intents = scanKillCommand("taskkill //PID 9480 //F; taskkill //PID 14016 //F");
    expect(intents.map((i) => i.pids)).toEqual([[9480], [14016]]);
  });

  test("commands that stop nothing find nothing", () => {
    for (const cmd of ["ps aux | grep python; tasklist | grep -i p", "git log --skill", "echo kill", "ls -la", "tc stop sh-1234"]) {
      expect(scanKillCommand(cmd).filter((i) => i.pids.length || i.names.length || i.all)).toEqual([]);
    }
  });

  test("POSIX kill: signals are not PIDs; -1 is every process; -PGID is a group", () => {
    expect(scanKillCommand("kill -9 9480")[0]!.pids).toEqual([9480]);
    expect(scanKillCommand("kill -s KILL 9480 14016")[0]!.pids).toEqual([9480, 14016]);
    expect(scanKillCommand("kill -9 -1")[0]!.all).toBe(true);
    const group = scanKillCommand("kill -- -14016")[0]!;
    expect(group.pids).toEqual([14016]);
    expect(group.tree).toBe(true);
  });

  test("taskkill forms: /IM, /T, /FI, -pid", () => {
    expect(scanKillCommand("taskkill /F /IM python.exe")[0]!.names[0]).toMatchObject({ pattern: "python.exe", mode: "exact" });
    expect(scanKillCommand("taskkill /T /F /PID 14016")[0]!.tree).toBe(true);
    expect(scanKillCommand('taskkill /F /FI "PID eq 9480"')[0]!.pids).toEqual([9480]);
    expect(scanKillCommand("taskkill.exe -pid 9480 -f")[0]!.pids).toEqual([9480]);
  });

  test("PowerShell forms", () => {
    expect(scanKillCommand("Stop-Process -Id 9480 -Force")[0]!.pids).toEqual([9480]);
    expect(scanKillCommand("Stop-Process 9480,14016")[0]!.pids).toEqual([9480, 14016]);
    expect(scanKillCommand("spps -Name python")[0]!.names[0]!.pattern).toBe("python");
    expect(scanKillCommand("kill -Id 9480")[0]!.pids).toEqual([9480]);
    expect(scanKillCommand("Get-Process python | Stop-Process -Force")[0]!.names[0]!.pattern).toBe("python");
    expect(scanKillCommand("Get-Process | Stop-Process")[0]!.all).toBe(true);
    expect(scanKillCommand("(Get-Process -Id 9480).Kill()").some((i) => i.pids.includes(9480))).toBe(true);
    expect(scanKillCommand("[System.Diagnostics.Process]::GetProcessById(9480).Kill()").some((i) => i.pids.includes(9480))).toBe(true);
    expect(
      scanKillCommand('Get-CimInstance Win32_Process -Filter "ProcessId=9480" | Invoke-CimMethod -MethodName Terminate')[0]!.pids,
    ).toEqual([9480]);
  });

  test("wmic, nested shells, sudo, xargs and $(pgrep)", () => {
    expect(scanKillCommand('wmic process where "processid=9480" delete')[0]!.pids).toEqual([9480]);
    expect(scanKillCommand("wmic process where name='python.exe' call terminate")[0]!.names[0]!.pattern).toBe("python.exe");
    expect(scanKillCommand('powershell -NoProfile -Command "Stop-Process -Id 9480"').some((i) => i.pids.includes(9480))).toBe(true);
    expect(scanKillCommand('bash -c "kill -9 9480"').some((i) => i.pids.includes(9480))).toBe(true);
    expect(scanKillCommand('cmd /c "taskkill /PID 9480 /F"').some((i) => i.pids.includes(9480))).toBe(true);
    expect(scanKillCommand("sudo kill 9480")[0]!.pids).toEqual([9480]);
    expect(scanKillCommand("pgrep -f server.py | xargs kill -9")[0]!.names[0]).toMatchObject({ pattern: "server.py", fullCommand: true });
    expect(scanKillCommand("kill $(pgrep python)").some((i) => i.names.some((n) => n.pattern === "python"))).toBe(true);
    expect(scanKillCommand("python -c 'import os; os.kill(9480, 9)'").some((i) => i.pids.includes(9480))).toBe(true);
  });
});

describe("protected processes", () => {
  test("the daemon, its launchers, the endpoint's server and its launcher, Ollama; not the agent's own or the OS's", () => {
    const pids = entries().map((e) => e.pid).sort((a, b) => a - b);
    expect(pids).toEqual([400, 500, 7000, 9480, 14016]);
    expect(entries().find((e) => e.pid === 9480)!.label).toBe("Strata's model server (port 18451)");
  });

  test("the c17193b2 command targets Strata; killing the agent's own python does not", () => {
    expect(hitsOf("taskkill //PID 9480 //F; taskkill //PID 14016 //F")).toEqual([9480, 14016]);
    expect(hitsOf("kill 601")).toEqual([]);
    expect(hitsOf("taskkill /PID 7100 /F")).toEqual([]);
  });

  test("by name, pattern, tree and everything", () => {
    expect(hitsOf("taskkill /F /IM python.exe")).toEqual([9480, 14016]);
    expect(hitsOf("pkill -f server.py")).toEqual([9480]);
    expect(hitsOf("pkill python")).toEqual([9480, 14016]);
    expect(hitsOf("taskkill /IM bun.exe /F")).toEqual([500]);
    expect(hitsOf("Stop-Process -Name ollama")).toEqual([7000]);
    expect(hitsOf("taskkill /T /F /PID 400")).toEqual([400, 500]);
    expect(hitsOf("kill -9 -1")).toEqual([400, 500, 7000, 9480, 14016]);
    expect(hitsOf("killall notepad")).toEqual([]);
  });

  test("the owner's list: PIDs and names", () => {
    expect(hitsOf("taskkill /PID 7100", ["7100"])).toEqual([7100]);
    expect(hitsOf("taskkill /IM notepad.exe", ["notepad.exe"])).toEqual([7100]);
    expect(hitsOf("taskkill /IM notepad.exe", ["note*"])).toEqual([7100]);
  });

  test("the reviewer's note names what they are and the agent's own shells", () => {
    const hits = protectedHits(scanKillCommand("taskkill //PID 9480 //F; taskkill //PID 14016 //F"), entries(), PROCS);
    const msg = protectedNote(hits, [{ id: "sh-5dfe5d81", title: "Run tests" }], { backendPort: 18451 });
    expect(msg).toContain("9480 is Strata's model server (port 18451), this session's backend");
    expect(msg).toContain("14016 is the launcher of Strata's model server");
    expect(msg).toContain("sh-5dfe5d81");
    expect(msg).toContain("tc stop");
  });

  test("localPort: loopback only", () => {
    expect(localPort("http://127.0.0.1:18451/v1")).toBe(18451);
    expect(localPort("http://localhost:11434")).toBe(11434);
    expect(localPort("https://api.example.com/v1")).toBeNull();
  });
});

