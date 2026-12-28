/** An element that passed the allowlist, before it becomes text. */
export interface EpubElement {
  readonly tag: string;
  readonly namespace: "svg" | "math" | undefined;
  id: string | undefined;
  readonly props: string;
  readonly style: string;
  /** Drawings elsewhere in the document that this element draws again. */
  references: readonly EpubReference[];
  /** How much its own shape or text weighs, and how many elements its SVG image draws. */
  readonly weight: number;
  readonly points: number;
  readonly image: number;
  readonly children: EpubNode[];
  /** Written under another name, because the HTML parser would move it or its contents. */
  held?: boolean;
}
export type EpubNode = EpubElement | string;
export interface EpubReference {
  readonly name: string;
  /** Nothing once the drawing turned out to be missing or too much, which paints nothing. */
  readonly id: string | undefined;
  /** Written as a style, over what the sheets say, rather than as an attribute. */
  readonly styled: boolean;
  readonly important?: boolean;
}

export const voidTags = new Set(["br", "hr", "wbr", "img", "col", "input", "source", "track"]);
const MAX_LEVELS = 3;
const gradients = ["linearGradient", "radialGradient"];
const shapes = ["path", "rect", "circle", "ellipse", "line", "polyline", "polygon"];

/** Every number and command counts, so a path never has more vertices than this. */
export function pathParts(path: string) {
  let count = 0;
  let inNumber = false;
  let fraction = false;
  for (let i = 0; i < path.length; i++) {
    const code = path.charCodeAt(i);
    if ((code >= 48 && code <= 57) || code === 46) {
      if (!inNumber || (code === 46 && fraction)) {
        count++;
        fraction = false;
      }
      if (code === 46) fraction = true;
      inNumber = true;
    } else {
      inNumber = false;
      if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) count++;
    }
  }
  return count;
}

function accepts(element: EpubElement, name: string, target: EpubElement) {
  if (name === "href") {
    if (element.tag === "use") return true;
    if (element.tag === "textPath") return shapes.includes(target.tag);
    if (element.tag === "pattern") return target.tag === "pattern";
    return gradients.includes(element.tag) && gradients.includes(target.tag);
  }
  if (name === "clip-path") return target.tag === "clipPath";
  if (name === "mask" || name === "filter") return target.tag === name;
  if (name === "fill" || name === "stroke")
    return target.tag === "pattern" || gradients.includes(target.tag);
  return target.tag === "marker";
}
// Colors, effects and text along a line do not draw what they name.
const drawsTarget = (element: EpubElement, name: string, target: EpubElement) =>
  element.tag !== "textPath" &&
  name !== "filter" &&
  !(name !== "href" && gradients.includes(target.tag));

function eachElement(nodes: readonly EpubNode[], visit: (element: EpubElement) => void) {
  for (const node of nodes) {
    if (typeof node === "string") continue;
    visit(node);
    eachElement(node.children, visit);
  }
}

const definitions = new Set(["pattern", "marker", "mask", "clipPath"]);
const isPaint = (name: string) => name === "fill" || name === "stroke";

/**
 * What a definition holds inherits the paint around the definition, and is then drawn wherever the
 * definition is used. Elements around one may only keep colors and gradients.
 */
function dropInheritedDrawings(
  element: EpubElement,
  drops: (reference: EpubReference) => boolean,
): boolean {
  let around = false;
  for (const child of element.children)
    if (typeof child !== "string") {
      const inside = dropInheritedDrawings(child, drops);
      around ||= inside || (child.namespace === "svg" && definitions.has(child.tag));
    }
  if (around) dropReferences(element, drops);
  return around;
}
function dropReferences(element: EpubElement, drops: (reference: EpubReference) => boolean) {
  element.references = element.references.flatMap((reference) => {
    if (reference.id !== undefined && !drops(reference)) return [reference];
    return isPaint(reference.name) ? [{ ...reference, id: undefined }] : [];
  });
}

/**
 * Keeps only references that lead to an element of the right kind, through at most three levels and
 * without cycles, and only while what they add stays within `limit`. Returns what they add and what
 * the browser draws in all.
 */
