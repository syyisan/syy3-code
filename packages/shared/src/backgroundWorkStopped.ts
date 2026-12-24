const BEFORE = "Starting a new conversation stopped this background work: ";

/** The notice left in a thread; clients read the names back to translate it. */
export const backgroundWorkStoppedMessage = (work: ReadonlyArray<string>): string =>
  `${BEFORE}${work.join(", ")}`;

export const backgroundWorkStoppedNames = (message: string): string | null =>
  message.startsWith(BEFORE) ? message.slice(BEFORE.length) : null;
