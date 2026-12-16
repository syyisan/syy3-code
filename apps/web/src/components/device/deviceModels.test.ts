import { describe, expect, it } from "vite-plus/test";
import { deviceKeyboard, deviceModel } from "./deviceModels";

describe("deviceModels", () => {
  it("falls back to procedural frames when no 3D models are bundled", () => {
    expect(deviceModel("ios", "iPhone 18 Pro")).toBeNull();
    expect(deviceModel("ios", "iPhone 18 Pro Max")).toBeNull();
    expect(deviceModel("ios", "iPhone Duo")).toBeNull();
    expect(deviceModel("ios", "iPad Pro 13-inch (M5)")).toBeNull();
    expect(deviceKeyboard("ios", "iPad Pro 13-inch (M5)")).toBeNull();
  });
});
