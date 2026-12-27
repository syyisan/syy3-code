import type { Element, ElementContent, Root } from "hast";
import { parseComposerContextHref } from "@t3tools/shared/composerContextReferences";

const IMAGE_HREF = "t3-context://v1/image/";
// A picture would break a heading's, table's or quote's shape; a link would swallow its click.
const KEEPS_CHIPS = /^(?:h[1-6]|table|blockquote|a|section)$/;

// The row decides which references show as pictures. Until one does, the group has no box and its
// references stay chips in the line.
const GROUP_CLASS_NAME =
  "contents has-[[data-message-image]]:flex flex-wrap items-start gap-2 has-[[data-message-image]]:[&>:is(br,[data-leading-whitespace])]:hidden";

const contextIdOf = (node: ElementContent): string | null => {
  if (node.type !== "element" || node.tagName !== "img") return null;
  const reference = parseComposerContextHref(String(node.properties.src ?? ""));
  return reference?.kind === "image" ? reference.contextId : null;
};

const isBlank = (node: ElementContent) =>
  node.type === "text"
    ? node.value.trim() === ""
    : node.type === "element" &&
      (node.tagName === "br" || node.properties.dataLeadingWhitespace !== undefined);

/**
 * Marks the first reference to each image that a paragraph or list item holds directly, and groups
 * neighbours so that they can leave the line of text and share a row of their own.
 */
export function groupContextImages(root: Root, source: string): void {
  if (!source.includes(IMAGE_HREF)) return;
  const seen = new Set<string>();
  const place = (node: ElementContent): node is Element => {
    const contextId = contextIdOf(node);
    if (contextId === null || seen.has(contextId)) return false;
    seen.add(contextId);
    (node as Element).properties.dataContextImage = contextId;
    return true;
  };
  const visit = (node: Root | Element): void => {
    const holdsImages = node.type === "element" && (node.tagName === "p" || node.tagName === "li");
    const children: ElementContent[] = [];
    const written = node.children as ElementContent[];
    for (let index = 0; index < written.length; index += 1) {
      const child = written[index]!;
      if (!holdsImages || !place(child)) {
        if (child.type === "element" && !KEEPS_CHIPS.test(child.tagName)) visit(child);
        children.push(child);
        continue;
      }
      const group = [child as ElementContent];
      while (index + 1 < written.length) {
        const next = written[index + 1]!;
        if (!isBlank(next) && !place(next)) break;
        group.push(next);
        index += 1;
      }
      // Copying drops the newline a line break is written with only while the two are siblings.
      const last = group.at(-1)!;
      const rest = written[index + 1];
      if (
        last.type === "element" &&
        last.tagName === "br" &&
        rest?.type === "text" &&
        rest.value.startsWith("\n")
      ) {
        group.push({ type: "text", value: "\n" });
        rest.value = rest.value.slice(1);
      }
      const leads = children.every(isBlank);
      const ends = index + 1 === written.length;
      children.push({
        type: "element",
        tagName: "span",
        properties: {
          dataContextImages: "",
          className: [GROUP_CLASS_NAME, leads ? "" : "mt-1.5", ends ? "" : "mb-1.5"].filter(
            Boolean,
          ),
        },
        children: group,
      });
    }
    node.children = children;
  };
  visit(root);
}

/** The images `groupContextImages` marked in a message's hast, in reading order. */
export function placedContextImageIds(root: Root): string[] {
  const ids: string[] = [];
  const visit = (node: Root | Element): void => {
    for (const child of node.children) {
      if (child.type !== "element") continue;
      const id = child.properties.dataContextImage;
      if (typeof id === "string") ids.push(id);
      else visit(child);
    }
  };
  visit(root);
  return ids;
}
