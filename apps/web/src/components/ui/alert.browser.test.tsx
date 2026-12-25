import "~/index.css";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { Alert, AlertAction, AlertDescription } from "./alert";
import { Button } from "./button";

it("wraps a banner action below long text and keeps short text beside it", async () => {
  const banner = (width: number, text: string) => (
    <div style={{ width }}>
      <Alert className="w-fit">
        <AlertDescription>{text}</AlertDescription>
        <AlertAction>
          <Button size="xs">Dismiss</Button>
        </AlertAction>
      </Alert>
    </div>
  );
  const message = "The connection has closed. Use the settings page to connect again.";
  await using screen = await render(banner(205, message));
  const action = screen.getByRole("button", { name: "Dismiss" });
  const rect = (text: string) =>
    screen.getByText(text, { exact: true }).element().getBoundingClientRect();
  const actionTop = () => action.element().getBoundingClientRect().top;
  expect(actionTop()).toBeGreaterThan(rect(message).bottom);

  await screen.rerender(banner(205, "Closed"));
  expect(actionTop()).toBeLessThan(rect("Closed").bottom);
});
