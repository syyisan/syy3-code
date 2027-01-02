import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { ThemeCssEditor } from "./ThemeCssEditor";

function Editor() {
  const [value, setValue] = useState("");
  return <ThemeCssEditor value={value} onChange={setValue} />;
}

it("undo brings back custom CSS removed with Clear CSS", async () => {
  await using _screen = await render(<Editor />);
  const editor = page.getByRole("textbox", { name: "Custom CSS" });
  await userEvent.click(editor);
  await userEvent.keyboard("a b");
  await page.getByRole("button", { name: "Clear CSS" }).click();
  await expect.element(editor).toHaveValue("");

  await userEvent.click(editor);
  await userEvent.keyboard("{Control>}z{/Control}");
  await expect.element(editor).toHaveValue("a b");
});
