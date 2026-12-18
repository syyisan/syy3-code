// @effect-diagnostics nodeBuiltinImport:off - Signs test manifests with Node's Ed25519.
import * as NodeCrypto from "node:crypto";

import type { AppUpdater } from "electron-updater";
import { createClient } from "electron-updater/out/providerFactory.js";
import type { ProviderRuntimeOptions } from "electron-updater/out/providers/Provider.js";
import { findFile } from "electron-updater/out/providers/Provider.js";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { signedUpdateFeed, UpdateFeedNotPublishedError } from "./signedUpdateProvider.ts";

const FEED_URL = "https://updates.example.com/";
const MANIFEST = `version: 1.2.4
files:
  - url: syy3code-1.2.4-x64.exe
    sha512: c2hhNTEy
    size: 7
path: syy3code-1.2.4-x64.exe
sha512: c2hhNTEy
releaseDate: '2026-12-01T00:00:00.000Z'
`;

const keyPair = () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  return {
    publicKey: publicKey.export({ type: "spki", format: "pem" }).toString(),
    sign: (manifest: string) =>
      `${NodeCrypto.sign(null, Buffer.from(manifest), privateKey).toString("base64")}\n`,
  };
};
const trusted = keyPair();

/** The feed behind electron-updater's HTTP executor; an absent file answers `absentStatus`. */
function makeFeed(
  read: (name: string) => string | undefined,
  absentStatus = 404,
  updater: Pick<AppUpdater, "channel"> = { channel: null },
  feedUrl = FEED_URL,
  platform: NodeJS.Platform = "win32",
) {
  const requests: URL[] = [];
  const executor = {
    request: async (options: { readonly path?: string }) => {
      const url = new URL(options.path ?? "", feedUrl);
      requests.push(url);
      const body = read(url.pathname.slice(new URL(feedUrl).pathname.length));
      if (body === undefined) {
        throw Object.assign(new Error(`HTTP ${absentStatus}`), { statusCode: absentStatus });
      }
      return body;
    },
  };
  // Built by electron-updater itself, as `autoUpdater.setFeedURL` does.
  const provider = createClient(
    signedUpdateFeed(feedUrl, [trusted.publicKey]) as Parameters<typeof createClient>[0],
    updater as AppUpdater,
    {
      isUseMultipleRangeRequest: true,
      platform,
      executor,
    } as unknown as ProviderRuntimeOptions,
  );
  return { provider, requests };
}

const files = (entries: Record<string, string | undefined>) => (name: string) => entries[name];

