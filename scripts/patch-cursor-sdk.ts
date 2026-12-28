#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Runs from package install hooks before workspace dependencies resolve.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const CURSOR_SDK_VERSION = "1.7.0";

export interface CursorSdkReplacement {
  readonly anchor: string;
  readonly replacement: string;
}

export interface CursorSdkFilePatchSpec {
  readonly relativePath: string;
  readonly originalSha256: string;
  readonly patchedSha256: string;
  readonly replacements: ReadonlyArray<CursorSdkReplacement>;
}

// The hooks below let the server follow a run the SDK otherwise keeps to itself. Each one is a
// no-op when the host sets no hook, so the SDK behaves as shipped outside syy3code.
const BACKGROUND_SHELL_HOOK = (request: string, shell: string): string =>
  `try{globalThis[Symbol.for("@cursor/sdk.backgroundShell")]?.({conversationId:${request}.conversationId,toolCallId:${request}.toolCallId,command:${request}.command,description:${request}.description,shell:${shell}})}catch{}`;

const STARTUP_PHASE_HELPER =
  'const __t3phase=e=>{try{globalThis[Symbol.for("@cursor/sdk.startupPhase")]?.(e)}catch{}};';

// Awaited, and not caught: a host that refuses the prompt must stop the run before it is sent.
const PROMPT_READY_HOOK = '__t3ready=await globalThis[Symbol.for("@cursor/sdk.promptReady")]?.(),';

/** The minified names each build gives the same functions. */
interface RuntimeNames {
  readonly resolvePath: string;
  readonly dirname: string;
  readonly normalize: string;
  readonly realpath: string;
}

// The SDK reads the rule files above a workspace, then drops them because they lie outside it.
// This lets through only the rule files at each ancestor's own declared places.
const PARENT_RULES_HELPER = (n: RuntimeNames): string =>
  `function __t3ParentRules(roots){const windows=process.platform==="win32",parents=new Map(),addParents=root=>{for(let dir=${n.dirname}(root);dir!==root;root=dir,dir=${n.dirname}(root))parents.set(${n.normalize}(dir,windows),dir)};for(const root of roots)addParents(${n.resolvePath}(root));const ready=Promise.all(roots.map(root=>${n.realpath}(root,windows))).then(resolved=>{for(const root of resolved)if(root)addParents(${n.resolvePath}(root))});return async file=>{await ready;const path=${n.normalize}(${n.resolvePath}(file),windows);for(const[parent,directory]of parents){const prefix=parent+"/";if(!path.startsWith(prefix))continue;const rule=path.slice(prefix.length);if(rule!=="AGENTS.md"&&rule!=="CLAUDE.md"&&rule!=="CLAUDE.local.md"&&!rule.startsWith(".cursor/rules/"))continue;const[actual,ancestor]=await Promise.all([${n.realpath}(file,windows),${n.realpath}(directory,windows)]);return ancestor!==undefined&&actual===ancestor+"/"+rule}return false}}`;

// Runs saved before SDK 1.5.4 carry no resume record. Their checkpoint alone can continue the
// turn, but only when the run saved one of its own.
const LEGACY_RESUME = (run: string, options: string): string =>
  `if(${run}&&${run}.resume==null&&${run}.latestCheckpointRef&&${run}.latestCheckpointRef.blobId!==${run}.startCheckpointRef?.blobId)return await this.sendImpl({resume:!0},{...${options},local:${options}.local&&{...${options}.local,force:void 0}},()=>{},${run}.turnNumber);`;

