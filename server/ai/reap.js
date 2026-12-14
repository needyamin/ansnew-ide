/**
 * Orphan reaper — closes the model-server leak on Windows.
 *
 * The bridge stops its inference server on every graceful path (exit, SIGINT,
 * SIGHUP, SIGBREAK). What it cannot survive is `TerminateProcess`: Task Manager,
 * `Stop-Process -Force`, or a crashed console window. Windows does not kill a
 * child when its parent dies, so the model server keeps running, keeps its port,
 * and keeps its ~3 GB resident. Restart the IDE five times that way and the
 * machine is holding five models.
 *
 * Measured on this machine after five such restarts: free RAM 1.8 GB, with
 * gateways on ports 8191–8195 all serving the same weights.
 *
 * So the next bridge cleans up before it starts. Only processes whose *parent is
 * gone* are touched, and only when they are this IDE's own model servers — a
 * server with a living parent belongs to a bridge that is still using it.
 */
import { execFile } from 'node:child_process';

/**
 * Command lines that identify this IDE's model server and nothing else.
 *
 * The path half of the test is what keeps this narrow: another project's
 * llama-server must never match, so the executable name alone is not enough.
 */
const OWN_SERVERS = 'llama-server';
const OWN_PATHS = 'ANSNEWIDE|Spid3rIDE|\\.spid3r-data|vendor\\\\llama';
const POSIX_OWN_RE = /ANSNEWIDE|Spid3rIDE|ansnew-ide|spid3r-ide|\.spid3r-data|vendor\/llama/i;

/**
 * Kills model servers left behind by dead bridges on Windows, macOS, and Linux.
 *
 * Resolves with the PIDs it killed. Never rejects: a failed sweep must not stop
 * the IDE from starting, it only means the leak persists for this launch.
 */
export function reapOrphanedModelServers({ timeoutMs = 8000 } = {}) {
  if (process.platform !== 'win32') {
    return new Promise((resolve) => {
      execFile('ps', ['-eo', 'pid=,ppid=,args='], { timeout: timeoutMs }, (err, stdout) => {
        if (err) {
          resolve([]);
          return;
        }
        const killed = [];
        for (const line of String(stdout || '').split('\n')) {
          const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
          if (!m) continue;
          const pid = Number(m[1]);
          const ppid = Number(m[2]);
          const args = m[3] || '';
          if (ppid !== 1 || !Number.isInteger(pid) || pid <= 0) continue;
          if (!args.includes(OWN_SERVERS) || !POSIX_OWN_RE.test(args)) continue;
          try {
            process.kill(pid, 'SIGTERM');
            killed.push(pid);
          } catch {
            /* already exited or permission denied */
          }
        }
        resolve(killed);
      });
    });
  }

  const script = [
    '$alive = @{}',
    '$names = @{}',
    // One pass: which pids exist, and what each is. The name map is what lets
    // us recognise a recycled parent pid below.
    'Get-Process -ErrorAction SilentlyContinue | ForEach-Object { $alive[[int]$_.Id] = $true; $names[[int]$_.Id] = $_.ProcessName }',
    '$orphans = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {',
    `  $_.CommandLine -match '${OWN_SERVERS}' -and $_.CommandLine -match '${OWN_PATHS}' -and (`,
    // Parent is gone (the normal orphan), OR the parent pid now belongs to a
    // different process — Windows reuses pids, so a llama-server whose bridge
    // died can end up "parented" by a browser or a service. A live bridge is
    // node.exe, so anything else is not a live owner.
    '    -not $alive.ContainsKey([int]$_.ParentProcessId) -or',
    "    $names[[int]$_.ParentProcessId] -notmatch '^node$'",
    '  )',
    '}',
    'foreach ($p in $orphans) {',
    '  Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue',
    '  Write-Output $p.ProcessId',
    '}',
  ].join('\n');

  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: timeoutMs, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve([]);
          return;
        }
        const pids = String(stdout)
          .split(/\s+/)
          .map((s) => Number(s))
          .filter((n) => Number.isInteger(n) && n > 0);
        resolve(pids);
      }
    );
  });
}
