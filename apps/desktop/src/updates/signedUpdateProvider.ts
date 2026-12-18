import type { AppUpdater, UpdateInfo } from "electron-updater";
import { GenericProvider } from "electron-updater/out/providers/GenericProvider.js";
import {
  parseUpdateInfo,
  type ProviderRuntimeOptions,
} from "electron-updater/out/providers/Provider.js";
import { getChannelFilename, newUrlFromBase } from "electron-updater/out/util.js";
import { isSignedUpdateManifest } from "@t3tools/shared/updateSignature";
import * as Schema from "effect/Schema";

import type * as ElectronUpdater from "../electron/ElectronUpdater.ts";

type CustomFeedOptions = Extract<
  ElectronUpdater.ElectronUpdaterFeedUrl,
  { readonly provider: "custom" }
>;

/**
 * The feed answered 404, as it does before the track's first release. The code is the one the generic
 * provider reports.
 */
export class UpdateFeedNotPublishedError extends Schema.TaggedError<UpdateFeedNotPublishedError>()(
  "UpdateFeedNotPublishedError",
  {
    file: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get code() {
    return "ERR_UPDATER_CHANNEL_FILE_NOT_FOUND";
  }

  override get message(): string {
    return `The update feed has no ${this.file}.`;
  }
}

export const isUpdateFeedNotPublishedError = Schema.is(UpdateFeedNotPublishedError);

/**
 * The generic provider, except that a manifest counts only with a valid Ed25519 signature. The
 * installer is unsigned, so the sha512 in this manifest is all that protects the download: a
 * manifest that cannot be verified offers nothing.
 */
class SignedUpdateProvider extends GenericProvider {
  private readonly feedUrl: URL;
  private readonly publicKeys: ReadonlyArray<string>;
  private readonly appUpdater: AppUpdater;

  constructor(
    options: CustomFeedOptions,
    updater: AppUpdater,
    runtimeOptions: ProviderRuntimeOptions,
  ) {
    // What `signedUpdateFeed` passes; electron-updater types custom options openly.
    const { url, publicKeys } = options as CustomFeedOptions & {
      readonly url: string;
      readonly publicKeys: ReadonlyArray<string>;
    };
    super({ provider: "generic", url }, updater, {
      ...runtimeOptions,
      // Single ranges, as every installed build requests; electron-builder's publish option
      // does not reach a custom provider.
      isUseMultipleRangeRequest: false,
    });
    this.feedUrl = new URL(url);
    this.publicKeys = publicKeys;
    this.appUpdater = updater;
  }

  private async readFeedFile(file: string, url: URL) {
    try {
      return await this.httpRequest(url);
    } catch (error) {
      if ((error as { readonly statusCode?: unknown }).statusCode !== 404) throw error;
      throw new UpdateFeedNotPublishedError({ file, cause: error });
    }
  }

  override async getLatestVersion(): Promise<UpdateInfo> {
    // Adds the platform suffix the generic provider would (latest-linux.yml): without it a Linux
    // app accepts the Windows manifest, whose installer replaces the AppImage.
    const manifestFile = getChannelFilename(
      this.getCustomChannelName(this.appUpdater.channel ?? "latest"),
    );
    const signatureFile = `${manifestFile}.sig`;
    const manifestUrl = newUrlFromBase(manifestFile, this.feedUrl, true);
    const signatureUrl = newUrlFromBase(signatureFile, this.feedUrl, true);
    // A release replaces the two files one after the other, so a mismatch is read once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      const manifest = await this.readFeedFile(manifestFile, manifestUrl);
      const signature = await this.readFeedFile(signatureFile, signatureUrl);
      if (
        manifest !== null &&
        signature !== null &&
        isSignedUpdateManifest(manifest, signature, this.publicKeys)
      ) {
        return parseUpdateInfo(manifest, manifestFile, manifestUrl);
      }
    }
    throw Object.assign(
      new Error(`${signatureFile} does not sign ${manifestFile}; no update is offered.`),
      { code: "ERR_UPDATER_INVALID_SIGNATURE" },
    );
  }
}

/** The `setFeedURL` options that read a signed feed. */
export const signedUpdateFeed = (
  url: string,
  publicKeys: ReadonlyArray<string>,
): ElectronUpdater.ElectronUpdaterFeedUrl => ({
  provider: "custom",
  updateProvider: SignedUpdateProvider,
  url,
  publicKeys,
});
