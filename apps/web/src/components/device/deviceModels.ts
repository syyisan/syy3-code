import {
  resolveDeviceModelId,
  type DeviceAccessorySource,
  type DeviceModelSource,
} from "@t3tools/client-runtime/device/model";
import type { DevicePlatform } from "@t3tools/contracts";

// Bundled device meshes are omitted until redistributed assets carry a clear license;
// returning null falls back to the procedural frame renderer.
const models: Partial<Record<DeviceModelSource["id"], DeviceModelSource>> = {};

export function deviceModel(platform: DevicePlatform, name: string): DeviceModelSource | null {
  const id = resolveDeviceModelId(platform, name);
  return id ? (models[id] ?? null) : null;
}

const keyboards: Partial<Record<DeviceModelSource["id"], DeviceAccessorySource>> = {};

export function deviceKeyboard(
  platform: DevicePlatform,
  name: string,
): DeviceAccessorySource | null {
  const id = resolveDeviceModelId(platform, name);
  return id ? (keyboards[id] ?? null) : null;
}