export function limitCopies(
  nodes: readonly EpubNode[],
  limit: number,
  reserved: readonly (string | undefined)[] = [],
) {
  const taken = new Set<string | undefined>(reserved);
  const ids = new Map<string, EpubElement>();
  let own = 0;
  let images = 0;
  eachElement(nodes, (element) => {
    own += element.weight;
    images += element.image;
    if (element.id === undefined) return;
    if (taken.has(element.id)) element.id = undefined;
    else {
      taken.add(element.id);
      if (element.namespace === "svg") ids.set(element.id, element);
    }
  });

  const targetOf = ({ id }: EpubReference) => (id === undefined ? undefined : ids.get(id));
  for (const node of nodes)
    if (typeof node !== "string")
      dropInheritedDrawings(
        node,
        (reference) =>
          reference.name.startsWith("marker") ||
          (isPaint(reference.name) && targetOf(reference)?.tag === "pattern"),
      );

  type Weight = { count: number; points: number; cost: number; level: number };
  function measure() {
    const known = new Map<EpubElement, Weight>();
    const active = new Set<EpubElement>();
    function visit(element: EpubElement): Weight {
      const finished = known.get(element);
      if (finished) return finished;
      active.add(element);
      const total: Weight = {
        count: element.weight,
        points: element.points,
        cost: element.weight + element.image,
        level: 0,
      };
      const include = (other: Weight) => {
        total.count += other.count;
        total.points += other.points;
        total.cost += other.cost;
      };
      for (const child of element.children) {
        if (typeof child === "string") continue;
        const weight = visit(child);
        include(weight);
        total.level = Math.max(total.level, weight.level);
      }
      // What `use` brings in also inherits the paints and markers of this element.
      const ordered = element.references.toSorted(
        (a, b) => Number(b.name === "href") - Number(a.name === "href"),
      );
      element.references = ordered;
      dropReferences(element, (reference) => {
        const { name } = reference;
        const target = targetOf(reference);
        if (!target || !accepts(element, name, target) || active.has(target)) return true;
        const weight = visit(target);
        const level = weight.level + (drawsTarget(element, name, target) ? 1 : 0);
        if (level > MAX_LEVELS) return true;
        total.level = Math.max(total.level, level);
        if (name === "href") include(weight);
        else if (name === "fill" || name === "stroke") total.cost += total.count * weight.cost;
        else if (name.startsWith("marker")) total.cost += total.points * weight.cost;
        else total.cost += weight.cost;
        return false;
      });
      active.delete(element);
      known.set(element, total);
      return total;
    }
    let cost = 0;
    for (const node of nodes) if (typeof node !== "string") cost += visit(node).cost;
    return cost;
  }

  let cost = measure();
  if (cost - own - images > limit) {
    eachElement(nodes, (element) => {
      dropReferences(element, (reference) =>
        drawsTarget(element, reference.name, targetOf(reference)!),
      );
    });
    cost = measure();
  }
  if (cost - own - images > limit) {
    eachElement(nodes, (element) => {
      dropReferences(element, () => true);
    });
    cost = own + images;
  }
  return { added: cost - own - images, cost };
}

const closesParagraph = new Set(
  "address article aside blockquote center dd details div dl dt fieldset figcaption figure footer h1 h2 h3 h4 h5 h6 header hgroup hr li main nav ol p pre section summary table ul".split(
    " ",
  ),
);
const headings = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);
const tableParts: Record<string, readonly string[]> = {
  table: ["caption", "colgroup", "col", "thead", "tbody", "tfoot", "tr"],
  colgroup: ["col"],
  thead: ["tr"],
  tbody: ["tr"],
  tfoot: ["tr"],
  tr: ["td", "th"],
};
const insideTable = new Set([...Object.values(tableParts).flat(), "td", "th"]);
const isBlank = (text: string) => !/[^ \t\r\n\f]/.test(text);

const holds = (element: EpubElement, allowed: readonly string[]): boolean =>
  element.children.every((child) =>
    typeof child === "string"
      ? isBlank(child)
      : child.namespace === undefined &&
        allowed.includes(child.tag) &&
        (!tableParts[child.tag] || holds(child, tableParts[child.tag]!)),
  );
