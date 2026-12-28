// @effect-diagnostics nodeBuiltinImport:off - Tests the install-time filesystem patcher directly.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  CURSOR_SDK_FILE_PATCHES,
  CURSOR_SDK_VERSION,
  applyCursorSdkReplacements,
  findCursorSdkDirectories,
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
      JSON.stringify({ name: "@cursor/sdk", version: "0.0.0" }),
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
    ).toThrow(`expected @cursor/sdk@${CURSOR_SDK_VERSION}, found @cursor/sdk@0.0.0`);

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

  // Behaviour is covered against the real SDK in packages/provider-cursor (cursorSdkLive.test.ts),
  // which loads the CommonJS build. This keeps the ES and Bun builds from falling behind it.
  it.each([
    ["dist/cjs/858.js", "dist/cjs/index.js"],
    ["dist/esm/858.js", "dist/esm/index.js"],
    ["dist/bundled/index.js"],
  ])("changes the same behaviour in the build at %s", (...files) => {
    const added = CURSOR_SDK_FILE_PATCHES.filter((spec) => files.includes(spec.relativePath))
      .flatMap((spec) => spec.replacements.map(({ replacement }) => replacement))
      .join("\n");
    const count = (text: string) => added.split(text).length - 1;
    expect({
      backgroundShell: count('Symbol.for("@cursor/sdk.backgroundShell")'),
      startupPhase: count('Symbol.for("@cursor/sdk.startupPhase")'),
      phases: ["plugins", "mcp", "hooks", "skills", "connecting"].map((phase) =>
        count(`__t3phase("${phase}")`),
      ),
      promptReady: count('await globalThis[Symbol.for("@cursor/sdk.promptReady")]'),
      parentRules: count("function __t3ParentRules("),
      keepApproval: count('?"ask-every-time":'),
      legacyResume: count("return await this.sendImpl({resume:!0}"),
      modelRefreshAfterMiss: count("__t3read.cached&&"),
    }).toEqual({
      backgroundShell: 2,
      startupPhase: 1,
      phases: [1, 1, 1, 1, 1],
      promptReady: 1,
      parentRules: 1,
      keepApproval: 1,
      legacyResume: 1,
      modelRefreshAfterMiss: 1,
    });
  });

  describe("after a version bump", () => {
    const install = (root: string, version: string) => {
      const sdkDir = NodePath.join(
        root,
        `node_modules/.pnpm/@cursor+sdk@${version}/node_modules/@cursor/sdk`,
      );
      NodeFS.mkdirSync(sdkDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(sdkDir, "package.json"),
        JSON.stringify({ name: "@cursor/sdk", version }),
      );
      return NodeFS.realpathSync(sdkDir);
    };
    const link = (root: string, sdkDir: string) => {
      const scopeDir = NodePath.join(root, "packages/provider-cursor/node_modules/@cursor");
      NodeFS.mkdirSync(scopeDir, { recursive: true });
      NodeFS.symlinkSync(sdkDir, NodePath.join(scopeDir, "sdk"), "junction");
    };

    it("skips the previous version pnpm left behind", () => {
      const root = makeTempDir("cursor-sdk-leftover-");
      install(root, "0.0.0");
      const current = install(root, CURSOR_SDK_VERSION);
      link(root, current);
      expect(findCursorSdkDirectories(root)).toEqual([current]);
    });

    it("fails when the SDK in use is a version this script does not know", () => {
      const root = makeTempDir("cursor-sdk-forgotten-");
      install(root, CURSOR_SDK_VERSION);
      link(root, install(root, "99.0.0"));
      expect(() => patchCursorSdkInRoot(root)).toThrow("found @cursor/sdk@99.0.0");
    });

    it("fails when nothing links to the only, unknown version", () => {
      const root = makeTempDir("cursor-sdk-unlinked-");
      install(root, "99.0.0");
      expect(() => patchCursorSdkInRoot(root)).toThrow("found @cursor/sdk@99.0.0");
    });
  });

  it("keeps the workspace's installed @cursor/sdk patched and idempotent", () => {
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
