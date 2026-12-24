import { expect, it, vi } from "vite-plus/test";

import { toastManager } from "../ui/toast";
import { copyPromptLink } from "./copyPromptLink";

it("reports a prompt link that could not be built", async () => {
  const add = vi.spyOn(toastManager, "add").mockReturnValue("toast");
  await copyPromptLink(null);
  expect(add).toHaveBeenCalledOnce();
  expect(add.mock.calls[0]?.[0]).toMatchObject({
    type: "error",
    title: "Could not copy the prompt link",
  });
});
