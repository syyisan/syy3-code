/**
 * Reads from a chapter's document. A form, image or object named after a member of `document`
 * replaces that member, so nothing here goes through the book's own document object.
 */
export const documentMember = <Key extends keyof Document>(doc: Document, key: Key) =>
  Reflect.get(Document.prototype, key, doc) as Document[Key];

export const elementById = (doc: Document, id: string) =>
  Document.prototype.getElementById.call(doc, id);

export const elementsMatching = (doc: Document, selector: string): NodeListOf<Element> =>
  Document.prototype.querySelectorAll.call(doc, selector);

export const scrollToElement = (element: Element, options?: ScrollIntoViewOptions) =>
  Element.prototype.scrollIntoView.call(element, options);

export function pauseBookMedia(doc: Document | null | undefined, except?: EventTarget | null) {
  if (!doc) return;
  for (const player of elementsMatching(doc, "audio, video") as NodeListOf<HTMLMediaElement>)
    if (player !== except && !player.paused) player.pause();
}

/** A kept panel stays mounted behind the selected tab, so what plays has to ask whether it is seen. */
export const isShown = (element: Element) =>
  !element.closest("[inert]") && element.checkVisibility({ visibilityProperty: true });

const mathNamespace = "http://www.w3.org/1998/Math/MathML";
const htmlNamespace = "http://www.w3.org/1999/xhtml";
const createElement = (doc: Document, name: string, namespace = htmlNamespace) =>
  Document.prototype.createElementNS.call(doc, namespace, name);

/** Shows where a link outside the book leads, ahead of whatever title the book gives it. */
function labelExternalLink(doc: Document, link: Element) {
  const url = link.getAttribute("data-epub-external")!;
  const svg = link.namespaceURI !== htmlNamespace;
  const authored = svg
    ? Array.from(link.children).find((child) => child.localName === "title")?.textContent
    : link.getAttribute("title");
  // A title on something inside the link would show in place of the address.
  for (const inner of link.querySelectorAll("[title]")) inner.removeAttribute("title");
  for (const inner of link.querySelectorAll("title")) inner.remove();
  const label = authored?.trim() ? `${url}\n${authored.trim()}` : url;
  if (!svg) return link.setAttribute("title", label);
  const title = createElement(doc, "title", link.namespaceURI!);
  title.textContent = label;
  link.prepend(title);
}

export function prepareEpubDocument(doc: Document) {
  // `holdUnstable` renamed what the HTML parser would have closed early, moved or dropped.
  for (const held of elementsMatching(doc, "epub-element")) {
    const restored = createElement(doc, held.getAttribute("data-epub-element")!);
    held.removeAttribute("data-epub-element");
    for (const { name, value } of held.attributes) restored.setAttribute(name, value);
    restored.append(...held.childNodes);
    held.replaceWith(restored);
  }
  for (const link of elementsMatching(doc, "a[data-epub-external]")) labelExternalLink(doc, link);
  // HTML inserts tbody around direct rows. XHTML styles can target those rows as table children.
  for (const body of elementsMatching(
    doc,
    "table[data-epub-direct-rows] > tbody:not([data-epub-authored])",
  )) {
    const rows = Document.prototype.createDocumentFragment.call(doc);
    while (body.firstChild) rows.append(body.firstChild);
    body.replaceWith(rows);
  }
  const expressions = Document.prototype.getElementsByTagNameNS.call(doc, mathNamespace, "mfenced");
  const fences = Array.from(expressions).flatMap((expression) => expandMathFences(doc, expression));
  // WebKit can drop a stretchy fence if the available math font lacks a glyph for it.
  const missing = fences.filter((fence) => fence.getBoundingClientRect().width === 0);
  for (const fence of missing) fence.setAttribute("stretchy", "false");
}

function expandMathFences(doc: Document, expression: Element) {
  const row = createElement(doc, "mrow", mathNamespace);
  for (const { name, value } of expression.attributes) row.setAttribute(name, value);
  const appendOperator = (
    target: Element,
    text: string,
    kind: "fence" | "separator",
    form: string,
  ) => {
    if (!text) return;
    const operator = createElement(doc, "mo", mathNamespace);
    operator.setAttribute(kind, "true");
    operator.setAttribute("form", form);
    operator.textContent = text;
    target.append(operator);
    return operator;
  };
  const open = (expression.getAttribute("open") ?? "(").replace(/[\t\n\r ]+/g, " ").trim();
  const close = (expression.getAttribute("close") ?? ")").replace(/[\t\n\r ]+/g, " ").trim();
  const separators = [...(expression.getAttribute("separators") ?? ",").replace(/[\t\n\r ]/g, "")];
  const opening = appendOperator(row, open, "fence", "prefix");
  const args = Array.from(expression.children);
  const contents = args.length > 1 ? createElement(doc, "mrow", mathNamespace) : row;
  for (const [index, child] of args.entries()) {
    const separator = separators[Math.min(index - 1, separators.length - 1)];
    if (separator) appendOperator(contents, separator, "separator", "infix");
    contents.append(child);
  }
  if (contents !== row) row.append(contents);
  const closing = appendOperator(row, close, "fence", "postfix");
  expression.replaceWith(row);
  return [opening, closing].filter((operator) => operator !== undefined);
}
