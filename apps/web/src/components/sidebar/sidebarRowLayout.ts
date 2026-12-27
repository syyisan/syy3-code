import {
  resolveSidebarRowLines,
  type SidebarRowLayout,
  type SidebarRowToken,
  type SidebarRowVisibleLine,
} from "@t3tools/client-runtime/thread-row-layout";

export * from "@t3tools/client-runtime/thread-row-layout";

const SHARED_TEXT_CLASS_NAME = "min-w-0 max-w-max basis-0 grow-[100]";

/**
 * Text items split a crowded line evenly and give back what they don't need, so a short branch
 * keeps its full width beside a long project name. Spacers get only what the text leaves over.
 */
export function sidebarRowItemFlexClassName(token: SidebarRowToken, titleStretches: boolean) {
  switch (token.id) {
    case "spacer":
      return "min-w-0 flex-1";
    case "title":
      // A crowded line still leaves the title a few characters.
      return titleStretches
        ? "min-w-12 basis-0 grow-[100]"
        : "min-w-12 max-w-max basis-0 grow-[100]";
    case "projectName":
      return SHARED_TEXT_CLASS_NAME;
    case "branch":
    case "environment":
      return token.form === "compact" ? "shrink-0" : SHARED_TEXT_CLASS_NAME;
    default:
      return "shrink-0";
  }
}

/** An arranged card's height in rem, from the lines it shows; summed in px at the 16px default. */
export function sidebarCardHeightRem(input: {
  readonly middleFolds: boolean;
  readonly bottomFolds: boolean;
  readonly titleLine: SidebarRowVisibleLine;
  readonly reservesWrappedTitle: boolean;
}): number {
  return (
    (16 +
      20 +
      (input.middleFolds ? 0 : 24) +
      (input.bottomFolds ? 0 : input.titleLine === "bottom" ? 22 : 18) +
      (input.reservesWrappedTitle ? 20 : 0)) /
    16
  );
}

/** Lines joined into one keep a spacer only where it separates two items. */
export function withoutStraySpacers(tokens: ReadonlyArray<SidebarRowToken>) {
  return tokens.filter(
    (token, index) =>
      token.id !== "spacer" ||
      (index > 0 &&
        tokens[index - 1]?.id !== "spacer" &&
        tokens.slice(index + 1).some((next) => next.id !== "spacer")),
  );
}

export const SIDEBAR_CARD_LINES = [
  "top",
  "middle",
  "bottom",
] as const satisfies ReadonlyArray<SidebarRowVisibleLine>;

/** The items a folder row draws itself: its heading names the project, and the time has a slot. */
const FOLDER_ROW_OWN_ITEMS = new Set(["projectIcon", "projectName", "title", "time"]);

/** Where each item of one thread's row goes, once the lines it has nothing for fold away. */
export function arrangeSidebarRow(
  layout: SidebarRowLayout,
  options: {
    /** A two-line folder row: the title's line keeps its other items, the rest join one line. */
    readonly folder: boolean;
    readonly hasContent: (token: SidebarRowToken) => boolean;
  },
) {
  const titleLine =
    SIDEBAR_CARD_LINES.find((line) => layout[line].some((token) => token.id === "title")) ??
    "middle";
  const timeHidden = layout.hidden.some((token) => token.id === "time");
  if (options.folder) {
    const withoutOwn = (tokens: ReadonlyArray<SidebarRowToken>) =>
      tokens.filter((token) => !FOLDER_ROW_OWN_ITEMS.has(token.id));
    const lines = resolveSidebarRowLines({
      lines: {
        top: [],
        middle: withoutOwn(layout[titleLine]),
        bottom: withoutStraySpacers(
          SIDEBAR_CARD_LINES.filter((line) => line !== titleLine).flatMap((line) =>
            withoutOwn(layout[line]),
          ),
        ),
      },
      titleLine: "middle",
      keepLines: layout.keepLines.length > 0 ? ["bottom"] : [],
      hasContent: options.hasContent,
    });
    return {
      lines,
      titleLine,
      timeInSlot: !timeHidden,
      statusInSlot: true,
      titleWraps: false,
      titleGrows: false,
      cardHeight: null,
    };
  }
  const lines = resolveSidebarRowLines({
    lines: layout,
    titleLine,
    keepLines: layout.keepLines,
    hasContent: options.hasContent,
  });
  // A time that ends the top line sits in the status slot, where hover swaps it for row controls.
  const slotTime = layout.top.at(-1)?.id === "time" ? layout.top.at(-1) : undefined;
  const titleWraps = layout[titleLine].some(
    (token) => token.id === "title" && token.form === "wrap",
  );
  // A wrapped title takes a second line only when it needs one. Same height reserves it, and so
  // does the top line, where hover controls narrow the title and would make it rewrap.
  const titleGrows = titleWraps && titleLine !== "top" && layout.keepLines.length === 0;
  return {
    lines: { ...lines, top: lines.top?.filter((token) => token !== slotTime) ?? [] },
    titleLine,
    timeInSlot: slotTime !== undefined,
    // A hidden time leaves the status in the corner, so a status never goes missing.
    statusInSlot: slotTime !== undefined || timeHidden,
    titleWraps,
    titleGrows,
    // Rem, so the card grows with the interface font size like its contents do.
    cardHeight: `${sidebarCardHeightRem({
      middleFolds: lines.middle === null,
      bottomFolds: lines.bottom === null,
      titleLine,
      reservesWrappedTitle: titleWraps && !titleGrows,
    })}rem`,
  };
}
