// @effect-diagnostics nodeBuiltinImport:off -- Win32 process creation is reached through ffi-rs.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const KERNEL32 = "t3-kernel32-process";
const CREATE_NEW_PROCESS_GROUP = 0x0200;
const CREATE_UNICODE_ENVIRONMENT = 0x0400;
const CREATE_NO_WINDOW = 0x0800_0000;
const STARTF_USESTDHANDLES = 0x0100;
const GENERIC_READ = 0x8000_0000;
const FILE_APPEND_DATA = 0x0004;
const SYNCHRONIZE = 0x0010_0000;
const FILE_SHARE_ALL = 0x7;
const OPEN_EXISTING = 3;
const WAIT_TIMEOUT = 0x102;
const INVALID_HANDLES: ReadonlySet<bigint> = new Set([0n, -1n, 0xffff_ffff_ffff_ffffn]);

export interface WindowsHiddenCommand {
  /** An absolute path: `CreateProcessW` would otherwise search this server's folders first. */
  readonly file: string;
  /** Everything after the program's name, already quoted. */
  readonly commandLine: string;
  readonly env: NodeJS.ProcessEnv;
  /** Existing files that take the output. */
  readonly stdout: string;
  readonly stderr: string;
}

export interface WindowsHiddenProcess {
  readonly pid: number;
  /** The exit code, or undefined while it runs. The first answer also lets the process go. */
  readonly poll: () => number | undefined;
}

const wide = (text: string) => Buffer.from(`${text}\0`, "utf16le");

/** Quotes one argument the way `CommandLineToArgvW` and the C runtime read it back. */
export const quoteWindowsArgument = (argument: string) =>
  argument !== "" && !/[\s"]/.test(argument)
    ? argument
    : `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;

/** Sorted and without case duplicates, as Windows requires; the first spelling wins, as in Node. */
export const windowsEnvironmentBlock = (env: NodeJS.ProcessEnv) => {
  const byName = new Map<string, string>();
  for (const name of Object.keys(env).toSorted()) {
    const key = name.toUpperCase();
    const value = env[name];
    if (value !== undefined && !byName.has(key)) byName.set(key, `${name}=${value}`);
  }
  const entries = [...byName].toSorted(([left], [right]) => (left < right ? -1 : 1));
  return wide(`${entries.map(([, entry]) => entry).join("\0")}\0`);
};

/**
 * Starts a program with a console of its own that has no window, which its children share, and
 * outside libuv's job, so it outlives this process. Node offers only one or the other: a `detached`
 * child has no console, so each console program it starts opens a visible one.
 */
export function startWindowsHiddenProcess(command: WindowsHiddenCommand): WindowsHiddenProcess {
  if (!NodePath.win32.isAbsolute(command.file)) throw new Error("Expected an absolute path.");
  const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
  open({ library: KERNEL32, path: "kernel32.dll" });
  const call = (
    funcName: string,
    params: ReadonlyArray<bigint | number | Buffer>,
    returnsHandle = false,
  ) =>
    load({
      library: KERNEL32,
      funcName,
      retType: returnsHandle ? DataType.BigInt : DataType.I32,
      paramsType: params.map((value) =>
        typeof value === "bigint"
          ? DataType.BigInt
          : typeof value === "number"
            ? DataType.U32
            : DataType.U8Array,
      ),
      paramsValue: [...params],
    }) as bigint | number;

  // SECURITY_ATTRIBUTES whose bInheritHandle is set.
  const inheritable = Buffer.alloc(24);
  inheritable.writeUInt32LE(24, 0);
  inheritable.writeUInt32LE(1, 16);
  const handles: bigint[] = [];
  const openInheritable = (path: string, access: number) => {
    const handle = call(
      "CreateFileW",
      [wide(path), access, FILE_SHARE_ALL, inheritable, OPEN_EXISTING, 0, 0n],
      true,
    ) as bigint;
    if (INVALID_HANDLES.has(handle)) throw new Error(`Could not open ${path}.`);
    handles.push(handle);
    return handle;
  };
  try {
    // STARTUPINFOW on 64-bit Windows: dwFlags at 60, the three standard handles from 80.
    const startup = Buffer.alloc(104);
    startup.writeUInt32LE(104, 0);
    startup.writeUInt32LE(STARTF_USESTDHANDLES, 60);
    startup.writeBigInt64LE(openInheritable("NUL", GENERIC_READ), 80);
    startup.writeBigInt64LE(
      openInheritable(command.stdout, (FILE_APPEND_DATA | SYNCHRONIZE) >>> 0),
      88,
    );
    startup.writeBigInt64LE(
      openInheritable(command.stderr, (FILE_APPEND_DATA | SYNCHRONIZE) >>> 0),
      96,
    );
    // PROCESS_INFORMATION: hProcess, hThread, dwProcessId, dwThreadId.
    const started = Buffer.alloc(24);
    const ok = call("CreateProcessW", [
      wide(command.file),
      wide(`"${command.file}" ${command.commandLine}`),
      0n,
      0n,
      1,
      CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT,
      windowsEnvironmentBlock(command.env),
      0n,
      startup,
      started,
    ]);
    if (ok === 0) throw new Error(`Could not start ${command.file}.`);
    const process = started.readBigInt64LE(0);
    call("CloseHandle", [started.readBigInt64LE(8)]);
    let exitCode: number | undefined;
    return {
      pid: started.readUInt32LE(16),
      poll: () => {
        if (exitCode !== undefined) return exitCode;
        if (call("WaitForSingleObject", [process, 0]) === WAIT_TIMEOUT) return undefined;
        const code = Buffer.alloc(4);
        call("GetExitCodeProcess", [process, code]);
        call("CloseHandle", [process]);
        return (exitCode = code.readUInt32LE(0));
      },
    };
  } finally {
    for (const handle of handles) call("CloseHandle", [handle]);
  }
}
