import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { deviceEnvironment } from "../state/device";
import { closeRightPanel } from "./closeRightPanel";

it("closes the panel without opening a device stream", () => {
  const environmentId = EnvironmentId.make("env-close-panel");
  const threadRef = scopeThreadRef(environmentId, ThreadId.make("thread-1"));
  const target = {
    hostId: "local",
    deviceId: "pixel",
    platform: "android",
    name: "Pixel",
  } as const;

  closeRightPanel(threadRef, { id: "browser:tab-1", kind: "preview", resourceId: "tab-1" });
  closeRightPanel(threadRef, { id: "device:pixel", kind: "device", target });

  const deviceState = deviceEnvironment.state({ environmentId, input: {} });
  expect(appAtomRegistry.getNodes().has(deviceState)).toBe(false);
});
