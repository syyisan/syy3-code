import { expect, it } from "vite-plus/test";

import { startCounting, stopCounting } from "./renderCounter";
import { render } from "./render";
import ChatMarkdown from "../src/components/ChatMarkdown";
import { I18nProvider } from "../src/i18n/I18nProvider";

const links = Array.from(
  { length: 20 },
  (_, index) => `[file${index}.ts](/p/file${index}.ts) and [web](https://example.com/${index})`,
);

it.each([
  ["whose blocks are parsed apart", links.join("\n\n")],
  ["whose footnote ties its blocks together", `Noted[^n].\n\n[^n]: Note.\n\n${links.join("\n\n")}`],
  ["that is one growing list", links.map((link) => `- ${link}`).join("\n")],
])("streams a reply %s without rendering its finished links again", async (_, text) => {
  // The app's own provider keeps the translation function stable between renders.
  const reply = (shown: string) => (
    <I18nProvider>
      <ChatMarkdown cwd="/p" text={shown} isStreaming />
    </I18nProvider>
  );
  await using screen = await render(reply(text));
  // A new paragraph moves the footnotes below it, which render once more.
  await screen.rerender(reply(`${text}\n\nMore`));
  startCounting();
  await screen.rerender(reply(`${text}\n\nMore wor`));
  await screen.rerender(reply(`${text}\n\nMore words`));
  const plain = stopCounting().components;
  expect(screen.container.textContent).toContain("More words");
  expect(plain.MarkdownAnchor ?? 0).toBe(0);
  expect(plain.MarkdownFileLink ?? 0).toBe(0);

  startCounting();
  await screen.rerender(reply(`${text}\n\nMore words [new.ts](/p/new.ts)`));
  expect(stopCounting().components.MarkdownAnchor).toBe(1);
});
