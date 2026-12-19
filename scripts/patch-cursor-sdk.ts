#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalDate:off - Runs from package install hooks before workspace dependencies resolve.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

export const CURSOR_SDK_VERSION = "1.5.0";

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

const BG_SHELL_HOOK = (reqVar: string, shellVar: string): string =>
  `const __t3b=globalThis[Symbol.for("@cursor/sdk.backgroundShell")];if(typeof __t3b==="function")try{__t3b({conversationId:${reqVar}.conversationId,toolCallId:${reqVar}.toolCallId,command:${reqVar}.command,description:${reqVar}.description,shell:${shellVar}})===!0&&(${shellVar}.__t3kept=!0)}catch{}`;

const STARTUP_PHASE_HELPER =
  'const __t3phase=e=>{try{globalThis[Symbol.for("@cursor/sdk.startupPhase")]?.(e)}catch{}};';

const BUNDLED_RESUME_METHOD =
  'resume(__t3options={}){try{const __t3agent=await this.platform.store.getAgent(this.agentId);if(null===__t3agent)throw new IA(`Agent ${this.agentId} not found`,{isRetryable:!1});if(null===__t3agent.latestCheckpointRef)throw new U1(`Agent ${this.agentId} has no saved conversation to resume yet.`,{isRetryable:!1});return await this.sendImpl({text:"",resume:!0},__t3options,()=>{})}catch($){let Z=P6($,{operation:"agent.resume"});throw Tb0({apiKey:this.options.apiKey,operation:"agent.resume",runtime:"local",error:Z}),Z}}async ';

const WEBPACK_RESUME_METHOD = (ns: string, trackFn: string): string =>
  `resume(__t3options={}){try{const __t3agent=await this.platform.store.getAgent(this.agentId);if(null===__t3agent)throw new ${ns}.XB(\`Agent \${this.agentId} not found\`,{isRetryable:!1});if(null===__t3agent.latestCheckpointRef)throw new ${ns}.j1(\`Agent \${this.agentId} has no saved conversation to resume yet.\`,{isRetryable:!1});return await this.sendImpl({text:"",resume:!0},__t3options,()=>{})}catch(t){const r=(0,${ns}.Nt)(t,{operation:"agent.resume"});throw(0,${trackFn})({apiKey:this.options.apiKey,operation:"agent.resume",runtime:"local",error:r}),r}}async `;

const AGENT_DTS_ANCHOR = "    summarize(): Promise<Run>;";
const AGENT_DTS_REPLACEMENT = [
  "    summarize(): Promise<Run>;",
  "    /**",
  "     * Continue the saved conversation from its latest checkpoint without a new",
  "     * user message (the protocol's ResumeAction). Local agents only.",
  "     */",
  "    resume?(options?: SendOptions): Promise<Run>;",
].join("\n");

