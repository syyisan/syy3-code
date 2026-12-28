import * as DateTime from "effect/DateTime";

import { APP_CLI_COMMAND, APP_NAME } from "./appIdentity.ts";
import { isLocalLoopbackHost } from "./hostClassification.ts";
import { QrCode } from "./qrCode.ts";
import { buildPairingAppLink } from "./remote.ts";

/**
 * What the CLI prints to pair a device. Shared so broadcast mode's tests hide the real output:
 * a new line that carries the token must stay hidden in the app's terminal.
 */
export interface HeadlessServeAccessInfo {
  readonly connectionString: string;
  readonly token: string;
  readonly pairingUrl: string;
}

const renderTerminalQrCode = (value: string, margin = 2): string => {
  const qrCode = QrCode.encodeText(value, QrCode.Ecc.MEDIUM);
  const rows: Array<string> = [];
  const isDark = (x: number, y: number): boolean =>
    x >= 0 && x < qrCode.size && y >= 0 && y < qrCode.size && qrCode.getModule(x, y);

  for (let y = -margin; y < qrCode.size + margin; y += 2) {
    let row = "";

    for (let x = -margin; x < qrCode.size + margin; x += 1) {
      const topDark = isDark(x, y);
      const bottomDark = isDark(x, y + 1);

      row += topDark ? (bottomDark ? "█" : "▀") : bottomDark ? "▄" : " ";
    }

    rows.push(row);
  }

  return rows.join("\n");
};

export const formatHeadlessServeOutput = (accessInfo: HeadlessServeAccessInfo): string => {
  const parsedUrl = new URL(accessInfo.connectionString);
  const usesHttps = parsedUrl.protocol === "https:";
  return [
    `${APP_NAME} server is ready.`,
    `Connection string: ${accessInfo.connectionString}`,
    `Token: ${accessInfo.token}`,
    `Pairing URL: ${accessInfo.pairingUrl}`,
    `App link: ${buildPairingAppLink(accessInfo.pairingUrl)}`,
    ...(usesHttps
      ? [
          "",
          `Transport: local mTLS (TLS 1.3 mutual authentication). Issue client certs with \`${APP_CLI_COMMAND} auth mtls issue\`.`,
        ]
      : isLocalLoopbackHost(parsedUrl.hostname)
        ? []
        : [
            "",
            "Warning: this address uses plain HTTP. Anyone on the same network can read the",
            "token and control this machine. Use it over a VPN or tailnet you trust.",
          ]),
    "",
    renderTerminalQrCode(accessInfo.pairingUrl),
    "",
  ].join("\n");
};

export const formatPairOutput = (input: {
  readonly serverLabel: string;
  readonly origin: string;
  readonly pairingUrl: string;
  readonly token: string;
  readonly expiresAt: DateTime.Utc;
  readonly notes: ReadonlyArray<string>;
}): string =>
  [
    `Pairing with ${input.serverLabel} (${input.origin}).`,
    "",
    renderTerminalQrCode(input.pairingUrl),
    "",
    `Pairing URL: ${input.pairingUrl}`,
    `App link: ${buildPairingAppLink(input.pairingUrl)}`,
    `Token: ${input.token}`,
    `Expires: ${DateTime.formatIso(input.expiresAt)}`,
    ...input.notes.flatMap((note) => ["", `Note: ${note}`]),
    "",
  ].join("\n");
