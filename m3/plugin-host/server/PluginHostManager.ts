// @effect-diagnostics nodeBuiltinImport:off globalTimers:off globalDate:off globalFetch:off -- standalone M3 plugin host manages ~/.m3/plugins, sidecar processes, and dynamic localhost ports outside Effect core.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { agentPathLeadsToForeignShareSync } from "../../../packages/shared/src/foreignShareLinks.ts";
import { windowsSystem32Path } from "../../../packages/shared/src/windowsSystem.ts";
import { createBridgeEvent, type M3BridgeEventMessage } from "../bridgeProtocol.ts";
import {
  sanitizePluginId,
  validatePluginManifest,
  type M3PluginManifest,
  type M3PluginRecord,
} from "../manifest.ts";

interface PersistedPluginStateEntry {
  readonly enabled?: boolean;
  readonly installedAt?: string;
  readonly sourceUrl?: string;
}

interface PersistedPluginsState {
  readonly plugins: Record<string, PersistedPluginStateEntry>;
}

interface RunningSidecar {
  readonly pluginId: string;
  readonly port: number;
  readonly child: NodeChildProcess.ChildProcess;
  readonly startedAt: number;
  /** Its output is closed too, so nothing it started with that output is left. */
  readonly closed: Promise<void>;
  lastError?: string;
}

export interface PluginHostOptions {
  /** Override base M3 home directory (defaults to M3CODE_HOME or ~/.m3). */
  readonly m3HomeDir?: string;
  readonly platform: NodeJS.Platform;
}

const SIDECAR_EXIT_GRACE_MS = 3_000;
const SIDECAR_CLOSE_TIMEOUT_MS = 5_000;

const isRunning = (child: NodeChildProcess.ChildProcess) =>
  child.exitCode === null && child.signalCode === null;

const waitFor = (
  child: NodeChildProcess.ChildProcess,
  event: "exit" | "close",
  timeoutMs: number,
): Promise<boolean> =>
  new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off(event, done);
      resolve(false);
    }, timeoutMs);
    child.once(event, done);
  });

const EMPTY_STATE: PersistedPluginsState = { plugins: {} };

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function resolveDefaultM3Home(): string {
  const envHome = process.env.M3CODE_HOME?.trim();
  if (envHome && envHome.length > 0) {
    return NodePath.resolve(envHome.replace(/^~(?=\/|$)/, NodeOS.homedir()));
  }
  return NodePath.join(NodeOS.homedir(), ".m3");
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() => reject(new Error("Could not allocate loopback port.")));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function isGitSource(source: string): boolean {
  return (
    source.startsWith("github:") ||
    source.startsWith("https://") ||
    source.startsWith("http://") ||
    source.startsWith("git@") ||
    source.startsWith("ssh://") ||
    source.endsWith(".git")
  );
}

/** Read as a path, an address of an unknown kind would be looked up on disk and named in the error. */
const isUnsupportedAddress = (source: string) =>
  !isGitSource(source) && /^[a-z][a-z0-9+.-]+:/i.test(source);

function normalizeGitUrl(source: string): string {
  if (source.startsWith("github:")) {
    return `https://github.com/${source.slice("github:".length).replace(/^\/+|\/+$/g, "")}.git`;
  }
  return source;
}

function inferIdFromSource(source: string): string {
  const cleaned = source.replace(/\/+$/, "").replace(/\.git$/i, "");
  const lastSegment =
    cleaned
      .split(/[/:\\]/)
      .filter(Boolean)
      .at(-1) ?? "plugin";
  return sanitizePluginId(lastSegment);
}

/** The URL without its secrets. An SSH user name is part of the address, so it stays. */
export function withoutUrlCredentials(source: string): string {
  return source.replace(
    /([a-z][a-z0-9+.-]+:[\\/]+)([^\\/\s]*)@/gi,
    (_match, scheme: string, userInfo: string) =>
      /^(git\+)?ssh:/i.test(scheme) ? `${scheme}${userInfo.split(":")[0]}@` : scheme,
  );
}

function runGitClone(url: string, targetDir: string): Promise<void> {
  const publicUrl = withoutUrlCredentials(url);
  const configCount = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn("git", ["clone", "--depth", "1", publicUrl, targetDir], {
      stdio: ["ignore", "pipe", "pipe"],
      // For this run only: git saves the URL it was given in the clone, and shows it in `ps`.
      env:
        publicUrl === url
          ? process.env
          : {
              ...process.env,
              GIT_CONFIG_COUNT: String(configCount + 1),
              [`GIT_CONFIG_KEY_${configCount}`]: `url.${url}.insteadOf`,
              [`GIT_CONFIG_VALUE_${configCount}`]: publicUrl,
            },
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `git clone exited with code ${code ?? -1}`));
    });
  });
}