/** `./src/agent/local-executor.ts`, which the CommonJS and ES builds ship as the same chunk. */
const executorChunkReplacements = (
  names: RuntimeNames & {
    readonly rulesFilter: string;
    readonly resolveRoot: string;
    readonly isInside: string;
    readonly assignServices: string;
    readonly runContext: string;
  },
): ReadonlyArray<CursorSdkReplacement> => [
  {
    anchor:
      "async spawn(e,t){const r=await this.factory.spawn(e,t),n=Date.now(),o=performance.now();return",
    replacement: `async spawn(e,t){const r=await this.factory.spawn(e,t),n=Date.now(),o=performance.now();${BACKGROUND_SHELL_HOOK("e", "r")}return`,
  },
  {
    anchor: "async adopt(e){const t=await this.factory.adopt(e);return",
    replacement: `async adopt(e){const t=await this.factory.adopt(e);${BACKGROUND_SHELL_HOOK("e", "t")}return`,
  },
  {
    anchor: "hooksRuntime:void 0};try{n.config=e.config?",
    replacement: `hooksRuntime:void 0};${STARTUP_PHASE_HELPER}try{(e.plugins||e.pluginBootstrap)&&__t3phase("plugins");n.config=e.config?`,
  },
  {
    anchor: "n.mcpLease=e.mcp?await e.mcp.createLease(",
    replacement: 'n.mcpLease=(e.mcp&&__t3phase("mcp"),e.mcp)?await e.mcp.createLease(',
  },
  {
    anchor: "n.hooksRuntime=e.hooks?await e.hooks.createHooksRuntime(",
    replacement:
      'n.hooksRuntime=(e.hooks&&__t3phase("hooks"),e.hooks)?await e.hooks.createHooksRuntime(',
  },
  {
    anchor: ",e.localExtensibility?.prepareLocalExtensibility&&",
    replacement:
      ',e.localExtensibility&&__t3phase("skills"),e.localExtensibility?.prepareLocalExtensibility&&',
  },
  {
    anchor: `void 0!==e&&${names.assignServices}(n,e)}return n}`,
    replacement: `void 0!==e&&${names.assignServices}(n,e)}__t3phase("connecting");return n}`,
  },
  {
    anchor: `Z=new ${names.runContext}({workspacePath:p,conversationId:u,blobStore:i}),Y=function(e,t,r){`,
    replacement: `Z=new ${names.runContext}({workspacePath:p,conversationId:u,blobStore:i}),${PROMPT_READY_HOOK}Y=function(e,t,r){`,
  },
  {
    anchor: "allowedRoots:n?i:[],excludedRoots:[]}",
    replacement:
      "allowedRoots:n?i:[],excludedRoots:[],allowParentRules:e.includeParentRules!==false}",
  },
  {
    anchor: `function ${names.rulesFilter}(e){const t=Promise.all(e.allowedRoots.map(${names.resolveRoot})),`,
    replacement: `${PARENT_RULES_HELPER(names)}function ${names.rulesFilter}(e){const __t3parents=e.allowParentRules?__t3ParentRules(e.allowedRoots):null;const t=Promise.all(e.allowedRoots.map(${names.resolveRoot})),`,
  },
  {
    anchor: `return void 0!==n&&!s.some((e=>${names.isInside}(n,e)))&&o.some((e=>${names.isInside}(n,e)))}`,
    replacement: `return void 0!==n&&!s.some((e=>${names.isInside}(n,e)))&&(o.some((e=>${names.isInside}(n,e)))||!!(__t3parents&&await __t3parents(e.fullPath)))}`,
  },
  {
    anchor: 'return I&&"ask-every-time"!==e?void 0:e}:void 0',
    replacement: `return I&&"ask-every-time"!==e?void 0:${KEEP_APPROVAL("e")}}:void 0`,
  },
];

// A mode that promises approval keeps asking.
const KEEP_APPROVAL = (mode: string): string =>
  `"unrestricted"===(${mode}??"unrestricted")?"ask-every-time":${mode}`;

