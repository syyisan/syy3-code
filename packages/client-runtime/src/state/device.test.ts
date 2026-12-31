import type { DeviceSummary } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { groupDevices } from "./device.ts";

it("lists running devices of every platform before the stopped ones", () => {
  const device = (name: string, platform: "ios" | "android", booted: boolean) =>
    ({ name, platform, booted }) as DeviceSummary;
  const groups = groupDevices([
    device("iPhone B", "ios", false),
    device("Pixel", "android", true),
    device("iPhone A", "ios", false),
  ]);

  expect(groups.map((group) => [group.kind, group.devices.map(({ name }) => name)])).toEqual([
    ["running", ["Pixel"]],
    ["ios", ["iPhone A", "iPhone B"]],
  ]);
});
