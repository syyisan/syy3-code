// @effect-diagnostics nodeBuiltinImport:off -- a cgroup is killed synchronously, also while the server exits.
import * as NodeFS from "node:fs";

import * as LaunchedChild from "../process/launchedChild.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";

// A login shell and the user manager can have a root-owned common ancestor. If the kernel refuses
// migration, ask systemd. Its stderr is reserved for telling the server the scope was not joined.
const JOIN_AGENT_SCOPE = `
join_agent_scope() {
  while :; do
    IFS= read -r t3_group || return 1
    case "$t3_group" in 0::*/"$1") break ;; esac
  done
  echo $$ > "/sys/fs/cgroup\${t3_group#0::}/cgroup.procs" && return 0
  case "$t3_group" in */user@*.service/*) t3_delegated=\${t3_group#*/user@} ;; *) return 1 ;; esac
  /usr/bin/busctl --system --allow-interactive-authorization=no --timeout=1s call \\
    org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager \\
    AttachProcessesToUnit ssau "user@\${t3_delegated%%/*}" "/\${t3_delegated#*/}" 1 "$$"
}
join_agent_scope "$2" 2>/dev/null < "/proc/$1/cgroup" >/dev/null || echo unscoped >&2
`;

// A group of its own inside the scope, which is delegated to us, also holds what a helper detaches
// with setsid. The server learns its path from stderr and ends it with the command.
const OWN_GROUP = `
own_group() {
  while :; do
    IFS= read -r t3_group || return 1
    case "$t3_group" in 0::*/"$1") break ;; esac
  done
  t3_group="/sys/fs/cgroup\${t3_group#0::}/t3-mcp-$$"
  mkdir -p "$t3_group" && echo $$ > "$t3_group/cgroup.procs" && echo "$t3_group"
}
t3_mcp_group=$(PATH=/usr/bin:/bin\${PATH:+:$PATH}; own_group "$2" 2>/dev/null < /proc/self/cgroup)
[ -z "$t3_mcp_group" ] || echo "$t3_mcp_group" >&2
shift 2`;

// fd 3 is a pipe only the server holds, so the watcher stops the command's group on EOF when the
// server crashes. It waits first: a well-behaved command exits by itself once its stdin closes.
// It leaves as soon as it is alone, so the server sees an empty group without waiting any longer.
// The shell enters the cwd itself: as a native cwd, a mount that hangs chdir freezes the server.
const RUN_WATCHED = `
alone() {
  if [ -n "$t3_mcp_group" ]; then
    while read -r t3_pid; do [ "$t3_pid" = "$t3_me" ] || return 1; done < "$t3_mcp_group/cgroup.procs"
    return
  fi
  t3_seen=
  while read -r t3_pid t3_parent t3_pgid t3_state; do
    case "$t3_state" in Z*) continue ;; esac
    if [ "$t3_pid" = "$t3_me" ]; then t3_seen=1
    elif [ "$t3_pgid" = "$$" ] && [ "$t3_parent" != "$t3_me" ]; then return 1; fi
  done <<T3_PROCESSES
$(exec ps -A -o pid= -o ppid= -o pgid= -o stat=)
T3_PROCESSES
  [ -n "$t3_seen" ]
}
{ PATH=/usr/bin:/bin\${PATH:+:$PATH}; read -r _ <&3; t3_me=$(exec sh -c 'echo $PPID')
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do alone && exit; sleep 0.1 || sleep 1; done
[ -z "$t3_mcp_group" ] || echo 1 > "$t3_mcp_group/cgroup.kill"; kill -KILL 0; } </dev/null >/dev/null 2>&1 &
cd -P -- "$1" || exit 125
shift
exec "$@" 3<&- 2>/dev/null`;

export interface StdioCommand {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly shell: boolean;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

/**
 * Starts an MCP command in its own process group, which `connectStdio` stops. With `scope`, the
 * command joins the agent's systemd scope by itself; `onUnscoped` hears when it could not.
 */
export function spawnStdioCommand(
  { command, args, shell, cwd, env }: StdioCommand,
  options: {
    readonly platform: NodeJS.Platform;
    readonly spawn?: LaunchedChild.Spawn | undefined;
    readonly scope?: { readonly unit: string; readonly agentPid: number | undefined } | undefined;
    readonly onUnscoped?: (pid: number) => void;
  },
) {
  if (options.platform === "win32") {
    const child = SpawnWorker.spawnPiped(command, args, { cwd, env, shell, windowsHide: true });
    child.stderr.resume();
    return child;
  }
  const { scope, spawn = LaunchedChild.spawnNative } = options;
  const child = spawn(
    "/bin/sh",
    [
      "-c",
      (scope ? JOIN_AGENT_SCOPE + OWN_GROUP : "t3_mcp_group=") + RUN_WATCHED,
      "t3-mcp",
      ...(scope ? [String(scope.agentPid), scope.unit] : []),
      cwd,
      command,
      ...args,
    ],
    { env, detached: true, stdio: ["pipe", "pipe", scope ? "pipe" : "ignore", "pipe"] },
  );
  let report = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    report += chunk.toString("utf8");
    if (report === "unscoped\n" && child.pid !== undefined) options.onUnscoped?.(child.pid);
  });
  const watch = child.stdio[3];
  if (watch && "end" in watch) {
    watch.on("error", () => {});
    // Node keeps a pipe past stdio open after the child exits, and the watcher waits on it.
    child.once("exit", () => watch.end());
  }
  const ownGroup = () => /^\/sys\/fs\/cgroup\/.+\/t3-mcp-\d+$/m.exec(report)?.[0];
  return Object.assign(child, {
    /** Kills what the command left in its group in the scope, in or out of its process group. */
    killDetached: () => {
      const group = ownGroup();
      if (group === undefined) return;
      try {
        NodeFS.writeFileSync(`${group}/cgroup.kill`, "1");
      } catch {}
    },
    detachedRuns: () => {
      const group = ownGroup();
      if (group === undefined) return false;
      try {
        return NodeFS.readFileSync(`${group}/cgroup.events`, "utf8").includes("populated 1");
      } catch {
        return false;
      }
    },
  });
}
