import { commands } from "vite-plus/test/browser";

/**
 * Runs a function inside a sandboxed iframe, found by its title. It is sent as text, so it can use
 * nothing around it, and what it returns comes back as plain data.
 */
export const inFrame = <T>(title: string, read: () => T | Promise<T>) =>
  commands.evaluateInFrame(title, `(${read.toString()})()`) as Promise<T>;
