import { ProjectMonogramText } from "@t3tools/contracts";
import { countProjectMonogramGraphemes } from "@t3tools/shared/projectMonogram";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import { lucideIconNames } from "./lib/lucideIconByName";
export { PROJECT_ICON_COLORS, projectIconColorClassName } from "./projectIconColors";

const isProjectMonogramText = Schema.is(ProjectMonogramText);

export const PROJECT_ICON_CATEGORIES: ReadonlyArray<{
  readonly label: string;
  readonly icons: ReadonlyArray<string>;
}> = [
  {
    label: msg("Work", { $context: "icon picker section" }),
    icons: [
      "briefcase",
      "kanban",
      "list-todo",
      "clipboard-list",
      "calendar",
      "target",
      "flag",
      "trophy",
      "presentation",
      "chart-line",
      "chart-pie",
      "users",
      "message-square",
      "mail",
      "inbox",
      "megaphone",
      "handshake",
    ],
  },
  {
    label: msg("Code", { $context: "icon picker section" }),
    icons: [
      "folder-code",
      "code-2",
      "terminal",
      "braces",
      "bug",
      "git-branch",
      "git-pull-request",
      "git-merge",
      "git-commit-horizontal",
      "server",
      "database",
      "cpu",
      "bot",
      "sparkles",
      "workflow",
      "blocks",
      "puzzle",
      "cloud-cog",
    ],
  },
  {
    label: msg("Files", { $context: "icon picker section" }),
    icons: [
      "folder",
      "folder-open",
      "folder-git-2",
      "file",
      "file-text",
      "file-code",
      "files",
      "archive",
      "book-open",
      "notebook-pen",
      "bookmark",
      "image",
      "paperclip",
      "package",
    ],
  },
  {
    label: msg("Status", { $context: "icon picker section" }),
    icons: [
      "circle-check",
      "circle-alert",
      "circle-dot",
      "clock",
      "hourglass",
      "timer",
      "eye",
      "shield-check",
      "lock",
      "flame",
      "zap",
      "star",
      "heart",
      "pin",
      "bell",
    ],
  },
  {
    label: msg("Objects", { $context: "icon picker section" }),
    icons: [
      "rocket",
      "wrench",
      "cog",
      "lightbulb",
      "flask-conical",
      "key",
      "palette",
      "pen-tool",
      "camera",
      "music",
      "gamepad-2",
      "gift",
      "coffee",
      "shopping-bag",
      "brain",
    ],
  },
  {
    label: msg("Places", { $context: "icon picker section" }),
    icons: [
      "globe-2",
      "cloud",
      "smartphone",
      "monitor",
      "layers-3",
      "house",
      "map",
      "compass",
      "plane",
      "leaf",
      "sun",
      "moon",
    ],
  },
];

const CATEGORY_ICONS = PROJECT_ICON_CATEGORIES.flatMap((category) => category.icons);

export const PROJECT_EMOJI_CATEGORIES: ReadonlyArray<{
  readonly label: string;
  readonly emojis: ReadonlyArray<{ readonly emoji: string; readonly label: string }>;
}> = [
  {
    label: msg("Work and tech", { $context: "emoji picker section" }),
    emojis: [
      { emoji: "💻", label: msg("Computer", { $context: "emoji name, project icon" }) },
      { emoji: "🖥️", label: msg("Desktop", { $context: "emoji name, project icon" }) },
      { emoji: "⌨️", label: msg("Keyboard", { $context: "emoji name, project icon" }) },
      { emoji: "📱", label: msg("Mobile", { $context: "emoji name, project icon" }) },
      { emoji: "🌐", label: msg("Web", { $context: "emoji name, project icon" }) },
      { emoji: "🤖", label: msg("Robot", { $context: "emoji name, project icon" }) },
      { emoji: "🧠", label: msg("Brain", { $context: "emoji name, project icon" }) },
      { emoji: "⚙️", label: msg("Gear", { $context: "emoji name, project icon" }) },
      { emoji: "🛠️", label: msg("Tools", { $context: "emoji name, project icon" }) },
      { emoji: "🧪", label: msg("Test tube", { $context: "emoji name, project icon" }) },
      { emoji: "🗄️", label: msg("Database", { $context: "emoji name, project icon" }) },
      { emoji: "☁️", label: msg("Cloud", { $context: "emoji name, project icon" }) },
      { emoji: "📦", label: msg("Package", { $context: "emoji name, project icon" }) },
      { emoji: "🔒", label: msg("Lock", { $context: "emoji name, project icon" }) },
    ],
  },
  {
    label: msg("Ideas and status", { $context: "emoji picker section" }),
    emojis: [
      { emoji: "🚀", label: msg("Rocket", { $context: "emoji name, project icon" }) },
      { emoji: "✨", label: msg("Sparkles", { $context: "emoji name, project icon" }) },
      { emoji: "⚡", label: msg("Lightning", { $context: "emoji name, project icon" }) },
      { emoji: "🔥", label: msg("Fire", { $context: "emoji name, project icon" }) },
      { emoji: "💡", label: msg("Idea", { $context: "emoji name, project icon" }) },
      { emoji: "🧩", label: msg("Puzzle", { $context: "emoji name, project icon" }) },
      { emoji: "📊", label: msg("Chart", { $context: "emoji name, project icon" }) },
      { emoji: "📚", label: msg("Books", { $context: "emoji name, project icon" }) },
    ],
  },
  {
    label: msg("Fun and life", { $context: "emoji picker section" }),
    emojis: [
      { emoji: "🎮", label: msg("Game", { $context: "emoji name, project icon" }) },
      { emoji: "🎵", label: msg("Music", { $context: "emoji name, project icon" }) },
      { emoji: "🎬", label: msg("Movie", { $context: "emoji name, project icon" }) },
      { emoji: "🖼️", label: msg("Picture", { $context: "emoji name, project icon" }) },
      { emoji: "🛍️", label: msg("Shopping", { $context: "emoji name, project icon" }) },
      { emoji: "🦄", label: msg("Unicorn", { $context: "emoji name, project icon" }) },
      { emoji: "🐙", label: msg("Octopus", { $context: "emoji name, project icon" }) },
      { emoji: "🌱", label: msg("Seedling", { $context: "emoji name, project icon" }) },
    ],
  },
];

export const PROJECT_EMOJIS = PROJECT_EMOJI_CATEGORIES.flatMap((category) => category.emojis);

export function filterProjectIconNames(query: string): ReadonlyArray<string> {
  const normalized = query.trim().toLowerCase().replaceAll(/\s+/g, "-");
  if (!normalized) return CATEGORY_ICONS;
  const matches: string[] = [];
  for (const name of lucideIconNames) {
    if (name.includes(normalized)) matches.push(name);
    if (matches.length === 60) break;
  }
  return matches;
}

// The server also rejects monograms longer than two graphemes (ProjectCommands.ts).
export function isValidProjectMonogram(text: string): boolean {
  if (!isProjectMonogramText(text)) return false;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
  return countProjectMonogramGraphemes(text, segmenter) <= 2;
}

export function firstEmoji(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(trimmed);
  const segment = segments[Symbol.iterator]().next().value?.segment;
  const isFlag = /^\p{Regional_Indicator}{2}$/u.test(segment ?? "");
  const isKeycap = /^[#*0-9]\uFE0F?\u20E3$/u.test(segment ?? "");
  if (!segment || (!/\p{Extended_Pictographic}/u.test(segment) && !isFlag && !isKeycap)) {
    return null;
  }
  return segment;
}