/** `child.kill` on Windows ends only the process itself and leaves what it started. */
function endWindowsTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      windowsSystem32Path(process.env, "taskkill.exe"),
      ["/PID", String(pid), "/T", "/F"],
      { windowsHide: true },
      () => resolve(),
    );
  });
}

const hasHiddenSegment = (path: string) =>
  path.split(/[\\/]/).some((segment) => segment.startsWith("."));

/**
 * The file `relativePath` names inside `root` (a real path), or null when it must not be served.
 * The name is checked before anything is opened: on Windows, opening a path can contact a share.
 */
export async function locatePluginAsset(input: {
  readonly path: typeof NodePath.posix;
  readonly root: string;
  readonly relativePath: string;
  readonly leadsToForeignShare: (target: string) => boolean;
  readonly realpath: (target: string) => Promise<string>;
}): Promise<string | null> {
  const { path, root } = input;
  const isServable = (target: string) => {
    const relative = path.relative(root, target);
    return relative !== "" && !path.isAbsolute(relative) && !hasHiddenSegment(relative);
  };
  if (hasHiddenSegment(input.relativePath)) return null;
  const target = path.resolve(root, input.relativePath);
  if (!isServable(target) || input.leadsToForeignShare(target)) return null;
  const real = await input.realpath(target);
  return isServable(real) ? real : null;
}

interface StoredPlugin {
  readonly rootDir: string;
  readonly isSymlink: boolean;
  readonly manifest: M3PluginManifest;
  readonly enabled: boolean;
  /** Why the folder's manifest cannot be used. */
  readonly error?: string;
}

export class PluginHostManager {
  private readonly platform: NodeJS.Platform;
  readonly m3HomeDir: string;
  readonly pluginsDir: string;
  readonly statePath: string;

  private readonly sidecars = new Map<string, RunningSidecar>();
  private readonly startingSidecars = new Map<string, Promise<RunningSidecar | undefined>>();
  private readonly stoppingSidecars = new Map<string, Promise<void>>();
  /** Plugins being removed. A request meanwhile must not start their sidecar in the folder again. */
  private readonly removing = new Set<string>();
  private readonly sidecarErrors = new Map<string, string>();
  private readonly eventSubscribers = new Set<(event: M3BridgeEventMessage) => void>();

  constructor(options: PluginHostOptions) {
    this.platform = options.platform;
    this.m3HomeDir = options.m3HomeDir
      ? NodePath.resolve(options.m3HomeDir)
      : resolveDefaultM3Home();
    this.pluginsDir = NodePath.join(this.m3HomeDir, "plugins");
    this.statePath = NodePath.join(this.m3HomeDir, "userdata", "plugins-state.json");
  }