export const CURSOR_SDK_FILE_PATCHES: ReadonlyArray<CursorSdkFilePatchSpec> = [
  {
    relativePath: "dist/bundled/index.js",
    originalSha256: "364529f4b9ca43bc3bd18e403d7f988ace0d54e19972d1b07217fab1aba9564f",
    patchedSha256: "44f4e9e802b3082a8692cdb6ebcb4809277a096b01e35e910622f349990cbf5a",
    replacements: [
      {
        anchor: "this.factory.spawn($,Z),X=Date.now(),Y=performance.now();return",
        replacement: `this.factory.spawn($,Z),X=Date.now(),Y=performance.now();${BG_SHELL_HOOK("$", "J")}return`,
      },
      {
        anchor: "async adopt($){let Z=await this.factory.adopt($);return",
        replacement: `async adopt($){let Z=await this.factory.adopt($);${BG_SHELL_HOOK("$", "Z")}return`,
      },
      {
        anchor: "dispose(){for(let[$,Z]of this.runningShells)Z.dispose()",
        replacement: "dispose(){for(let[$,Z]of this.runningShells)Z.__t3kept||Z.dispose()",
      },
      {
        anchor: "async function xC1($,Z,J){",
        replacement: `${STARTUP_PHASE_HELPER}async function xC1($,Z,J){`,
      },
      {
        anchor: "hooksRuntime:void 0};try{X.config=$.config?",
        replacement:
          'hooksRuntime:void 0};try{($.plugins||$.pluginBootstrap)&&__t3phase("plugins");X.config=$.config?',
      },
      {
        anchor: "X.mcpLease=$.mcp?await $.mcp.createLease(",
        replacement: 'X.mcpLease=($.mcp&&__t3phase("mcp"),$.mcp)?await $.mcp.createLease(',
      },
      {
        anchor: "X.hooksRuntime=$.hooks?await $.hooks.createHooksRuntime(",
        replacement:
          'X.hooksRuntime=($.hooks&&__t3phase("hooks"),$.hooks)?await $.hooks.createHooksRuntime(',
      },
      {
        anchor: ",$.localExtensibility?.prepareLocalExtensibility)",
        replacement:
          ',($.localExtensibility&&__t3phase("skills"),$.localExtensibility?.prepareLocalExtensibility))',
      },
      {
        anchor: "if(K!==void 0)PK5(X,K)}return X}",
        replacement: 'if(K!==void 0)PK5(X,K)}__t3phase("connecting");return X}',
      },
      {
        anchor: "V1=LB5(J0.mode),j1=Q0.summarize===!0?",
        replacement:
          'V1=LB5(J0.mode),j1=Q0.resume===!0?new Y5({action:{case:"resumeAction",value:new sF}}):Q0.summarize===!0?',
      },
      {
        anchor: 'operation:"agent.send",runtime:"local",error:Y});throw Y}}async summarize(){',
        replacement: `operation:"agent.send",runtime:"local",error:Y});throw Y}}async ${BUNDLED_RESUME_METHOD}summarize(){`,
      },
      {
        anchor: "async resolveLocalModelSelection($,Z,J){let X=_K(Z)?.trim();",
        replacement:
          "async resolveLocalModelSelection($,Z,J){let X=_K(Z)?.trim(),__t3read={cached:false};",
      },
      {
        anchor: "this.listModelsForLocalValidation(X,J,Y)",
        replacement: "this.listModelsForLocalValidation(X,J,Y,__t3read)",
      },
      {
        anchor: "async listModelsForLocalValidation($,Z,J=!1){",
        replacement: "async listModelsForLocalValidation($,Z,J=!1,__t3read){",
      },
      {
        anchor: "H=W.models;if(H===void 0)return W.refresh??K();",
        replacement:
          "H=W.models;if(!J)__t3read.cached=H!==void 0;if(H===void 0)return W.refresh??K();",
      },
      {
        anchor: "if(W.refresh===void 0&&!(G<W.retryAtMs&&W.retryAtMs-G<=ns0))K();",
        replacement:
          "if(W.refresh===void 0&&(J&&__t3read.cached&&W.failures===0||!(G<W.retryAtMs&&W.retryAtMs-G<=ns0)))K();",
      },
    ],
  },
  {
    relativePath: "dist/cjs/242.js",
    originalSha256: "9d9ce8bbe2f9fd2629ff935221a752c6b0e72b4dba2ec2d48badae147eedc80a",
    patchedSha256: "ab81332f1b238e7a07787686d38ee0c3681a2d0c8fa87474ce890e45f032c6fb",
    replacements: [
      {
        anchor: "this.factory.spawn(e,t),n=Date.now(),o=performance.now();return",
        replacement: `this.factory.spawn(e,t),n=Date.now(),o=performance.now();${BG_SHELL_HOOK("e", "r")}return`,
      },
      {
        anchor: "async adopt(e){const t=await this.factory.adopt(e);return",
        replacement: `async adopt(e){const t=await this.factory.adopt(e);${BG_SHELL_HOOK("e", "t")}return`,
      },
      {
        anchor: "dispose(){for(const[e,t]of this.runningShells)t.dispose()",
        replacement: "dispose(){for(const[e,t]of this.runningShells)t.__t3kept||t.dispose()",
      },
      {
        anchor: "async function yq(e,t,r){",
        replacement: `${STARTUP_PHASE_HELPER}async function yq(e,t,r){`,
      },
      {
        anchor: "hooksRuntime:void 0};try{n.config=e.config?",
        replacement:
          'hooksRuntime:void 0};try{(e.plugins||e.pluginBootstrap)&&__t3phase("plugins");n.config=e.config?',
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
          ',(e.localExtensibility&&__t3phase("skills"),e.localExtensibility?.prepareLocalExtensibility)&&',
      },
      {
        anchor: "void 0!==e&&wq(n,e)}return n}",
        replacement: 'void 0!==e&&wq(n,e)}__t3phase("connecting");return n}',
      },
      {
        anchor: "default:return}}(t.mode),I=!0===e.summarize?",
        replacement:
          'default:return}}(t.mode),I=e.resume===!0?new l.QFf({action:{case:"resumeAction",value:new l.qKo}}):!0===e.summarize?',
      },
    ],
  },
  {
    relativePath: "dist/cjs/agent.d.ts",
    originalSha256: "857ac08ecc6d2fb4806cbdca71b42d20a7e339b77a427251d4f9b47a44f91eae",
    patchedSha256: "896604dbc1784301d74571a972437cc1515cec7ef93e15bc60cbb95529aac34d",
    replacements: [{ anchor: AGENT_DTS_ANCHOR, replacement: AGENT_DTS_REPLACEMENT }],
  },
  {
    relativePath: "dist/cjs/index.js",
    originalSha256: "6bd0ff241002526be22f9f552fa7850f4ac7636b61d289f43ba724218fbaa097",
    patchedSha256: "97c50eb9d2f5c3ca280bc68cda2210b7216c67aa0f2760063b948c9f3690717d",
    replacements: [
      {
        anchor: 'operation:"agent.send",runtime:"local",error:r}),r}}async summarize(){',
        replacement: `operation:"agent.send",runtime:"local",error:r}),r}}async ${WEBPACK_RESUME_METHOD("a", "et.CI")}summarize(){`,
      },
      {
        anchor: "async resolveLocalModelSelection(t,r,e){const n=(0,J.Lc)(r)?.trim();",
        replacement:
          "async resolveLocalModelSelection(t,r,e){const n=(0,J.Lc)(r)?.trim(),__t3read={cached:false};",
      },
      {
        anchor: "this.listModelsForLocalValidation(n,e,t)",
        replacement: "this.listModelsForLocalValidation(n,e,t,__t3read)",
      },
      {
        anchor: "async listModelsForLocalValidation(t,r,e=!1){",
        replacement: "async listModelsForLocalValidation(t,r,e=!1,__t3read){",
      },
      {
        anchor: "c=o.models;if(void 0===c)return o.refresh??u();",
        replacement:
          "c=o.models;if(!e)__t3read.cached=void 0!==c;if(void 0===c)return o.refresh??u();",
      },
      {
        anchor: "return void 0!==o.refresh||l<o.retryAtMs&&o.retryAtMs-l<=nr||u(),",
        replacement:
          "return void 0!==o.refresh||!(e&&__t3read.cached&&o.failures===0)&&l<o.retryAtMs&&o.retryAtMs-l<=nr||u(),",
      },
    ],
  },
  {
    relativePath: "dist/esm/242.js",
    originalSha256: "6f61d14e0ed233b8bb36be09f3e28b057b96548c6a3f89977cd805b14f486710",
    patchedSha256: "d20570cfe1972d6e3eacd2edef7c88c2772a17ea85fd59110d67158614af9a7d",
    replacements: [
      {
        anchor: "this.factory.spawn(e,t),n=Date.now(),o=performance.now();return",
        replacement: `this.factory.spawn(e,t),n=Date.now(),o=performance.now();${BG_SHELL_HOOK("e", "r")}return`,
      },
      {
        anchor: "async adopt(e){const t=await this.factory.adopt(e);return",
        replacement: `async adopt(e){const t=await this.factory.adopt(e);${BG_SHELL_HOOK("e", "t")}return`,
      },
      {
        anchor: "dispose(){for(const[e,t]of this.runningShells)t.dispose()",
        replacement: "dispose(){for(const[e,t]of this.runningShells)t.__t3kept||t.dispose()",
      },
      {
        anchor: "async function mq(e,t,r){",
        replacement: `${STARTUP_PHASE_HELPER}async function mq(e,t,r){`,
      },
      {
        anchor: "hooksRuntime:void 0};try{n.config=e.config?",
        replacement:
          'hooksRuntime:void 0};try{(e.plugins||e.pluginBootstrap)&&__t3phase("plugins");n.config=e.config?',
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
          ',(e.localExtensibility&&__t3phase("skills"),e.localExtensibility?.prepareLocalExtensibility)&&',
      },
      {
        anchor: "void 0!==e&&fq(n,e)}return n}",
        replacement: 'void 0!==e&&fq(n,e)}__t3phase("connecting");return n}',
      },
      {
        anchor: "default:return}}(t.mode),I=!0===e.summarize?",
        replacement:
          'default:return}}(t.mode),I=e.resume===!0?new a.QFf({action:{case:"resumeAction",value:new a.qKo}}):!0===e.summarize?',
      },
    ],
  },
  {
    relativePath: "dist/esm/agent.d.ts",
    originalSha256: "857ac08ecc6d2fb4806cbdca71b42d20a7e339b77a427251d4f9b47a44f91eae",
    patchedSha256: "896604dbc1784301d74571a972437cc1515cec7ef93e15bc60cbb95529aac34d",
    replacements: [{ anchor: AGENT_DTS_ANCHOR, replacement: AGENT_DTS_REPLACEMENT }],
  },
  {
    relativePath: "dist/esm/index.js",
    originalSha256: "9458e32dbb377437551599e62dd78d95f9993b8bdc0dd4499486f4d4c450a83a",
    patchedSha256: "ff93cbc394136dc4e7dc38e55836ab5ff1c25da3ccedff12e46864358d5ef147",
    replacements: [
      {
        anchor: 'operation:"agent.send",runtime:"local",error:r}),r}}async summarize(){',
        replacement: `operation:"agent.send",runtime:"local",error:r}),r}}async ${WEBPACK_RESUME_METHOD("tt", "Ht.CI")}summarize(){`,
      },
      {
        anchor: "async resolveLocalModelSelection(t,r,e){const n=(0,mt.Lc)(r)?.trim();",
        replacement:
          "async resolveLocalModelSelection(t,r,e){const n=(0,mt.Lc)(r)?.trim(),__t3read={cached:false};",
      },
      {
        anchor: "this.listModelsForLocalValidation(n,e,t)",
        replacement: "this.listModelsForLocalValidation(n,e,t,__t3read)",
      },
      {
        anchor: "async listModelsForLocalValidation(t,r,e=!1){",
        replacement: "async listModelsForLocalValidation(t,r,e=!1,__t3read){",
      },
      {
        anchor: "u=o.models;if(void 0===u)return o.refresh??a();",
        replacement:
          "u=o.models;if(!e)__t3read.cached=void 0!==u;if(void 0===u)return o.refresh??a();",
      },
      {
        anchor: "return void 0!==o.refresh||c<o.retryAtMs&&o.retryAtMs-c<=Hr||a(),",
        replacement:
          "return void 0!==o.refresh||!(e&&__t3read.cached&&o.failures===0)&&c<o.retryAtMs&&o.retryAtMs-c<=Hr||a(),",
      },
    ],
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

export function findCursorSdkDirectories(rootDir: string): ReadonlyArray<string> {
  const candidates = [
    NodePath.join(rootDir, "node_modules/@cursor/sdk"),
    NodePath.join(rootDir, "apps/server/node_modules/@cursor/sdk"),
    NodePath.join(rootDir, "apps/desktop/node_modules/@cursor/sdk"),
    NodePath.join(rootDir, "packages/provider-cursor/node_modules/@cursor/sdk"),
  ];
  const pnpmStoreDir = NodePath.join(rootDir, "node_modules/.pnpm");
  if (NodeFS.existsSync(pnpmStoreDir)) {
    // Leftover SDK versions are included on purpose: the version check then throws, even without --required, so a bump must update this script.
    for (const entry of NodeFS.readdirSync(pnpmStoreDir)) {
      if (entry.startsWith("@cursor+sdk@")) {
        candidates.push(NodePath.join(pnpmStoreDir, entry, "node_modules/@cursor/sdk"));
      }
    }
  }

  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const candidate of candidates) {
    if (!NodeFS.existsSync(candidate)) continue;
    const real = NodeFS.realpathSync(candidate);
    if (seen.has(real)) continue;
    seen.add(real);
    resolved.push(real);
  }
  return resolved;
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
