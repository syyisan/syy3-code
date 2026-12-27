import * as LaunchedChild from "../process/launchedChild.ts";
import * as SpawnWorker from "../process/SpawnWorker.ts";

// A login shell and the user manager can have a root-owned common ancestor. If the kernel refuses
// migration, ask systemd. Its stderr is reserved for telling the server the scope was not joined.
const JOIN_AGENT_SCOPE = `
join_agent_scope() {
  while :; do
    IFS= read -r group || return 1
    case "$group" in 0::*/"$1") break ;; esac
  done
  echo $$ > "/sys/fs/cgroup\${group#0::}/cgroup.procs" && return 0
  case "$group" in */user@*.service/*) delegated=\${group#*/user@} ;; *) return 1 ;; esac
  /usr/bin/busctl --system --allow-interactive-authorization=no --timeout=1s call \\
    org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager \\
    AttachProcessesToUnit ssau "user@\${delegated%%/*}" "/\${delegated#*/}" 1 "$$"
}
join_agent_scope "$2" 2>/dev/null < "/proc/$1/cgroup" >/dev/null || echo unscoped >&2
shift 2`;

// fd 3 is a pipe only the server holds, so the watcher stops the command's group on EOF when the
// server crashes. It waits first: a well-behaved command exits by itself once its stdin closes.
// The shell enters the cwd itself: as a native cwd, a mount that hangs chdir freezes the server.
const RUN_WATCHED = `
{ PATH=/usr/bin:/bin\${PATH:+:$PATH}; read -r _ <&3; sleep 2; kill -KILL 0; } </dev/null >/dev/null 2>&1 &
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
      scope ? JOIN_AGENT_SCOPE + RUN_WATCHED : RUN_WATCHED,
      "t3-mcp",
      ...(scope ? [String(scope.agentPid), scope.unit] : []),
      cwd,
      command,
      ...args,
    ],
    { env, detached: true, stdio: ["pipe", "pipe", scope ? "pipe" : "ignore", "pipe"] },
  );
  child.stderr
    ?.once("data", () => child.pid !== undefined && options.onUnscoped?.(child.pid))
    .resume();
  const watch = child.stdio[3];
  if (watch && "end" in watch) {
    watch.on("error", () => {});
    // Node keeps a pipe past stdio open after the child exits, and the watcher waits on it.
    child.once("exit", () => watch.end());
  }
  return child;
}
