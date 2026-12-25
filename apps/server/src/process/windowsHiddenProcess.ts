// @effect-diagnostics nodeBuiltinImport:off -- Win32 process creation is reached through ffi-rs.
import * as NodeModule from "node:module";
import * as NodePath from "node:path";

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

const KERNEL32 = "t3-kernel32-process";
const CREATE_SUSPENDED = 0x0004;
const CREATE_NEW_PROCESS_GROUP = 0x0200;
const CREATE_UNICODE_ENVIRONMENT = 0x0400;
const EXTENDED_STARTUPINFO_PRESENT = 0x0008_0000;
const CREATE_NO_WINDOW = 0x0800_0000;
const PROC_THREAD_ATTRIBUTE_PARENT_PROCESS = 0x0002_0000;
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
 * Starts a program with a windowless console that its children share, outside libuv's job, so it
 * outlives this process; Node offers only one or the other. Its parent is a suspended copy that ends
 * without having run, because `taskkill /T`, which stops the app's server, follows parent PIDs.
 */
export function startWindowsHiddenProcess(
  command: WindowsHiddenCommand,
  /** @internal */
  ffi: () => Pick<typeof import("ffi-rs"), "DataType" | "load" | "open"> = () =>
    requireForFfi("ffi-rs") as typeof import("ffi-rs"),
): WindowsHiddenProcess {
  if (!NodePath.win32.isAbsolute(command.file)) throw new Error("Expected an absolute path.");
  const { DataType, load, open } = ffi();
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

  // Once the program runs, an error here would make the caller start it a second time.
  const release = (funcName: string, params: ReadonlyArray<bigint | number>) => {
    try {
      call(funcName, params);
    } catch {}
  };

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
  let attributes = 0n;
  /** A PROC_THREAD_ATTRIBUTE_LIST that names the new process's parent. */
  const parentAttribute = (parent: bigint) => {
    const size = Buffer.alloc(8);
    call("InitializeProcThreadAttributeList", [0n, 1, 0, size]);
    // The list keeps a pointer to the handle, so both live in memory with a known address.
    attributes = call("LocalAlloc", [0, 8n + size.readBigUInt64LE(0)], true) as bigint;
    if (attributes === 0n) throw new Error("Could not allocate process attributes.");
    const list = attributes + 8n;
    const handle = Buffer.alloc(8);
    handle.writeBigInt64LE(parent);
    call("RtlMoveMemory", [attributes, handle, 8n]);
    if (
      call("InitializeProcThreadAttributeList", [list, 1, 0, size]) === 0 ||
      call("UpdateProcThreadAttribute", [
        list,
        0,
        BigInt(PROC_THREAD_ATTRIBUTE_PARENT_PROCESS),
        attributes,
        8n,
        0n,
        0n,
      ]) === 0
    ) {
      throw new Error("Could not set process attributes.");
    }
    return list;
  };
  try {
    // STARTUPINFOEXW on 64-bit Windows: dwFlags at 60, the three standard handles from 80, and
    // lpAttributeList at 104, which only the extended size and flag make Windows read.
    const startup = Buffer.alloc(112);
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
    const create = (flags: number) => {
      // PROCESS_INFORMATION: hProcess, hThread, dwProcessId, dwThreadId.
      const started = Buffer.alloc(24);
      const ok = call("CreateProcessW", [
        wide(command.file),
        wide(`"${command.file}" ${command.commandLine}`),
        0n,
        0n,
        1,
        (flags | CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP | CREATE_UNICODE_ENVIRONMENT) >>> 0,
        windowsEnvironmentBlock(command.env),
        0n,
        startup,
        started,
      ]);
      if (ok === 0) throw new Error(`Could not start ${command.file}.`);
      release("CloseHandle", [started.readBigInt64LE(8)]);
      return { process: started.readBigInt64LE(0), pid: started.readUInt32LE(16) };
    };
    // It inherits the standard handles under the same values, and the program takes them from it.
    const parent = create(CREATE_SUSPENDED);
    handles.push(parent.process);
    let program: ReturnType<typeof create>;
    try {
      startup.writeUInt32LE(112, 0);
      startup.writeBigInt64LE(parentAttribute(parent.process), 104);
      program = create(EXTENDED_STARTUPINFO_PRESENT);
    } finally {
      release("TerminateProcess", [parent.process, 1]);
    }
    const { pid, process } = program;
    let exitCode: number | undefined;
    return {
      pid,
      poll: () => {
        if (exitCode !== undefined) return exitCode;
        if (call("WaitForSingleObject", [process, 0]) === WAIT_TIMEOUT) return undefined;
        const code = Buffer.alloc(4);
        call("GetExitCodeProcess", [process, code]);
        release("CloseHandle", [process]);
        return (exitCode = code.readUInt32LE(0));
      },
    };
  } finally {
    for (const handle of handles) release("CloseHandle", [handle]);
    if (attributes !== 0n) release("LocalFree", [attributes]);
  }
}
