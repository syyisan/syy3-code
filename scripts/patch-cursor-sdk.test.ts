// @effect-diagnostics nodeBuiltinImport:off - Tests the install-time filesystem patcher directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeVM from "node:vm";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  CURSOR_SDK_FILE_PATCHES,
  CURSOR_SDK_VERSION,
  applyCursorSdkReplacements,
  patchCursorSdkDirectory,
  patchCursorSdkInRoot,
  withSdkDirLock,
  type SdkDirLockEnv,
  type CursorSdkFilePatchSpec,
} from "./patch-cursor-sdk.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function sha256(value: string): string {
  return NodeCrypto.createHash("sha256").update(value, "utf8").digest("hex");
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("patch-cursor-sdk", () => {
  it("verifies version, hashes, anchors, idempotency, and does not mutate hardlinked store files", () => {
    const root = makeTempDir("cursor-sdk-patch-");
    const storeFile = NodePath.join(root, "store-index.js");
    const sdkDir = NodePath.join(root, "node_modules/@cursor/sdk");
    const targetRel = "dist/esm/index.js";
    const targetFile = NodePath.join(sdkDir, targetRel);
    NodeFS.mkdirSync(NodePath.dirname(targetFile), { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(sdkDir, "package.json"),
      JSON.stringify({ name: "@cursor/sdk", version: CURSOR_SDK_VERSION }),
    );
    const original = "function demo(){return 1;}";
    const patched = "function demo(){return 2;}";
    NodeFS.writeFileSync(storeFile, original, "utf8");
    NodeFS.linkSync(storeFile, targetFile);

    const specs: ReadonlyArray<CursorSdkFilePatchSpec> = [
      {
        relativePath: targetRel,
        originalSha256: sha256(original),
        patchedSha256: sha256(patched),
        replacements: [{ anchor: "return 1;", replacement: "return 2;" }],
      },
    ];

    const first = patchCursorSdkDirectory(sdkDir, specs);
    expect(first.patchedFiles).toEqual([targetRel]);
    expect(first.alreadyPatchedFiles).toEqual([]);
    expect(NodeFS.readFileSync(targetFile, "utf8")).toBe(patched);
    // Hardlinked pnpm store file must remain untouched.
    expect(NodeFS.readFileSync(storeFile, "utf8")).toBe(original);

    const second = patchCursorSdkDirectory(sdkDir, specs);
    expect(second.patchedFiles).toEqual([]);
    expect(second.alreadyPatchedFiles).toEqual([targetRel]);
    expect(NodeFS.readFileSync(targetFile, "utf8")).toBe(patched);
  });

  it("fails on version mismatch, unexpected hash, missing anchor, or duplicate anchor", () => {
    const root = makeTempDir("cursor-sdk-fail-");
    const sdkDir = NodePath.join(root, "sdk");
    const targetRel = "dist/esm/index.js";
    const targetFile = NodePath.join(sdkDir, targetRel);
    NodeFS.mkdirSync(NodePath.dirname(targetFile), { recursive: true });
    NodeFS.writeFileSync(targetFile, "alpha", "utf8");

    NodeFS.writeFileSync(
      NodePath.join(sdkDir, "package.json"),
      JSON.stringify({ name: "@cursor/sdk", version: "1.5.1" }),
    );
    expect(() =>
      patchCursorSdkDirectory(sdkDir, [
        {
          relativePath: targetRel,
          originalSha256: sha256("alpha"),
          patchedSha256: sha256("beta"),
          replacements: [{ anchor: "alpha", replacement: "beta" }],
        },
      ]),
    ).toThrow(/expected @cursor\/sdk@1\.5\.0/);

    NodeFS.writeFileSync(
      NodePath.join(sdkDir, "package.json"),
      JSON.stringify({ name: "@cursor/sdk", version: CURSOR_SDK_VERSION }),
    );
    expect(() =>
      patchCursorSdkDirectory(sdkDir, [
        {
          relativePath: targetRel,
          originalSha256: sha256("different"),
          patchedSha256: sha256("beta"),
          replacements: [{ anchor: "alpha", replacement: "beta" }],
        },
      ]),
    ).toThrow(/hash mismatch/);

    expect(() =>
      applyCursorSdkReplacements("alpha", [{ anchor: "missing", replacement: "beta" }], targetRel),
    ).toThrow(/expected anchor to match once, found 0/);

    expect(() =>
      applyCursorSdkReplacements(
        "alpha alpha",
        [{ anchor: "alpha", replacement: "beta" }],
        targetRel,
      ),
    ).toThrow(/expected anchor to match once, found 2/);

    expect(() =>
      patchCursorSdkInRoot(makeTempDir("cursor-sdk-empty-"), { required: true }),
    ).toThrow(/was not found/);
  });

  it("M1: adds agent.resume() and ResumeAction to a fake SDK where resume failed before patching", async () => {
    const esmIndexSpec = CURSOR_SDK_FILE_PATCHES.find(
      (s) => s.relativePath === "dist/esm/index.js",
    )!;
    const esm242Spec = CURSOR_SDK_FILE_PATCHES.find((s) => s.relativePath === "dist/esm/242.js")!;
    const resumeMethodPatch = esmIndexSpec.replacements[0]!;
    const resumeActionPatch = esm242Spec.replacements[9]!;

    const fakeAgentSource = `
      class FakeAgent {
        constructor() {
          this.agentId = "agent-1";
          this.options = { apiKey: "k" };
          this.sent = [];
          this.platform = { store: { getAgent: async () => ({ latestCheckpointRef: { blobId: "cp-1" } }) } };
        }
        async sendImpl(payload, opts) { this.sent.push({ payload, opts }); return { id: "run-1" }; }
        async send(t, r) { try { return await this.sendImpl({ text: t }, r); } catch (r) { throw (0, Ht.CI)({ apiKey: this.options.apiKey, operation:"agent.send",runtime:"local",error:r}),r}}async summarize(){ return this.sendImpl({ summarize: true }, {}); }
      }
      function buildAction(e, t) {
        const mode = (function(m){switch(m){default:return}}(t.mode),I=!0===e.summarize?new a.QFf({action:{case:"summarizeAction",value:new a.Sum}}):new a.QFf({action:{case:"userMessageAction",value:e.text}}));
        return I;
      }
      ({ FakeAgent, buildAction });
    `;

    const makeSandbox = () => ({
      tt: { XB: Error, j1: Error, Nt: (e: unknown) => e },
      Ht: { CI: () => {} },
      a: {
        QFf: class {
          action: unknown;
          constructor(init: { action: unknown }) {
            this.action = init.action;
          }
        },
        qKo: function ResumeAction() {},
        Sum: function SummarizeAction() {},
      },
    });

    // Before patching: agent.resume does not exist and resume:true does not produce resumeAction.
    const unpatched = NodeVM.runInNewContext(fakeAgentSource, makeSandbox()) as {
      FakeAgent: new () => { resume?: (opts?: object) => Promise<unknown> };
      buildAction: (e: object, t: object) => { action: { case: string } };
    };
    expect(new unpatched.FakeAgent().resume).toBeUndefined();
    expect(unpatched.buildAction({ resume: true, text: "" }, { mode: "agent" }).action.case).toBe(
      "userMessageAction",
    );

    // After applying the real script anchors: agent.resume() works and emits resumeAction.
    const patchedSource = applyCursorSdkReplacements(
      fakeAgentSource,
      [resumeMethodPatch, resumeActionPatch],
      "fake-agent.js",
    );
    const patched = NodeVM.runInNewContext(patchedSource, makeSandbox()) as {
      FakeAgent: new () => {
        sent: Array<{ payload: { text: string; resume?: boolean }; opts: object }>;
        resume?: (opts?: object) => Promise<{ id: string }>;
      };
      buildAction: (e: object, t: object) => { action: { case: string } };
    };
    const agent = new patched.FakeAgent();
    expect(typeof agent.resume).toBe("function");
    const run = await agent.resume!({ mode: "agent" });
    expect(run).toEqual({ id: "run-1" });
    expect(agent.sent).toEqual([{ payload: { text: "", resume: true }, opts: { mode: "agent" } }]);
    expect(patched.buildAction({ resume: true, text: "" }, { mode: "agent" }).action.case).toBe(
      "resumeAction",
    );
  });

  it("M2: keeps background shells alive across dispose() and emits startup phases after patching", async () => {
    const esm242Spec = CURSOR_SDK_FILE_PATCHES.find((s) => s.relativePath === "dist/esm/242.js")!;
    const bgAndPhasePatches = esm242Spec.replacements.slice(0, 9);

    const fakeRuntimeSource = `
      class FakeShellManager {
        constructor(factory) { this.factory = factory; this.runningShells = new Map(); }
        registerShellWork() {}
        clearShellWork() {}
        async spawn(e, t) { const r = await this.factory.spawn(e,t),n=Date.now(),o=performance.now();return this.runningShells.set(r.id, r), { shellId: r.id }; }
        async adopt(e){const t=await this.factory.adopt(e);return this.runningShells.set(t.id, t), { shellId: t.id }; }
        dispose(){for(const[e,t]of this.runningShells)t.dispose(),this.clearShellWork(e);this.runningShells.clear();}
      }
      async function mq(e,t,r){const n={config:void 0,plugins:[],mcpLease:void 0,hooksRuntime:void 0};try{n.config=e.config?await e.config.loadConfig(t):void 0,n.mcpLease=e.mcp?await e.mcp.createLease(o()):void 0,n.hooksRuntime=e.hooks?await e.hooks.createHooksRuntime(o()):void 0,e.localExtensibility?.prepareLocalExtensibility&&await e.localExtensibility.prepareLocalExtensibility(o());for(const _ of [1]){void 0!==e&&fq(n,e)}return n}catch(err){throw err}}
      function o(){return{};}
      function fq(){}
      ({ FakeShellManager, mq });
    `;

    const makeShell = (id: number) => ({
      id,
      disposed: false,
      dispose() {
        this.disposed = true;
      },
    });
    const bgSym = Symbol.for("@cursor/sdk.backgroundShell");
    const phaseSym = Symbol.for("@cursor/sdk.startupPhase");

    // Before patching: hook never fires and dispose() kills the background shell.
    const unpatchedShell = makeShell(1);
    const unpatchedPhases: string[] = [];
    const unpatchedHookCalls: unknown[] = [];
    const unpatchedCtx = {
      Date,
      performance,
      Symbol,
      globalThis: {
        [bgSym]: (info: unknown) => {
          unpatchedHookCalls.push(info);
          return true;
        },
        [phaseSym]: (phase: string) => unpatchedPhases.push(phase),
      },
    };
    const unpatched = NodeVM.runInNewContext(fakeRuntimeSource, unpatchedCtx) as {
      FakeShellManager: new (factory: unknown) => {
        spawn: (req: object, exec: object) => Promise<unknown>;
        dispose: () => void;
      };
      mq: (cfg: object, t: object, r: object) => Promise<unknown>;
    };
    const mgrBefore = new unpatched.FakeShellManager({
      spawn: async () => unpatchedShell,
      adopt: async () => unpatchedShell,
    });
    await mgrBefore.spawn({ conversationId: "c1", command: "sleep 60" }, {});
    mgrBefore.dispose();
    expect(unpatchedHookCalls).toHaveLength(0);
    expect(unpatchedShell.disposed).toBe(true);

    // After applying the real script anchors: kept shell survives dispose(), non-kept is disposed, startup phases fire.
    const patchedSource = applyCursorSdkReplacements(
      fakeRuntimeSource,
      bgAndPhasePatches,
      "fake-runtime.js",
    );
    const keptShell = makeShell(10);
    const droppedShell = makeShell(20);
    const patchedPhases: string[] = [];
    const patchedHookCalls: Array<{ conversationId: string; command: string }> = [];
    const patchedCtx = {
      Date,
      performance,
      Symbol,
      globalThis: {
        [bgSym]: (info: { conversationId: string; command: string }) => {
          patchedHookCalls.push(info);
          return info.conversationId === "keep-me";
        },
        [phaseSym]: (phase: string) => patchedPhases.push(phase),
      },
    };
    const patched = NodeVM.runInNewContext(patchedSource, patchedCtx) as {
      FakeShellManager: new (factory: unknown) => {
        spawn: (req: object, exec: object) => Promise<unknown>;
        adopt: (req: object) => Promise<unknown>;
        dispose: () => void;
      };
      mq: (cfg: object, t: object, r: object) => Promise<unknown>;
    };
    const mgrAfter = new patched.FakeShellManager({
      spawn: async () => keptShell,
      adopt: async () => droppedShell,
    });
    await mgrAfter.spawn({ conversationId: "keep-me", command: "npm run dev" }, {});
    await mgrAfter.adopt({ conversationId: "drop-me", command: "echo hi" });
    mgrAfter.dispose();
    expect(patchedHookCalls.map((c) => c.command)).toEqual(["npm run dev", "echo hi"]);
    expect(keptShell.disposed).toBe(false);
    expect(droppedShell.disposed).toBe(true);

    await patched.mq(
      {
        plugins: [{}],
        mcp: { createLease: async () => ({}) },
        hooks: { createHooksRuntime: async () => ({}) },
        localExtensibility: { prepareLocalExtensibility: async () => {} },
      },
      {},
      {},
    );
    expect(patchedPhases).toEqual(["plugins", "mcp", "hooks", "skills", "connecting"]);
  });

  it("forces a model-list cache refresh after a cached miss when patched", async () => {
    const esmIndexSpec = CURSOR_SDK_FILE_PATCHES.find(
      (s) => s.relativePath === "dist/esm/index.js",
    )!;
    const modelCachePatches = esmIndexSpec.replacements.slice(1, 6);

    const fakeModelCacheSource = `
      const mt = { Lc: (v) => v };
      const Hr = 60_000;
      class FakeModelClient {
        constructor() {
          this.refreshCalls = 0;
          this.entry = { models: ["old-model"], refresh: void 0, retryAtMs: 50_000, failures: 0 };
        }
        async resolveLocalModelSelection(t,r,e){const n=(0,mt.Lc)(r)?.trim();
          let models = [];
          for (const force of [false, true]) {
            models = await ((t) => this.listModelsForLocalValidation(n,e,t))(force);
            if (models.includes(n)) break;
          }
          return models;
        }
        async listModelsForLocalValidation(t,r,e=!1){
          const o = this.entry;
          const c = 10_000;
          const a = () => {
            this.refreshCalls += 1;
            o.models = ["old-model", "new-model"];
            return Promise.resolve(o.models);
          };
          const u=o.models;if(void 0===u)return o.refresh??a();
          if (e) {
            return void 0!==o.refresh||c<o.retryAtMs&&o.retryAtMs-c<=Hr||a(),o.refresh??Promise.resolve(o.models);
          }
          return Promise.resolve(u);
        }
      }
      ({ FakeModelClient });
    `;

    // Before patching: retryAtMs suppresses refresh even when the first read was cached.
    const unpatched = NodeVM.runInNewContext(fakeModelCacheSource, {}) as {
      FakeModelClient: new () => {
        refreshCalls: number;
        resolveLocalModelSelection: (t: boolean, r: string, e: object) => Promise<string[]>;
      };
    };
    const clientBefore = new unpatched.FakeModelClient();
    expect(await clientBefore.resolveLocalModelSelection(false, "new-model", {})).toEqual([
      "old-model",
    ]);
    expect(clientBefore.refreshCalls).toBe(0);

    // After patching: cached miss triggers an immediate refresh when failures === 0.
    const patchedSource = applyCursorSdkReplacements(
      fakeModelCacheSource,
      modelCachePatches,
      "fake-model-cache.js",
    );
    const patched = NodeVM.runInNewContext(patchedSource, {}) as {
      FakeModelClient: new () => {
        refreshCalls: number;
        resolveLocalModelSelection: (t: boolean, r: string, e: object) => Promise<string[]>;
      };
    };
    const clientAfter = new patched.FakeModelClient();
    expect(await clientAfter.resolveLocalModelSelection(false, "new-model", {})).toEqual([
      "old-model",
      "new-model",
    ]);
    expect(clientAfter.refreshCalls).toBe(1);
  });

  it("keeps the workspace's installed @cursor/sdk@1.5.0 patched and idempotent", () => {
    const repoRoot = NodePath.resolve(
      NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "..",
    );
    const results = patchCursorSdkInRoot(repoRoot, { required: true });
    expect(results.length).toBeGreaterThan(0);
    for (const result of results) {
      expect(result.patchedFiles).toEqual([]);
      expect(result.alreadyPatchedFiles).toHaveLength(CURSOR_SDK_FILE_PATCHES.length);
    }
  });
});

describe("withSdkDirLock Windows transient errors", () => {
  const errno = (code: string) => Object.assign(new Error(code), { code });

  function makeEnv(overrides: Partial<SdkDirLockEnv> & { platform: NodeJS.Platform }) {
    const calls: string[] = [];
    const env: SdkDirLockEnv = {
      fs: {
        openSync: () => {
          calls.push("open");
          return 3;
        },
        closeSync: () => {},
        statSync: () => {
          throw errno("ENOENT");
        },
        rmSync: () => {
          calls.push("rm");
        },
      } as unknown as SdkDirLockEnv["fs"],
      sleep: () => {
        calls.push("sleep");
      },
      now: () => 0,
      ...overrides,
    };
    return { env, calls };
  }

  it("retries a transient EPERM from openSync on win32 and then acquires the lock", () => {
    let opens = 0;
    const { env, calls } = makeEnv({
      platform: "win32",
      fs: {
        openSync: () => {
          opens += 1;
          if (opens <= 3) throw errno(opens === 1 ? "EPERM" : opens === 2 ? "EBUSY" : "EACCES");
          return 3;
        },
        closeSync: () => {},
        statSync: () => {
          throw errno("ENOENT");
        },
        rmSync: () => {},
      } as unknown as SdkDirLockEnv["fs"],
    });
    expect(withSdkDirLock("sdk", () => "ok", env)).toBe("ok");
    expect(opens).toBe(4);
    expect(calls.filter((c) => c === "sleep")).toHaveLength(3);
  });

  it("retries a transient EPERM while releasing the lock on win32", () => {
    let rms = 0;
    const { env } = makeEnv({
      platform: "win32",
      fs: {
        openSync: () => 3,
        closeSync: () => {},
        statSync: () => {
          throw errno("ENOENT");
        },
        rmSync: () => {
          rms += 1;
          if (rms <= 2) throw errno("EPERM");
        },
      } as unknown as SdkDirLockEnv["fs"],
    });
    expect(withSdkDirLock("sdk", () => "ok", env)).toBe("ok");
    expect(rms).toBe(3);
  });

  it("gives up after a bounded number of attempts and rethrows the original error", () => {
    let opens = 0;
    const failure = errno("EPERM");
    const { env, calls } = makeEnv({
      platform: "win32",
      fs: {
        openSync: () => {
          opens += 1;
          throw failure;
        },
        closeSync: () => {},
        statSync: () => {
          throw errno("ENOENT");
        },
        rmSync: () => {},
      } as unknown as SdkDirLockEnv["fs"],
    });
    expect(() => withSdkDirLock("sdk", () => "ok", env)).toThrow(failure);
    expect(opens).toBeLessThanOrEqual(25);
    expect(calls.filter((c) => c === "sleep").length).toBeLessThanOrEqual(25);
  });

  it("does not retry EPERM on other platforms", () => {
    let opens = 0;
    const failure = errno("EPERM");
    const { env, calls } = makeEnv({
      platform: "linux",
      fs: {
        openSync: () => {
          opens += 1;
          throw failure;
        },
        closeSync: () => {},
        statSync: () => {
          throw errno("ENOENT");
        },
        rmSync: () => {},
      } as unknown as SdkDirLockEnv["fs"],
    });
    expect(() => withSdkDirLock("sdk", () => "ok", env)).toThrow(failure);
    expect(opens).toBe(1);
    expect(calls).not.toContain("sleep");
  });

  it("does not retry unrelated errors on win32", () => {
    let opens = 0;
    const failure = errno("ENOSPC");
    const { env } = makeEnv({
      platform: "win32",
      fs: {
        openSync: () => {
          opens += 1;
          throw failure;
        },
        closeSync: () => {},
        statSync: () => {
          throw errno("ENOENT");
        },
        rmSync: () => {},
      } as unknown as SdkDirLockEnv["fs"],
    });
    expect(() => withSdkDirLock("sdk", () => "ok", env)).toThrow(failure);
    expect(opens).toBe(1);
  });

  it("still waits on EEXIST and reclaims a stale lock whose removal is transiently denied", () => {
    let opens = 0;
    let rms = 0;
    let clock = 100_000;
    const { env } = makeEnv({
      platform: "win32",
      now: () => clock,
      fs: {
        openSync: () => {
          opens += 1;
          if (opens === 1) throw errno("EEXIST");
          return 3;
        },
        closeSync: () => {},
        statSync: () => ({ mtimeMs: 0 }),
        rmSync: () => {
          rms += 1;
          if (rms === 1) throw errno("EPERM");
        },
      } as unknown as SdkDirLockEnv["fs"],
    });
    expect(withSdkDirLock("sdk", () => "ok", env)).toBe("ok");
    expect(opens).toBe(2);
    expect(rms).toBe(3);
  });
});
