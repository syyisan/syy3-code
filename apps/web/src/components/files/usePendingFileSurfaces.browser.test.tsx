import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { usePendingFileSurfaces } from "./usePendingFileSurfaces";

const environmentId = EnvironmentId.make("pending-file-surfaces");
const file = { environmentId, cwd: "/a", relativePath: "notes.md" };

function Chat({ cwd }: { cwd: string }) {
  const { pendingSurfaceIds, onPendingChange } = usePendingFileSurfaces(environmentId, cwd);
  return (
    <>
      <output>{[...pendingSurfaceIds].join()}</output>
      <button onClick={() => onPendingChange(file, true)}>edit</button>
      <button onClick={() => onPendingChange(file, false)}>saved</button>
    </>
  );
}

it("clears a file's marker when its save ends after the chat moved to another workspace", async () => {
  await using screen = await render(<Chat cwd="/a" />, { router: false });
  const marked = screen.getByRole("status");
  await screen.getByRole("button", { name: "edit" }).click();
  await expect.element(marked).toHaveTextContent("file:notes.md");

  await screen.rerender(<Chat cwd="/b" />);
  await expect.element(marked).toBeEmptyDOMElement();
  await screen.getByRole("button", { name: "saved" }).click();
  await screen.rerender(<Chat cwd="/a" />);
  await expect.element(marked).toBeEmptyDOMElement();
});
