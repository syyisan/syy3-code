// Adapted from anti-slop's `no-unbounded-retry` (https://github.com/K-Mistele/anti-slop, MIT),
// itself a port of cevr/effect-oxlint's rule (MIT).
import { defineRule, type ESTree } from "@oxlint/plugins";

import { effectCallName, isPipeCall, laterPipeSteps } from "../effectImports.ts";

const MESSAGE =
  "This retry never gives up. Bound it with `times`, `Schedule.upTo`, `Schedule.recurs`, or a later `Effect.timeout`.";

const RECURS_FOREVER = /\bSchedule\.(?:spaced|exponential|fibonacci|fixed|windowed|cron|forever)\b/;
// Anything that can stop a schedule, including combinators whose other operand the rule cannot read.
const MAY_STOP = /\bSchedule\.(?:upTo|take|recurs|during|duration|both|max|while|andThen)\b/;
const recursForever = (schedule: string) =>
  RECURS_FOREVER.test(schedule) && !MAY_STOP.test(schedule);
const RETRY = new Set(["retry"]);
const TIMEOUTS = new Set(["timeout", "timeoutOption", "timeoutOrElse"]);

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require Effect retry schedules to stop after a count or a duration.",
    },
  },
  create(context) {
    const { sourceCode } = context;

    /** Follows a same-file `const` binding to its initializer, without `as const` or `satisfies`. */
    const resolveConst = (node: ESTree.Node): ESTree.Node => {
      if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression") {
        return resolveConst(node.expression);
      }
      if (node.type !== "Identifier") return node;
      let scope = sourceCode.getScope(node);
      while (true) {
        const variable = scope.set.get(node.name);
        if (variable !== undefined) {
          const [def] = variable.defs;
          return variable.defs.length === 1 &&
            def?.type === "Variable" &&
            def.parent?.type === "VariableDeclaration" &&
            def.parent.kind === "const" &&
            def.node.type === "VariableDeclarator" &&
            def.node.init !== null &&
            def.node.init.type !== "Identifier"
            ? resolveConst(def.node.init)
            : node;
        }
        if (scope.upper === null) return node;
        scope = scope.upper;
      }
    };

    /** The source of a schedule, with the `const` schedules it is piped or built from. */
    const scheduleText = (
      node: ESTree.Node,
      seen: ReadonlySet<ESTree.Node> = new Set(),
    ): string => {
      const resolved = resolveConst(node);
      if (seen.has(resolved)) return "";
      const text = sourceCode.getText(resolved);
      if (resolved.type !== "CallExpression") return text;
      const parts: Array<ESTree.Node> = [...resolved.arguments];
      if (isPipeCall(resolved) && resolved.callee.type === "MemberExpression") {
        parts.push(resolved.callee.object);
      }
      const visited = new Set(seen).add(resolved);
      return [text, ...parts.map((part) => scheduleText(part, visited))].join("\n");
    };

    return {
      CallExpression(node) {
        if (effectCallName(sourceCode, node, "Effect", RETRY) === undefined) return;
        // Data-first calls take the effect first.
        const policy = node.arguments.at(-1);
        if (policy === undefined || policy.type === "SpreadElement") return;

        const resolved = resolveConst(policy);
        if (resolved.type === "ObjectExpression") {
          const option = (name: string) =>
            resolved.properties.find(
              (property) =>
                property.type === "Property" &&
                property.key.type === "Identifier" &&
                property.key.name === name,
            );
          if (option("times") !== undefined) return;
          const schedule = option("schedule");
          if (schedule?.type === "Property") {
            if (!recursForever(scheduleText(schedule.value))) return;
          } else if (
            // Without a schedule, a predicate alone retries at once for as long as it allows.
            (option("while") ?? option("until")) === undefined ||
            resolved.properties.some((property) => property.type === "SpreadElement")
          ) {
            return;
          }
        } else if (!recursForever(scheduleText(resolved))) {
          return;
        }

        const timedOut = laterPipeSteps(node).some(
          (step) => effectCallName(sourceCode, step, "Effect", TIMEOUTS) !== undefined,
        );
        if (timedOut) return;

        context.report({ node, message: MESSAGE });
      },
    };
  },
});