/** The agent platform, which the CommonJS and ES builds ship in their entry files. */
const platformReplacements = (names: {
  readonly missingLastRun: string;
  readonly readModelId: string;
  readonly refresh: string;
  readonly now: string;
  readonly retryWindow: string;
}): ReadonlyArray<CursorSdkReplacement> => [
  {
    anchor: `if(void 0===r||void 0===e)throw ${names.missingLastRun}(this.agentId,"its last run did not record`,
    replacement: `${LEGACY_RESUME("r", "t")}if(void 0===r||void 0===e)throw ${names.missingLastRun}(this.agentId,"its last run did not record`,
  },
  {
    anchor: `async resolveLocalModelSelection(t,r,e){const n=${names.readModelId}(r),`,
    replacement: `async resolveLocalModelSelection(t,r,e){const __t3read={cached:!1},n=${names.readModelId}(r),`,
  },
  {
    anchor: "t=>this.listModelsForLocalValidation(s,e,t):void 0",
    replacement: "t=>this.listModelsForLocalValidation(s,e,t,__t3read):void 0",
  },
  {
    anchor: "async listModelsForLocalValidation(t,r,e=!1){",
    replacement: "async listModelsForLocalValidation(t,r,e=!1,__t3read){",
  },
  {
    anchor: `if(void 0===a.models&&!0!==a.unavailable)return a.refresh??${names.refresh}();`,
    replacement: `if(!e)__t3read.cached=void 0!==a.models;if(void 0===a.models&&!0!==a.unavailable)return a.refresh??${names.refresh}();`,
  },
  {
    anchor: `return void 0!==a.refresh||${names.now}<a.retryAtMs&&a.retryAtMs-${names.now}<=${names.retryWindow}||${names.refresh}(),`,
    replacement: `return void 0!==a.refresh||!(e&&__t3read.cached&&0===a.failures)&&${names.now}<a.retryAtMs&&a.retryAtMs-${names.now}<=${names.retryWindow}||${names.refresh}(),`,
  },
];