const holdsOptions = (element: EpubElement): boolean =>
  element.children.every(
    (child) =>
      typeof child === "string" ||
      (child.tag === "optgroup" && element.tag === "select" && holdsOptions(child)) ||
      (child.tag === "option" && child.children.every((inner) => typeof inner === "string")),
  );

interface Open {
  readonly paragraph?: EpubElement | undefined;
  readonly item?: EpubElement | undefined;
  readonly term?: EpubElement | undefined;
  readonly heading?: EpubElement | undefined;
  readonly inTable?: boolean;
  readonly within: ReadonlySet<string>;
}

/**
 * XHTML allows nesting that the HTML parser undoes, and repairing `<p><b><p>` copies the `<b>` into
 * every later paragraph. Whatever the parser would close early, move or drop is held under a neutral
 * name, and `prepareEpubDocument` puts it back once the chapter is parsed.
 */
export function holdUnstable(nodes: readonly EpubNode[]) {
  function walk(element: EpubElement, open: Open, parents: readonly EpubElement[]) {
    if (element.namespace !== undefined) return;
    const { tag } = element;
    if (closesParagraph.has(tag) && open.paragraph) open.paragraph.held = true;
    if (tag === "li" && open.item) open.item.held = true;
    if ((tag === "dd" || tag === "dt") && open.term) open.term.held = true;
    if (headings.has(tag) && open.heading) open.heading.held = true;
    if (tag === "rt" || tag === "rp")
      for (let i = parents.length - 1; i >= 0; i--) {
        if (!/^(?:p|li|dd|dt|option|optgroup|rt|rp)$/.test(parents[i]!.tag)) break;
        parents[i]!.held = true;
      }
    const { within } = open;
    if ((tag === "a" || tag === "button") && within.has(tag)) element.held = true;
    if (insideTable.has(tag) && !open.inTable) element.held = true;
    if (tag === "table" && !holds(element, tableParts.table!)) element.held = true;
    if (tag === "select" && (within.has("select") || !holdsOptions(element))) element.held = true;
    if ((tag === "option" || tag === "optgroup") && !within.has("regular-select"))
      if (within.has("option") || within.has("select") || (tag === "optgroup" && within.has(tag)))
        element.held = true;
    if (tag === "textarea" && element.children.some((child) => typeof child !== "string"))
      element.held = true;
    const inList = tag === "ul" || tag === "ol";
    const names = new Set(within).add(tag);
    if (tag === "select" && !element.held) names.add("regular-select");
    const inside: Open = {
      paragraph: tag === "p" ? element : open.paragraph,
      item: tag === "li" ? element : inList ? undefined : open.item,
      term: tag === "dd" || tag === "dt" ? element : inList || tag === "dl" ? undefined : open.term,
      heading: headings.has(tag) ? element : open.heading,
      inTable: tableParts[tag] !== undefined && !element.held,
      within: names,
    };
    const path = [...parents, element];
    for (const child of element.children) if (typeof child !== "string") walk(child, inside, path);
  }
  for (const node of nodes) if (typeof node !== "string") walk(node, { within: new Set() }, []);
}

export function printMarkup(nodes: readonly EpubNode[]): string {
  let result = "";
  for (const node of nodes) {
    if (typeof node === "string") {
      result += node;
      continue;
    }
    const styles = node.style ? [node.style] : [];
    let props = node.id === undefined ? "" : ` id="${node.id}"`;
    props += node.props;
    for (const { name, id, styled, important } of node.references) {
      const value = id === undefined ? "none" : `url(#${id})`;
      if (styled) styles.push(`${name}:${value}${important ? "!important" : ""}`);
      else props += name === "href" ? ` href="#${id}"` : ` ${name}="${value}"`;
    }
    if (styles.length) props += ` style="${styles.join(";")}"`;
    const tag = node.held ? "epub-element" : node.tag;
    if (node.held) props += ` data-epub-element="${node.tag}"`;
    result += `<${tag}${props}>`;
    if (node.namespace === undefined && voidTags.has(tag)) continue;
    const children = printMarkup(node.children);
    // The HTML parser removes a leading line break that XHTML keeps.
    if ((tag === "pre" || tag === "textarea") && /^[\r\n]/.test(children)) result += "\n";
    result += `${children}</${tag}>`;
  }
  return result;
}
