import type { EpubPage } from "./officePreviewProtocol";
import template from "./epubPage.html?raw";
import shell from "./epubShell.html?raw";
import { epubFrame } from "./epubFrame.generated";
import css from "./epubPage.css?inline";
import { previewHtml } from "./previewHtml";

export function epubSource(page: EpubPage, dark: boolean) {
  const styles =
    page.styles
      ?.map(
        ({ css, media }) =>
          `<style media="${media.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;")}">${css}</style>`,
      )
      .join("") ?? "";
  const attributes = [
    page.htmlAttrs,
    page.fixed && "data-fixed",
    page.imagePage && "data-image",
    page.narration?.length && "data-narration",
  ]
    .filter(Boolean)
    .join(" ");
  return previewHtml(template, {
    attributes,
    body: page.bodyAttrs ?? "",
    content: page.html,
    theme: dark ? "dark" : "light",
    css,
    styles,
  });
}

/**
 * The document a book's frame starts with. Its policy lets only our script run, by its nonce, and it
 * stays in force for the chapter that script puts in place.
 */
export const epubShell = (key: string, dark: boolean) =>
  previewHtml(shell, { key, theme: dark ? "dark" : "light", script: epubFrame });