// These follow upstream's `@cursor/sdk@1.7.0` patch file, without its sparse marketplace clones.
export const CURSOR_SDK_FILE_PATCHES: ReadonlyArray<CursorSdkFilePatchSpec> = [
  {
    relativePath: "dist/bundled/index.js",
    originalSha256: "2a559752d916760a968b7d24d486c24b7c84a6f4e1ea86baf6f367b23a022453",
    patchedSha256: "3ffb449f4c531cff4c1f13d55f3d6532cee28839c3033b5fceef32c5dcadab85",
    replacements: [
      {
        anchor:
          "async spawn(e,t){let r=await this.factory.spawn(e,t),n=Date.now(),s=performance.now();return",
        replacement: `async spawn(e,t){let r=await this.factory.spawn(e,t),n=Date.now(),s=performance.now();${BACKGROUND_SHELL_HOOK("e", "r")}return`,
      },
      {
        anchor: "async adopt(e){let t=await this.factory.adopt(e);return",
        replacement: `async adopt(e){let t=await this.factory.adopt(e);${BACKGROUND_SHELL_HOOK("e", "t")}return`,
      },
      {
        anchor: "hooksRuntime:void 0};try{n.config=e.config?",
        replacement: `hooksRuntime:void 0};${STARTUP_PHASE_HELPER}try{(e.plugins||e.pluginBootstrap)&&__t3phase("plugins");n.config=e.config?`,
      },
      {
        anchor: "n.mcpLease=e.mcp?await e.mcp.createLease(",
        replacement: 'n.mcpLease=(e.mcp&&__t3phase("mcp"),e.mcp)?await e.mcp.createLease(',
      },
      {
        anchor: "n.hooksRuntime=e.hooks?await e.hooks.createHooksRuntime(",
        replacement:
          'n.hooksRuntime=(e.hooks&&__t3phase("hooks"),e.hooks)?await e.hooks.createHooksRuntime(',
      },
      {
        anchor: ",e.localExtensibility?.prepareLocalExtensibility)await",
        replacement:
          ',e.localExtensibility&&__t3phase("skills"),e.localExtensibility?.prepareLocalExtensibility)await',
      },
      {
        anchor: "if(u!==void 0)JZs(n,u)}return n}",
        replacement: 'if(u!==void 0)JZs(n,u)}__t3phase("connecting");return n}',
      },
      {
        anchor: "Bo=new yAt({workspacePath:l,conversationId:X,blobStore:at}),Co=TDn(",
        replacement: `Bo=new yAt({workspacePath:l,conversationId:X,blobStore:at}),${PROMPT_READY_HOOK}Co=TDn(`,
      },
      {
        anchor: "allowedRoots:n?g:[],excludedRoots:[]}",
        replacement:
          "allowedRoots:n?g:[],excludedRoots:[],allowParentRules:e.includeParentRules!==false}",
      },
      {
        anchor: "function z6n(e){let t=Promise.all(e.allowedRoots.map(H6n)),",
        replacement: `${PARENT_RULES_HELPER({ resolvePath: "U6n", dirname: "m1r", normalize: "tR", realpath: "IUt" })}function z6n(e){let __t3parents=e.allowParentRules?__t3ParentRules(e.allowedRoots):null;let t=Promise.all(e.allowedRoots.map(H6n)),`,
      },
      {
        anchor: "return a.some((c)=>TUt(o,c))}",
        replacement:
          "return a.some((c)=>TUt(o,c))||!!(__t3parents&&await __t3parents(s.fullPath))}",
      },
      {
        anchor: 'return T&&W!=="ask-every-time"?void 0:W}:void 0',
        replacement: `return T&&W!=="ask-every-time"?void 0:${KEEP_APPROVAL("W")}}:void 0`,
      },
      {
        anchor:
          'if(t===void 0||r===void 0)throw LHt(this.agentId,"its last run did not record what it was doing");',
        replacement: `${LEGACY_RESUME("t", "e")}if(t===void 0||r===void 0)throw LHt(this.agentId,"its last run did not record what it was doing");`,
      },
      {
        anchor: "async resolveLocalModelSelection(e,t,r){let n=r_(t),",
        replacement: "async resolveLocalModelSelection(e,t,r){let __t3read={cached:!1},n=r_(t),",
      },
      {
        anchor: "(o)=>this.listModelsForLocalValidation(s,r,o):void 0",
        replacement: "(o)=>this.listModelsForLocalValidation(s,r,o,__t3read):void 0",
      },
      {
        anchor: "async listModelsForLocalValidation(e,t,r=!1){",
        replacement: "async listModelsForLocalValidation(e,t,r=!1,__t3read){",
      },
      {
        anchor: "if(a.models===void 0&&a.unavailable!==!0)return a.refresh??u();",
        replacement:
          "if(!r)__t3read.cached=a.models!==void 0;if(a.models===void 0&&a.unavailable!==!0)return a.refresh??u();",
      },
      {
        anchor: "if(a.refresh===void 0&&!(c<a.retryAtMs&&a.retryAtMs-c<=Iwt))u();",
        replacement:
          "if(a.refresh===void 0&&(r&&__t3read.cached&&a.failures===0||!(c<a.retryAtMs&&a.retryAtMs-c<=Iwt)))u();",
      },
    ],
  },
  {
    relativePath: "dist/cjs/858.js",
    originalSha256: "0724e46724e280134b935357963462dff2f71b2d414130ce94a3e9829b63409f",
    patchedSha256: "cf8ed100db095b7a86465c920237bf19dbd1a3a8e3f5eaa93f1a9b3540fa9da7",
    replacements: executorChunkReplacements({
      resolvePath: "i.resolve",
      dirname: "i.dirname",
      normalize: "ZW",
      realpath: "QW",
      rulesFilter: "KW",
      resolveRoot: "YW",
      isInside: "JW",
      assignServices: "YH",
      runContext: "Pq",
    }),
  },
  {
    relativePath: "dist/cjs/index.js",
    originalSha256: "0387b402aaf3a379afe2cb8896a03da066723b7fcd7b0f8ab237dc828088ba4f",
    patchedSha256: "9be0264f466c4df065193737310792f74cab1852c1a14f8fb2cc4dbaf1ab6d08",
    replacements: platformReplacements({
      missingLastRun: "He",
      readModelId: "(0,T.Lc)",
      refresh: "u",
      now: "c",
      retryWindow: "xe",
    }),
  },
  {
    relativePath: "dist/esm/858.js",
    originalSha256: "41e16581385d772da3b319824642c67715c6ea20781c26420bf20aeb31476d39",
    patchedSha256: "137084215c58dd4763c6aeea5626115f7340df8a3041dc95ab75f87febf5c9b3",
    replacements: executorChunkReplacements({
      resolvePath: "i.resolve",
      dirname: "i.dirname",
      normalize: "KW",
      realpath: "JW",
      rulesFilter: "GW",
      resolveRoot: "XW",
      isInside: "VW",
      assignServices: "XH",
      runContext: "Eq",
    }),
  },
  {
    relativePath: "dist/esm/index.js",
    originalSha256: "f94261592a8aae5531d0d1cc2ef01b8f33c0bd93b93b6782afd0bf8acbb3a43a",
    patchedSha256: "896024195cbf59b1a2758ae5618d784b632e1fccb12fe87abbf470c2223d9d34",
    replacements: platformReplacements({
      missingLastRun: "Ln",
      readModelId: "(0,kt.Lc)",
      refresh: "o",
      now: "u",
      retryWindow: "In",
    }),
  },
];