  private async readState(): Promise<PersistedPluginsState> {
    try {
      const raw = await NodeFSP.readFile(this.statePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedPluginsState>;
      return {
        plugins: parsed.plugins && typeof parsed.plugins === "object" ? parsed.plugins : {},
      };
    } catch {
      return EMPTY_STATE;
    }
  }

  private async writeState(state: PersistedPluginsState): Promise<void> {
    await NodeFSP.mkdir(NodePath.dirname(this.statePath), { recursive: true });
    await NodeFSP.writeFile(this.statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  }

  subscribeEvents(listener: (event: M3BridgeEventMessage) => void): () => void {
    this.eventSubscribers.add(listener);
    return () => {
      this.eventSubscribers.delete(listener);
    };
  }

  publishEvent(eventName: string, payload: Record<string, unknown>): M3BridgeEventMessage {
    const message = createBridgeEvent(eventName, payload);
    for (const listener of this.eventSubscribers) {
      try {
        listener(message);
      } catch {
        // Isolate subscriber errors.
      }
    }
    return message;
  }

  private ensureSidecarRunning(
    manifest: M3PluginManifest,
    rootDir: string,
  ): Promise<RunningSidecar | undefined> {
    const starting = this.startingSidecars.get(manifest.id);
    if (starting !== undefined) return starting;
    if (this.removing.has(manifest.id)) return Promise.resolve(undefined);
    const started = this.startSidecar(manifest, rootDir).finally(() =>
      this.startingSidecars.delete(manifest.id),
    );
    this.startingSidecars.set(manifest.id, started);
    return started;
  }

  private async startSidecar(
    manifest: M3PluginManifest,
    rootDir: string,
  ): Promise<RunningSidecar | undefined> {
    if (manifest.runtime.type !== "sidecar") return undefined;

    const existing = this.sidecars.get(manifest.id);
    if (existing && isRunning(existing.child)) {
      return existing;
    }

    const port = await allocateLoopbackPort();
    const child = NodeChildProcess.spawn(manifest.runtime.command, [...manifest.runtime.args], {
      cwd: rootDir,
      env: {
        ...process.env,
        ...manifest.runtime.env,
        PORT: String(port),
        M3_PLUGIN_PORT: String(port),
        M3_PLUGIN_ID: manifest.id,
        M3_PLUGIN_DIR: rootDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    // Nothing reads the output, and unread output would block the sidecar and never close.
    child.stdout?.resume();

    const running: RunningSidecar = {
      pluginId: manifest.id,
      port,
      child,
      startedAt: Date.now(),
      closed: new Promise((resolve) => child.once("close", () => resolve())),
    };
    this.sidecars.set(manifest.id, running);
    this.sidecarErrors.delete(manifest.id);

    let stderrTail = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrTail = `${stderrTail}${chunk.toString("utf8")}`.slice(-2000);
    });
    child.on("error", (err) => {
      this.sidecarErrors.set(manifest.id, err.message);
      this.sidecars.delete(manifest.id);
    });
    child.on("exit", (code) => {
      if (code !== null && code !== 0) {
        this.sidecarErrors.set(
          manifest.id,
          stderrTail.trim() || `Sidecar exited with code ${code}`,
        );
      }
      if (this.sidecars.get(manifest.id)?.child === child) {
        this.sidecars.delete(manifest.id);
      }
    });

    // Brief startup settle wait so fast sidecars are listening before first proxy call.
    const healthPath = manifest.runtime.healthPath ?? "/";
    const deadline = Date.now() + 2500;
    while (Date.now() < deadline && isRunning(child)) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}${healthPath}`, {
          signal: AbortSignal.timeout(300),
        });
        if (response.status < 500) break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 60));
      }
    }

    return this.sidecars.get(manifest.id);
  }

  /** Resolves once the sidecar has ended: Windows cannot remove a folder a process runs in. */
  async stopSidecar(pluginId: string): Promise<void> {
    // One that is only choosing its port has no process to stop yet.
    if (!this.sidecars.has(pluginId)) await this.startingSidecars.get(pluginId);
    const running = this.sidecars.get(pluginId);
    if (running) {
      this.sidecars.delete(pluginId);
      const stopping = Promise.all([
        this.stoppingSidecars.get(pluginId),
        this.endSidecar(running),
      ]).then(() => {
        if (this.stoppingSidecars.get(pluginId) === stopping)
          this.stoppingSidecars.delete(pluginId);
      });
      this.stoppingSidecars.set(pluginId, stopping);
    }
    await this.stoppingSidecars.get(pluginId);
  }

  private async endSidecar({ child, closed }: RunningSidecar): Promise<void> {
    if (isRunning(child) && child.pid !== undefined) {
      const exited = waitFor(child, "exit", SIDECAR_EXIT_GRACE_MS);
      if (this.platform === "win32") await endWindowsTree(child.pid);
      else child.kill("SIGTERM");
      if (!(await exited) && isRunning(child)) child.kill("SIGKILL");
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      closed,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SIDECAR_CLOSE_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  async shutdown(): Promise<void> {
    const ids = new Set([
      ...this.sidecars.keys(),
      ...this.startingSidecars.keys(),
      ...this.stoppingSidecars.keys(),
    ]);
    await Promise.all([...ids].map((id) => this.stopSidecar(id)));
  }

  /** Reads one plugin's folder. Starts nothing. */
  private async readPlugin(
    entry: string,
    state: PersistedPluginsState,
  ): Promise<StoredPlugin | undefined> {
    const rootDir = NodePath.join(this.pluginsDir, entry);
    let isSymlink = false;
    let parsedJson: unknown;
    try {
      const lstat = await NodeFSP.lstat(rootDir);
      isSymlink = lstat.isSymbolicLink();
      const stat = isSymlink ? await NodeFSP.stat(rootDir) : lstat;
      if (!stat.isDirectory()) return undefined;
      parsedJson = JSON.parse(
        await NodeFSP.readFile(NodePath.join(rootDir, "plugin.json"), "utf8"),
      );
    } catch {
      return undefined;
    }
    const validated = validatePluginManifest(parsedJson, entry);
    if (validated.ok) {
      const { manifest } = validated;
      const enabled = state.plugins[manifest.id]?.enabled ?? true;
      return { rootDir, isSymlink, manifest, enabled };
    }
    return {
      rootDir,
      isSymlink,
      manifest: {
        id: sanitizePluginId(entry),
        name: entry,
        version: "0.0.0",
        runtime: { type: "static", entry: "index.html" },
        slots: ["right-panel"],
        subscriptions: [],
      },
      enabled: false,
      error: validated.error,
    };
  }

  private async pluginEntries(): Promise<ReadonlyArray<string>> {
    try {
      return (await NodeFSP.readdir(this.pluginsDir)).filter((entry) => !entry.startsWith("."));
    } catch {
      return [];
    }
  }

  /** One plugin's folder, on or off. Unlike `list`, it starts no sidecar. */
  private async findStored(
    pluginId: string,
    accept: (plugin: StoredPlugin) => boolean = () => true,
  ): Promise<StoredPlugin | undefined> {
    const state = await this.readState();
    const entries = await this.pluginEntries();
    // An installed plugin's folder usually has its id, which spares reading the others.
    const ordered = [...entries].sort((a, b) => Number(b === pluginId) - Number(a === pluginId));
    for (const entry of ordered) {
      const plugin = await this.readPlugin(entry, state);
      if (plugin?.manifest.id === pluginId && accept(plugin)) return plugin;
    }
    return undefined;
  }

  findEnabled(pluginId: string): Promise<StoredPlugin | undefined> {
    return this.findStored(pluginId, (plugin) => plugin.enabled);
  }

  /** The port of this plugin's sidecar, started again if it stopped. */
  async sidecarPortOf(plugin: StoredPlugin): Promise<number | null> {
    return (await this.ensureSidecarRunning(plugin.manifest, plugin.rootDir))?.port ?? null;
  }

  async list(): Promise<{
    readonly pluginsDir: string;
    readonly plugins: ReadonlyArray<M3PluginRecord>;
  }> {
    const state = await this.readState();
    const records = await Promise.all(
      (await this.pluginEntries()).map(async (entry): Promise<M3PluginRecord | undefined> => {
        const stored = await this.readPlugin(entry, state);
        if (stored === undefined) return undefined;
        const { rootDir, isSymlink, manifest, enabled, error } = stored;
        if (error !== undefined) {
          return {
            manifest,
            rootDir,
            enabled: false,
            status: "error",
            isSymlink,
            entryPath: null,
            sidecarPort: null,
            errorMessage: error,
          };
        }

        const saved = state.plugins[manifest.id];

        if (!enabled) {
          await this.stopSidecar(manifest.id);
          return {
            manifest,
            rootDir,
            enabled: false,
            status: "disabled",
            isSymlink,
            entryPath: null,
            sidecarPort: null,
            ...(saved?.installedAt ? { installedAt: saved.installedAt } : {}),
            ...(saved?.sourceUrl ? { sourceUrl: saved.sourceUrl } : {}),
          };
        }

        if (manifest.runtime.type === "sidecar") {
          const running = await this.ensureSidecarRunning(manifest, rootDir);
          const errorMessage = this.sidecarErrors.get(manifest.id);
          return {
            manifest,
            rootDir,
            enabled: true,
            status: errorMessage ? "error" : running ? "active" : "starting",
            isSymlink,
            entryPath: running ? `?m3_plugin_id=${encodeURIComponent(manifest.id)}` : null,
            sidecarPort: running?.port ?? null,
            ...(errorMessage ? { errorMessage } : {}),
            ...(saved?.installedAt ? { installedAt: saved.installedAt } : {}),
            ...(saved?.sourceUrl ? { sourceUrl: saved.sourceUrl } : {}),
          };
        }

        const cleanEntry = manifest.runtime.entry.replace(/^\/+/, "");
        return {
          manifest,
          rootDir,
          enabled: true,
          status: "active",
          isSymlink,
          entryPath: `${cleanEntry.split("/").map(encodeURIComponent).join("/")}?m3_plugin_id=${encodeURIComponent(manifest.id)}`,
          sidecarPort: null,
          ...(saved?.installedAt ? { installedAt: saved.installedAt } : {}),
          ...(saved?.sourceUrl ? { sourceUrl: saved.sourceUrl } : {}),
        };
      }),
    );

    const plugins = records
      .filter((record): record is M3PluginRecord => record !== undefined)
      .sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));

    return { pluginsDir: this.pluginsDir, plugins };
  }

  async install(input: {
    readonly source: string;
    readonly id?: string;
    readonly link?: boolean;
  }): Promise<M3PluginRecord> {
    if (isUnsupportedAddress(input.source)) {
      throw new Error("Use a local path, an https or SSH git URL, or github:owner/repo.");
    }
    await NodeFSP.mkdir(this.pluginsDir, { recursive: true });
    const pluginId = input.id ? sanitizePluginId(input.id) : inferIdFromSource(input.source);
    const targetDir = NodePath.join(this.pluginsDir, pluginId);

    try {
      await NodeFSP.lstat(targetDir);
      throw new Error(`Plugin "${pluginId}" already exists at ${targetDir}.`);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw err;
      }
    }

    if (isGitSource(input.source)) {
      await runGitClone(normalizeGitUrl(input.source), targetDir);
    } else {
      const resolved = NodePath.resolve(input.source.replace(/^~(?=\/|$)/, NodeOS.homedir()));
      if (input.link) {
        await NodeFSP.symlink(resolved, targetDir, "dir");
      } else {
        await NodeFSP.cp(resolved, targetDir, { recursive: true });
      }
    }

    try {
      const raw = JSON.parse(
        await NodeFSP.readFile(NodePath.join(targetDir, "plugin.json"), "utf8"),
      );
      const validated = validatePluginManifest(raw, pluginId);
      if (!validated.ok) {
        throw new Error(validated.error);
      }
      const state = await this.readState();
      await this.writeState({
        plugins: {
          ...state.plugins,
          [validated.manifest.id]: {
            enabled: true,
            installedAt: new Date().toISOString(),
            sourceUrl: withoutUrlCredentials(input.source),
          },
        },
      });
      const listed = await this.list();
      const installed = listed.plugins.find((p) => p.manifest.id === validated.manifest.id);
      if (!installed) {
        throw new Error(`Installed plugin "${validated.manifest.id}" could not be loaded.`);
      }
      this.publishEvent("plugins:reloaded", { count: listed.plugins.length });
      return installed;
    } catch (err) {
      await NodeFSP.rm(targetDir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  }

  async uninstall(pluginId: string): Promise<boolean> {
    this.removing.add(pluginId);
    try {
      const target = await this.findStored(pluginId);
      if (!target) return false;
      await this.stopSidecar(pluginId);
      // Windows can refuse for a moment after the processes ended, such as during a virus scan.
      await NodeFSP.rm(target.rootDir, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
      const state = await this.readState();
      const { [pluginId]: _removed, ...rest } = state.plugins;
      await this.writeState({ plugins: rest });
    } finally {
      this.removing.delete(pluginId);
    }
    this.publishEvent("plugins:reloaded", { removed: pluginId });
    return true;
  }

  async setEnabled(pluginId: string, enabled: boolean): Promise<M3PluginRecord> {
    const state = await this.readState();
    await this.writeState({
      plugins: {
        ...state.plugins,
        [pluginId]: {
          ...state.plugins[pluginId],
          enabled,
        },
      },
    });
    if (!enabled) {
      await this.stopSidecar(pluginId);
    }
    const listed = await this.list();
    const updated = listed.plugins.find((p) => p.manifest.id === pluginId);
    if (!updated) {
      throw new Error(`Plugin "${pluginId}" not found.`);
    }
    this.publishEvent("plugins:reloaded", { pluginId, enabled });
    return updated;
  }

  async reload(): Promise<{
    readonly pluginsDir: string;
    readonly plugins: ReadonlyArray<M3PluginRecord>;
  }> {
    await this.shutdown();
    this.sidecarErrors.clear();
    const result = await this.list();
    this.publishEvent("plugins:reloaded", { count: result.plugins.length });
    return result;
  }

  async resolveStaticAsset(
    pluginId: string,
    relativeAssetPath: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly contentType: string } | null> {
    const plugin = await this.findEnabled(pluginId);
    if (!plugin) return null;

    try {
      const asset = await locatePluginAsset({
        path: NodePath,
        root: await NodeFSP.realpath(plugin.rootDir),
        relativePath: relativeAssetPath.replace(/^\/+/, "") || "index.html",
        leadsToForeignShare: (target) =>
          agentPathLeadsToForeignShareSync({
            path: NodePath,
            platform: this.platform,
            target,
            folders: [plugin.rootDir],
          }),
        realpath: (target) => NodeFSP.realpath(target),
      });
      if (asset === null) return null;
      return {
        bytes: await NodeFSP.readFile(asset),
        contentType:
          MIME_TYPES[NodePath.extname(asset).toLowerCase()] ?? "application/octet-stream",
      };
    } catch {
      return null;
    }
  }

  getSidecarPort(pluginId: string): number | null {
    return this.sidecars.get(pluginId)?.port ?? null;
  }
}
