import broadcastCss from "./broadcast.css?inline";
import {
  privateRanges,
  redactPrivateText,
  rememberPrivateNames,
  subscribeBroadcastMask,
} from "~/broadcastMask";
import { isElementOfAnyWindow, isShadowRootOfAnyWindow } from "~/lib/ownerWindow";
import { useLayoutEffect } from "react";
import {
  useClientSettings,
  useClientSettingsHydrated,
  useClientSettingsHydrationStatus,
} from "./useSettings";

// Scan each chip separately so a recording's 1:07 and the next $ don't form a price.
const composerChip = '.composer-tiptap [contenteditable="false"]';
// Syntax and search highlighting outside rich text marks its lines with `data-broadcast-line`.
const textBlock = `p, .line, [data-broadcast-line], [data-line], li, td, th, h1, h2, h3, h4, h5, h6, blockquote, ${composerChip}`;

const drawnAttributes = ["title", "placeholder", "alt"];

function inlineText(root: Node) {
  const block = isElementOfAnyWindow(root) && root.matches(textBlock);
  const parts: Array<{ node: Node; start: number; end: number }> = [];
  let text = "";
  function collect(node: Node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const start = text.length;
      text += node.nodeValue;
      parts.push({ node, start, end: text.length });
    } else if (node !== root && isElementOfAnyWindow(node) && (!block || node.matches(textBlock))) {
      // Outside rich text, join only adjacent text siblings. Nested blocks own their ranges.
      // A chip is not whitespace, which price patterns can span.
      text += block && node.matches(composerChip) ? "\uFFFC" : "\n";
    } else {
      for (let child = node.firstChild; child; child = child.nextSibling) collect(child);
    }
  }
  collect(root);
  return { text, parts };
}

