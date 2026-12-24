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