function sha256Hex(content: string | Uint8Array): string {
  return NodeCrypto.createHash("sha256").update(content).digest("hex");
}

export function applyCursorSdkReplacements(
  content: string,
  replacements: ReadonlyArray<CursorSdkReplacement>,
  fileLabel: string,
): string {
  let next = content;
  for (const { anchor, replacement } of replacements) {
    const parts = next.split(anchor);
    if (parts.length !== 2) {
      throw new Error(
        `@cursor/sdk patch failed for ${fileLabel}: expected anchor to match once, found ${String(parts.length - 1)} (${anchor})`,
      );
    }
    next = `${parts[0]}${replacement}${parts[1]}`;
  }
  return next;
}

/** Write via temp file + rename so pnpm store hardlinks are broken instead of mutated in place. */
function writeBreakingHardlink(filePath: string, content: string): void {
  const tempPath = `${filePath}.patch-${String(process.pid)}-${NodeCrypto.randomUUID()}.tmp`;
  NodeFS.writeFileSync(tempPath, content, "utf8");
  try {
    try {
      NodeFS.renameSync(tempPath, filePath);
    } catch {
      NodeFS.unlinkSync(filePath);
      NodeFS.renameSync(tempPath, filePath);
    }
  } catch (error) {
    NodeFS.rmSync(tempPath, { force: true });
    throw error;
  }
}

export interface PatchCursorSdkResult {
  readonly sdkDir: string;
  readonly patchedFiles: ReadonlyArray<string>;
  readonly alreadyPatchedFiles: ReadonlyArray<string>;
}

const LOCK_STALE_MS = 60_000;
// Longer than LOCK_STALE_MS so a waiter can outlast and reclaim an abandoned lock.
const LOCK_WAIT_MS = LOCK_STALE_MS + 30_000;

// Windows reports a lock file that another process is deleting or still holding open as EPERM
// (sometimes EBUSY or EACCES) instead of EEXIST. Retry briefly; a real permission error keeps failing and surfaces.
const TRANSIENT_WINDOWS_LOCK_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const TRANSIENT_RETRY_LIMIT = 20;
const LOCK_POLL_MS = 25;

export interface SdkDirLockEnv {
  readonly fs: Pick<typeof NodeFS, "openSync" | "closeSync" | "statSync" | "rmSync">;
  readonly platform: NodeJS.Platform;
  readonly sleep: (ms: number) => void;
  readonly now: () => number;
}