export function maskBroadcastText(doc: Document) {
  const view = doc.defaultView;
  if (!view) return;
  const { StaticRange } = view;
  const registry = view.CSS.highlights;
  const mask = registry && new view.Highlight();
  if (mask) {
    mask.priority = 2147483647;
    registry.set("broadcast", mask);
  }
  const sheet = new view.CSSStyleSheet();
  sheet.replaceSync(broadcastCss);
  const observers = new Map<Document | ShadowRoot, MutationObserver>();
  type MaskedRange = { range: StaticRange; owner: Element | null };
  const ranges = new Map<Node, MaskedRange[]>();

  // Rich text and syntax highlighting can split a single credential across inline spans.
  const dirty = new Set<Node>();
  function queue(container: Node | null) {
    if (!container) return;
    const block = isElementOfAnyWindow(container) && container.closest(textBlock);
    dirty.add(block || container);
  }

  function clearRanges(root: Node) {
    for (const { range, owner } of ranges.get(root) ?? []) {
      mask?.delete(range);
      owner?.removeAttribute("data-broadcast-highlight");
    }
    ranges.delete(root);
  }

  function flush() {
    for (const root of dirty) clearRanges(root);
    for (const root of dirty) {
      if (!root.isConnected) continue;
      const { text, parts } = inlineText(root);
      if (!mask) {
        if (isElementOfAnyWindow(root) && !root.matches("input, textarea")) {
          root.toggleAttribute("data-broadcast-mask", privateRanges(text).length > 0);
        }
        continue;
      }
      const painted: MaskedRange[] = [];
      let index = 0;
      for (const { start, end } of privateRanges(text)) {
        while (index < parts.length) {
          const part = parts[index]!;
          if (part.start >= end) break;
          if (part.end > start && part.end > part.start) {
            const range = new StaticRange({
              startContainer: part.node,
              startOffset: Math.max(0, start - part.start),
              endContainer: part.node,
              endOffset: Math.min(part.end, end) - part.start,
            });
            mask.add(range);
            const owner =
              part.node.parentElement ?? (isShadowRootOfAnyWindow(root) ? root.host : null);
            owner?.toggleAttribute("data-broadcast-highlight", true);
            painted.push({ range, owner });
          }
          if (part.end >= end) break;
          index++;
        }
      }
      if (painted.length) ranges.set(root, painted);
    }
    dirty.clear();
  }

  // The browser draws these itself, so their text changes instead of being painted over.
  const redacted = new Map<Element, Map<string, { original: string; shown: string }>>();
  function scanAttributes(element: Element) {
    for (const name of drawnAttributes) {
      const current = element.getAttribute(name);
      const known = redacted.get(element)?.get(name);
      const original = known !== undefined && current === known.shown ? known.original : current;
      const shown = original === null ? null : redactPrivateText(original);
      if (original === null || shown === null || shown === original) {
        if (known) redacted.get(element)?.delete(name);
        continue;
      }
      if (shown === current) continue;
      const attributes = redacted.get(element) ?? new Map();
      attributes.set(name, { original, shown });
      redacted.set(element, attributes);
      element.setAttribute(name, shown);
    }
  }
  function restoreAttributes(keep?: (element: Element) => boolean) {
    for (const [element, attributes] of redacted) {
      if (keep?.(element)) continue;
      for (const [name, { original, shown }] of attributes) {
        if (element.getAttribute(name) === shown) element.setAttribute(name, original);
      }
      redacted.delete(element);
    }
  }

  function scanField(node: Node) {
    if (
      isElementOfAnyWindow(node) &&
      (node.localName === "input" || node.localName === "textarea") &&
      "value" in node &&
      typeof node.value === "string"
    ) {
      node.toggleAttribute("data-broadcast-mask", privateRanges(node.value).length > 0);
    }
  }
  function visit(root: Node) {
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let node: Node | null = root;
    while (node) {
      if (node.nodeType === Node.TEXT_NODE) queue(node.parentNode);
      else if (isElementOfAnyWindow(node)) {
        if (ranges.has(node)) dirty.add(node);
        scanField(node);
        scanAttributes(node);
        const shadow = node.shadowRoot;
        if (shadow && node.isConnected && !observers.has(shadow)) observe(shadow);
        if (shadow && !node.isConnected && observers.has(shadow)) {
          disconnect(shadow);
          visit(shadow);
        }
      }
      node = walker.nextNode();
    }
  }
  function input(event: Event) {
    if (isElementOfAnyWindow(event.target)) scanField(event.target);
  }

  function onChanges(changes: MutationRecord[]) {
    for (const change of changes) {
      if (change.type === "characterData") queue(change.target.parentNode);
      else if (change.type === "attributes") {
        scanField(change.target);
        if (isElementOfAnyWindow(change.target)) scanAttributes(change.target);
      } else {
        queue(change.target);
        change.removedNodes.forEach(visit);
        change.addedNodes.forEach(visit);
        scanField(change.target);
      }
    }
    if (redacted.size > 0) restoreAttributes((element) => element.isConnected);
    flush();
  }

  function observe(root: Document | ShadowRoot) {
    const observer = new MutationObserver(onChanges);
    observers.set(root, observer);
    root.adoptedStyleSheets.push(sheet);
    const container = root === doc ? doc.body : root;
    visit(container);
    observer.observe(container, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ["value", "type", ...drawnAttributes],
    });
    root.addEventListener("input", input, true);
    // React blur handlers may restore an uncontrolled input's value without an input event.
    root.addEventListener("focusout", input);
  }

  function disconnect(root: Document | ShadowRoot) {
    observers.get(root)?.disconnect();
    observers.delete(root);
    root.adoptedStyleSheets = root.adoptedStyleSheets.filter((value) => value !== sheet);
    root.removeEventListener("input", input, true);
    root.removeEventListener("focusout", input);
    for (const field of root.querySelectorAll("[data-broadcast-mask]"))
      field.removeAttribute("data-broadcast-mask");
  }

  // Names arrive as machines connect, and text already on screen may carry them.
  function rescan() {
    for (const root of observers.keys()) visit(root === doc ? doc.body : root);
    flush();
  }

  observe(doc);
  flush();
  const unsubscribe = subscribeBroadcastMask(rescan);
  return () => {
    unsubscribe();
    restoreAttributes();
    for (const root of observers.keys()) disconnect(root);
    for (const root of ranges.keys()) clearRanges(root);
    registry?.delete("broadcast");
  };
}

export function useBroadcastModeEnabled() {
  const hydrated = useClientSettingsHydrated();
  const enabled = useClientSettings((settings) => settings.broadcastMode);
  return !hydrated || enabled;
}

/** Whether to say the mode is on: also when the setting cannot be read and details stay hidden. */
export function useBroadcastModeShown() {
  const status = useClientSettingsHydrationStatus();
  const enabled = useClientSettings((settings) => settings.broadcastMode);
  return enabled || status === "failed" || status === "retrying";
}

export function useBroadcastMode(view: Window) {
  const enabled = useBroadcastModeEnabled();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- register highlights in each window before it paints
  useLayoutEffect(() => (enabled ? maskBroadcastText(view.document) : undefined), [enabled, view]);
  return enabled;
}

/** Hides names only this part of the app reads, such as machines another machine links to. */
export function usePrivateNames(names: ReadonlyArray<string>) {
  const key = JSON.stringify(names);
  const enabled = useBroadcastModeEnabled();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the names to the masks outside React before they paint
  useLayoutEffect(() => {
    if (enabled) rememberPrivateNames(JSON.parse(key) as Array<string>);
  }, [enabled, key]);
}
