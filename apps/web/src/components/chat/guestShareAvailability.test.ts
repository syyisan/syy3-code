import type { ServerConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { canShareWithGuest } from "./guestShareAvailability";

const enabled = {
  settings: { guestSharingEnabled: true },
  managedPolicy: undefined,
} as unknown as Pick<ServerConfig, "settings" | "managedPolicy">;

describe("canShareWithGuest", () => {
  it("offers sharing when Connect, permission and the Guest links beta are all on", () => {
    expect(
      canShareWithGuest({ connectAvailable: true, permitted: true, serverConfig: enabled }),
    ).toBe(true);
  });

  it("hides sharing in a build without Remote Connect even with Guest links enabled", () => {
    expect(
      canShareWithGuest({ connectAvailable: false, permitted: true, serverConfig: enabled }),
    ).toBe(false);
  });

  it.each([
    ["no permission", { permitted: false, serverConfig: enabled }],
    ["no server config", { permitted: true, serverConfig: undefined }],
    [
      "a managed policy that turns Connect off",
      {
        permitted: true,
        serverConfig: {
          ...enabled,
          managedPolicy: { organization: "Acme", lockedSettings: [], limits: { connect: false } },
        },
      },
    ],
    [
      "the beta off",
      {
        permitted: true,
        serverConfig: { ...enabled, settings: { guestSharingEnabled: false } },
      },
    ],
  ] as const)("hides sharing with %s", (_label, rest) => {
    expect(
      canShareWithGuest({
        connectAvailable: true,
        ...rest,
      } as Parameters<typeof canShareWithGuest>[0]),
    ).toBe(false);
  });
});