const defaultLockEnv: SdkDirLockEnv = {
  fs: NodeFS,
  // oxlint-disable-next-line t3code/no-global-process-runtime -- Install hook runs before the Effect runtime exists; tests pass the platform explicitly.
  platform: process.platform,
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
  now: () => Date.now(),
};

function isTransientLockError(error: unknown, env: SdkDirLockEnv): boolean {
  return (
    env.platform === "win32" &&
    TRANSIENT_WINDOWS_LOCK_CODES.has(String((error as NodeJS.ErrnoException).code))
  );
}

function rmLockFile(lockPath: string, env: SdkDirLockEnv): void {
  for (let attempt = 0; ; attempt += 1) {
    try {
      env.fs.rmSync(lockPath, { force: true });
      return;
    } catch (error) {
      if (!isTransientLockError(error, env) || attempt >= TRANSIENT_RETRY_LIMIT) {
        throw error;
      }
      env.sleep(LOCK_POLL_MS);
    }
  }
}

/** Serialize concurrent postinstall hooks targeting the same pnpm store directory. */
export function withSdkDirLock<T>(
  sdkDir: string,
  fn: () => T,
  env: SdkDirLockEnv = defaultLockEnv,
): T {
  const lockPath = NodePath.join(sdkDir, ".t3-patch.lock");
  const deadline = env.now() + LOCK_WAIT_MS;
  let transientAttempts = 0;
  for (;;) {
    try {
      const fd = env.fs.openSync(lockPath, "wx");
      env.fs.closeSync(fd);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        if (isTransientLockError(error, env) && transientAttempts < TRANSIENT_RETRY_LIMIT) {
          transientAttempts += 1;
          env.sleep(LOCK_POLL_MS);
          continue;
        }
        throw error;
      }
      let stale = false;
      try {
        stale = env.now() - env.fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
      } catch {
        continue;
      }
      if (stale) {
        rmLockFile(lockPath, env);
        continue;
      }
      if (env.now() >= deadline) {
        throw new Error(`Timed out waiting for @cursor/sdk patch lock at ${lockPath}`, {
          cause: error,
        });
      }
      env.sleep(LOCK_POLL_MS);
    }
  }
  try {
    return fn();
  } finally {
    rmLockFile(lockPath, env);
  }
}

export function patchCursorSdkDirectory(
  sdkDir: string,
  specs: ReadonlyArray<CursorSdkFilePatchSpec> = CURSOR_SDK_FILE_PATCHES,
  expectedVersion: string = CURSOR_SDK_VERSION,
): PatchCursorSdkResult {
  return withSdkDirLock(sdkDir, () => {
    const manifestPath = NodePath.join(sdkDir, "package.json");
    if (!NodeFS.existsSync(manifestPath)) {
      throw new Error(`@cursor/sdk package.json not found at ${manifestPath}`);
    }
    const manifest = JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as {
      readonly name?: unknown;
      readonly version?: unknown;
    };
    if (manifest.name !== "@cursor/sdk" || manifest.version !== expectedVersion) {
      throw new Error(
        `Unsupported @cursor/sdk at ${sdkDir}: expected @cursor/sdk@${expectedVersion}, found ${String(manifest.name)}@${String(manifest.version)}`,
      );
    }

    const patchedFiles: string[] = [];
    const alreadyPatchedFiles: string[] = [];

    for (const spec of specs) {
      const filePath = NodePath.join(sdkDir, spec.relativePath);
      if (!NodeFS.existsSync(filePath)) {
        throw new Error(`@cursor/sdk expected file is missing: ${filePath}`);
      }
      const current = NodeFS.readFileSync(filePath, "utf8");
      const currentHash = sha256Hex(current);
      if (currentHash === spec.patchedSha256) {
        alreadyPatchedFiles.push(spec.relativePath);
        continue;
      }
      if (currentHash !== spec.originalSha256) {
        throw new Error(
          `@cursor/sdk hash mismatch for ${spec.relativePath}: expected ${spec.originalSha256} (unpatched) or ${spec.patchedSha256} (patched), got ${currentHash}`,
        );
      }
      const updated = applyCursorSdkReplacements(current, spec.replacements, spec.relativePath);
      const updatedHash = sha256Hex(updated);
      if (updatedHash !== spec.patchedSha256) {
        throw new Error(
          `@cursor/sdk post-patch hash mismatch for ${spec.relativePath}: expected ${spec.patchedSha256}, got ${updatedHash}`,
        );
      }
      writeBreakingHardlink(filePath, updated);
      patchedFiles.push(spec.relativePath);
    }

    return { sdkDir, patchedFiles, alreadyPatchedFiles };
  });
}