describe("SignedUpdateProvider", () => {
  it("reads and verifies the currently selected track's manifest", async () => {
    const rc = MANIFEST.replaceAll("1.2.4", "1.2.4-rc.5");
    const updater = { channel: "latest" };
    const { provider, requests } = makeFeed(
      files({
        "latest.yml": MANIFEST,
        "latest.yml.sig": trusted.sign(MANIFEST),
        "nightly.yml": rc,
        "nightly.yml.sig": trusted.sign(rc),
      }),
      404,
      updater,
    );

    await expect(provider.getLatestVersion()).resolves.toMatchObject({ version: "1.2.4" });
    updater.channel = "nightly";
    await expect(provider.getLatestVersion()).resolves.toMatchObject({ version: "1.2.4-rc.5" });
    expect(requests.map((url) => url.pathname)).toEqual([
      "/latest.yml",
      "/latest.yml.sig",
      "/nightly.yml",
      "/nightly.yml.sig",
    ]);
  });

  it.each([
    { signature: undefined, code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" },
    { signature: trusted.sign(MANIFEST), code: "ERR_UPDATER_INVALID_SIGNATURE" },
  ])(
    "refuses Nightly with $code even when the Stable manifest verifies",
    async ({ signature, code }) => {
      const rc = MANIFEST.replaceAll("1.2.4", "1.2.4-rc.5");
      const { provider } = makeFeed(
        files({
          "latest.yml": MANIFEST,
          "latest.yml.sig": trusted.sign(MANIFEST),
          "nightly.yml": rc,
          "nightly.yml.sig": signature,
        }),
        404,
        { channel: "nightly" },
      );

      await expect(provider.getLatestVersion()).rejects.toMatchObject({ code });
    },
  );

  it("offers a manifest signed by an embedded key and downloads without query strings", async () => {
    const { provider, requests } = makeFeed(
      files({ "latest.yml": MANIFEST, "latest.yml.sig": trusted.sign(MANIFEST) }),
    );

    const info = await provider.getLatestVersion();

    expect(info.version).toBe("1.2.4");
    expect(requests.map((url) => url.pathname)).toEqual(["/latest.yml", "/latest.yml.sig"]);
    // The feed's firewall refuses query strings on installers and blockmaps.
    const [installer] = provider.resolveFiles(info);
    expect(installer?.url.href).toBe(`${FEED_URL}syy3code-1.2.4-x64.exe`);
    const blockmaps = await provider.getBlockMapFiles(installer!.url, "1.2.3", "1.2.4");
    expect(blockmaps.map((url) => url.href)).toEqual([
      `${FEED_URL}syy3code-1.2.3-x64.exe.blockmap`,
      `${FEED_URL}syy3code-1.2.4-x64.exe.blockmap`,
    ]);
    expect(provider.isUseMultipleRangeRequest).toBe(false);
  });

  it("reads the update-feed Release and downloads from the version's Release", async () => {
    const feedUrl = "https://github.com/owner/repo/releases/download/update-feed/";
    const release = "https://github.com/owner/repo/releases/download/v1.2.4/";
    const manifest = MANIFEST.replaceAll(
      /^( {2}- url| ?path): (syy3code-1\.2\.4-x64\.exe)$/gm,
      `$1: ${release}$2`,
    );
    const { provider, requests } = makeFeed(
      files({ "latest.yml": manifest, "latest.yml.sig": trusted.sign(manifest) }),
      404,
      { channel: null },
      feedUrl,
    );

    const [installer] = provider.resolveFiles(await provider.getLatestVersion());

    expect(requests.map((url) => `${url.origin}${url.pathname}`)).toEqual([
      `${feedUrl}latest.yml`,
      `${feedUrl}latest.yml.sig`,
    ]);

    expect(installer?.url.href).toBe(`${release}syy3code-1.2.4-x64.exe`);
    const blockmaps = await provider.getBlockMapFiles(installer!.url, "1.2.3", "1.2.4");
    expect(blockmaps.map((url) => url.href)).toEqual([
      "https://github.com/owner/repo/releases/download/v1.2.3/syy3code-1.2.3-x64.exe.blockmap",
      `${release}syy3code-1.2.4-x64.exe.blockmap`,
    ]);
  });

  it.each([
    {
      name: "a tampered manifest",
      entries: {
        "latest.yml": MANIFEST.replace("c2hhNTEy", "dGFtcGVyZWQ="),
        "latest.yml.sig": trusted.sign(MANIFEST),
      },
    },
    {
      name: "another key's signature",
      entries: { "latest.yml": MANIFEST, "latest.yml.sig": keyPair().sign(MANIFEST) },
    },
    {
      name: "a signature that is not base64 Ed25519",
      entries: { "latest.yml": MANIFEST, "latest.yml.sig": "<html>blocked</html>" },
    },
    {
      name: "an empty signature",
      entries: { "latest.yml": MANIFEST, "latest.yml.sig": "" },
    },
  ])("offers nothing for $name", async ({ entries }) => {
    const { provider } = makeFeed(files(entries));

    await expect(provider.getLatestVersion()).rejects.toMatchObject({
      code: "ERR_UPDATER_INVALID_SIGNATURE",
    });
  });

  it.each([
    { name: "has no release yet", entries: {} },
    { name: "lacks latest.yml", entries: { "latest.yml.sig": trusted.sign(MANIFEST) } },
    { name: "lacks latest.yml.sig", entries: { "latest.yml": MANIFEST } },
  ])("reports an unpublished feed when it $name", async ({ entries }) => {
    const { provider } = makeFeed(files(entries as Record<string, string>));

    const error = await provider.getLatestVersion().catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(UpdateFeedNotPublishedError);
    expect(error).toMatchObject({ code: "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND" });
  });

  it("keeps any other HTTP failure", async () => {
    const { provider } = makeFeed(files({}), 403);

    await expect(provider.getLatestVersion()).rejects.toThrow("HTTP 403");
  });

  it("reads both files again when a release replaced them in between", async () => {
    const previous = MANIFEST.replaceAll("1.2.4", "1.2.3");
    let signatureReads = 0;
    const { provider, requests } = makeFeed((name) => {
      if (name === "latest.yml") return MANIFEST;
      signatureReads += 1;
      return trusted.sign(signatureReads === 1 ? previous : MANIFEST);
    });

    await expect(provider.getLatestVersion()).resolves.toMatchObject({ version: "1.2.4" });
    expect(requests).toHaveLength(4);
  });
});

describe("SignedUpdateProvider on Linux", () => {
  const appImage = (version: string) =>
    MANIFEST.replaceAll("1.2.4", version).replaceAll(
      `syy3code-${version}-x64.exe`,
      "syy3code-x86_64.AppImage",
    );
  const windowsFeed = {
    "latest.yml": MANIFEST,
    "latest.yml.sig": trusted.sign(MANIFEST),
    "nightly.yml": MANIFEST,
    "nightly.yml.sig": trusted.sign(MANIFEST),
  };
  const linuxFeed = (entries: Record<string, string>, channel: string | null, arch = "x64") => {
    // electron-updater takes the arch suffix from the running process.
    vi.stubEnv("TEST_UPDATER_ARCH", arch);
    return makeFeed(files({ ...windowsFeed, ...entries }), 404, { channel }, FEED_URL, "linux");
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each([
    { channel: null, arch: "x64", file: "latest-linux.yml" },
    { channel: "latest", arch: "x64", file: "latest-linux.yml" },
    { channel: "nightly", arch: "x64", file: "nightly-linux.yml" },
    { channel: "latest", arch: "arm64", file: "latest-linux-arm64.yml" },
  ])("reads $file on $arch and offers its AppImage", async ({ channel, arch, file }) => {
    const manifest = appImage("1.2.3");
    const { provider, requests } = linuxFeed(
      { [file]: manifest, [`${file}.sig`]: trusted.sign(manifest) },
      channel,
      arch,
    );

    const info = await provider.getLatestVersion();

    expect(info.version).toBe("1.2.3");
    expect(requests.map((url) => url.pathname)).toEqual([`/${file}`, `/${file}.sig`]);
    // What AppImageUpdater downloads.
    expect(findFile(provider.resolveFiles(info), "AppImage", ["rpm", "deb"])?.url.href).toBe(
      `${FEED_URL}syy3code-x86_64.AppImage`,
    );
  });

  it.each(["latest", "nightly"])(
    "offers nothing on %s when the feed has only Windows manifests",
    async (channel) => {
      const { provider, requests } = linuxFeed({}, channel);

      await expect(provider.getLatestVersion()).rejects.toBeInstanceOf(UpdateFeedNotPublishedError);
      expect(requests.map((url) => url.pathname)).toEqual([`/${channel}-linux.yml`]);
    },
  );

  it("offers nothing when the Linux signature does not match", async () => {
    const { provider } = linuxFeed(
      { "latest-linux.yml": appImage("1.2.3"), "latest-linux.yml.sig": trusted.sign(MANIFEST) },
      "latest",
    );

    await expect(provider.getLatestVersion()).rejects.toMatchObject({
      code: "ERR_UPDATER_INVALID_SIGNATURE",
    });
  });
});
