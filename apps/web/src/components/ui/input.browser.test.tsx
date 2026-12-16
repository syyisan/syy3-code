import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { Input } from "./input";

it("preserves the default shadow on a field with aria-invalid=false", async () => {
  await using screen = await render(
    <>
      <Input aria-label="Default field" />
      <Input aria-label="Valid field" aria-invalid={false} />
    </>,
  );

  const defaultField = screen.getByRole("textbox", { name: "Default field" }).element();
  const validField = screen.getByRole("textbox", { name: "Valid field" }).element();
  const defaultShadow = getComputedStyle(defaultField.parentElement!).boxShadow;
  expect(defaultShadow).not.toBe("none");
  expect(getComputedStyle(validField.parentElement!).boxShadow).toBe(defaultShadow);
});
