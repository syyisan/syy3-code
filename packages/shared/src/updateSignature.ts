// @effect-diagnostics nodeBuiltinImport:off - Verification runs inside electron-updater's promises.
// The release workflow runs this file without installing dependencies: import only Node built-ins.
import * as NodeCrypto from "node:crypto";

const ED25519_SIGNATURE_BYTES = 64;

/**
 * Whether `signature`, the base64 text of a feed file's `.sig` (`latest.yml`, `deprecations.json`),
 * is an Ed25519 signature of exactly `manifest` by one of `publicKeys` (PEM).
 */
export function isSignedUpdateManifest(
  manifest: string,
  signature: string,
  publicKeys: ReadonlyArray<string>,
): boolean {
  const signatureBytes = Buffer.from(signature.trim(), "base64");
  if (signatureBytes.length !== ED25519_SIGNATURE_BYTES) return false;
  const data = Buffer.from(manifest, "utf8");
  return publicKeys.some((publicKey) => NodeCrypto.verify(null, data, publicKey, signatureBytes));
}