function installedVersion(sdkDir: string): unknown {
  const manifestPath = NodePath.join(sdkDir, "package.json");
  if (!NodeFS.existsSync(manifestPath)) return undefined;
  return (JSON.parse(NodeFS.readFileSync(manifestPath, "utf8")) as { readonly version?: unknown })
    .version;
}

export function findCursorSdkDirectories(rootDir: string): ReadonlyArray<string> {
  const resolveExisting = (candidates: ReadonlyArray<string>): ReadonlyArray<string> => [
    ...new Set(
      candidates
        .filter((candidate) => NodeFS.existsSync(candidate))
        .map((candidate) => NodeFS.realpathSync(candidate)),
    ),
  ];
  const linked = resolveExisting([
    NodePath.join(rootDir, "node_modules/@cursor/sdk"),
    NodePath.join(rootDir, "apps/server/node_modules/@cursor/sdk"),
    NodePath.join(rootDir, "apps/desktop/node_modules/@cursor/sdk"),
    NodePath.join(rootDir, "packages/provider-cursor/node_modules/@cursor/sdk"),
  ]);
  const pnpmStoreDir = NodePath.join(rootDir, "node_modules/.pnpm");
  const stored = NodeFS.existsSync(pnpmStoreDir)
    ? resolveExisting(
        NodeFS.readdirSync(pnpmStoreDir)
          .filter((entry) => entry.startsWith("@cursor+sdk@"))
          .map((entry) => NodePath.join(pnpmStoreDir, entry, "node_modules/@cursor/sdk")),
      )
    : [];
  // pnpm keeps the previous version for days after a bump, so another version that nothing links
  // to is skipped. A bump that forgot this script still throws, because the linked SDK is checked.
  const inUse = stored.filter(
    (sdkDir) => linked.length === 0 || installedVersion(sdkDir) === CURSOR_SDK_VERSION,
  );
  return [...new Set([...linked, ...inUse])];
}

export function patchCursorSdkInRoot(
  rootDir: string,
  options?: { readonly required?: boolean },
): ReadonlyArray<PatchCursorSdkResult> {
  const sdkDirs = findCursorSdkDirectories(rootDir);
  if (sdkDirs.length === 0) {
    if (options?.required === true) {
      throw new Error(`@cursor/sdk@${CURSOR_SDK_VERSION} was not found under ${rootDir}`);
    }
    return [];
  }
  return sdkDirs.map((sdkDir) => patchCursorSdkDirectory(sdkDir));
}

function parseCliArgs(argv: ReadonlyArray<string>): {
  readonly rootDir: string;
  readonly required: boolean;
} {
  let rootDir = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
  let required = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--required") {
      required = true;
    } else if (arg === "--root") {
      const next = argv[index + 1];
      if (!next) throw new Error("--root requires a directory path");
      rootDir = NodePath.resolve(next);
      index += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { rootDir, required };
}

if (import.meta.main) {
  const { rootDir, required } = parseCliArgs(process.argv.slice(2));
  patchCursorSdkInRoot(rootDir, { required });
}
