import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { runCliCommand } from "./binMain.ts";

const calls = vi.hoisted((): Array<string> => []);

vi.mock("./outboundHttp.ts", () => ({
  extendConnectionAttemptTimeout: () => {},
  ignoreMacosTypeOfServiceEinval: () => {},
  trustSystemCertificates: () => calls.push("trust"),
}));
vi.mock("@t3tools/provider-cursor/server/worker", () => ({
  runCursorSdkWorker: async () => calls.push("worker"),
}));
vi.mock("@t3tools/provider-noname/bridge", () => ({
  runNoNameAcpBridgeCli: () => calls.push("worker"),
}));

describe("runCliCommand", () => {
  const argv = process.argv;
  afterEach(() => {
    process.argv = argv;
    calls.length = 0;
  });

  it.each(["__cursor-sdk-worker", "noname-acp"])(
    "trusts the OS certificates before the %s worker starts",
    async (command) => {
      process.argv = [argv[0]!, argv[1]!, command];
      await runCliCommand();
      expect(calls).toEqual(["trust", "worker"]);
    },
  );
});
