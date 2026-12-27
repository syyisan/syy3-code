import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, ProviderThreadId, ThreadId } from "@t3tools/contracts";
import { msg } from "gt-react";
import { create } from "zustand";

import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadEnvironment } from "../../state/threads";
import { toastManager } from "../ui/toast";
import { mcpSignInPage, type PastedAddressProblem, readPastedAddress } from "./mcpSignInAddress";

/** One server's sign-in. It names its environment, so no step can reach another one. */
export interface McpSignInTarget {
  readonly environmentId: EnvironmentId;
  readonly server: string;
  /** The server's own address, when settings have it. */
  readonly address?: string | undefined;
  /** The thread whose notice asked; its agent or T3 signs in. Without one, T3 does. */
  readonly thread?: { readonly threadId: ThreadId; readonly providerThreadId: ProviderThreadId };
  /** The project whose own server this is, for a sign-in without a thread. */
  readonly projectId?: ProjectId | undefined;
}

export type McpSignInPhase =
  | { readonly step: "starting" }
  | { readonly step: "not-started"; readonly failure: string }
  | {
      readonly step: "open";
      readonly url: string;
      /** T3 runs this sign-in, so how long it waits is known. An agent's own keeps its own time. */
      readonly timed: boolean;
      readonly finishing: boolean;
      readonly problem?: PastedAddressProblem;
      /** Why the environment didn't take a pasted address that looked right. */
      readonly failure?: string;
    };

export interface McpSignInFlow {
  readonly target: McpSignInTarget;
  readonly startedAt: number;
  readonly phase: McpSignInPhase;
}

/** How long T3's own sign-in waits for the pasted address (`McpClientOAuth.PENDING_TTL_MS`). */
export const MCP_SIGN_IN_MINUTES = 10;

/**
 * The sign-in in progress. It lives outside the row that started it, which a thread scrolls or
 * folds away while the user is in the browser, and only in memory: its addresses are secret.
 */
export const useMcpSignInFlow = create<{ flow: McpSignInFlow | null }>(() => ({ flow: null }));

const current = () => useMcpSignInFlow.getState().flow;
const setFlow = (flow: McpSignInFlow | null) => useMcpSignInFlow.setState({ flow });

const run = <A>(result: Promise<AtomCommandResult<A, unknown>>) =>
  result.then((settled) =>
    settled._tag === "Failure"
      ? { failure: formatEnvironmentQueryError(settled.cause) }
      : { value: settled.value },
  );
const quiet = { reportFailure: false };

function requestStart({ environmentId, server, thread, projectId }: McpSignInTarget) {
  return run<{ readonly authorizationUrl: string | null; readonly byT3?: boolean }>(
    thread === undefined
      ? runAtomCommand(
          appAtomRegistry,
          serverEnvironment.mcpGatewaySignInStart,
          { environmentId, input: { server, ...(projectId === undefined ? {} : { projectId }) } },
          quiet,
        )
      : runAtomCommand(
          appAtomRegistry,
          threadEnvironment.mcpSignInStart,
          { environmentId, input: { ...thread, server } },
          quiet,
        ),
  );
}

function requestComplete(target: McpSignInTarget, callbackUrl: string) {
  const { environmentId, server, thread, projectId } = target;
  return run<unknown>(
    thread === undefined
      ? runAtomCommand(
          appAtomRegistry,
          serverEnvironment.mcpGatewaySignInComplete,
          {
            environmentId,
            input: { server, callbackUrl, ...(projectId === undefined ? {} : { projectId }) },
          },
          quiet,
        )
      : runAtomCommand(
          appAtomRegistry,
          threadEnvironment.mcpSignInComplete,
          { environmentId, input: { ...thread, server, callbackUrl } },
          quiet,
        ),
  );
}

export const closeMcpSignIn = () => setFlow(null);

function done({ server }: McpSignInTarget) {
  closeMcpSignIn();
  toastManager.add({ type: "success", title: m(msg("Signed in to {server}", { server })) });
}

/** Starts a sign-in, or starts it over: the page of an earlier start stops working. */
export async function startMcpSignIn(target: McpSignInTarget) {
  const flow: McpSignInFlow = { target, startedAt: Date.now(), phase: { step: "starting" } };
  setFlow(flow);
  const result = await requestStart(target);
  // Closed or started over meanwhile.
  if (current() !== flow) return;
  if ("failure" in result) {
    setFlow({ ...flow, phase: { step: "not-started", failure: result.failure } });
    return;
  }
  const url = result.value.authorizationUrl;
  if (url === null) {
    done(target);
  } else if (mcpSignInPage(url) === null) {
    setFlow({
      ...flow,
      phase: {
        step: "not-started",
        failure: m(msg("The server sent a sign-in page that is not a web address.")),
      },
    });
  } else {
    const timed = target.thread === undefined || result.value.byT3 === true;
    setFlow({ ...flow, phase: { step: "open", url, timed, finishing: false } });
  }
}

/** Sends the address the browser ended up at. */
export async function finishMcpSignIn(pasted: string): Promise<void> {
  const flow = current();
  if (flow?.phase.step !== "open" || flow.phase.finishing) return;
  const { target } = flow;
  const { url, timed } = flow.phase;
  const show = (phase: Partial<McpSignInPhase & { step: "open" }>) => {
    const next: McpSignInFlow = {
      ...flow,
      phase: { step: "open", url, timed, finishing: false, ...phase },
    };
    setFlow(next);
    return next;
  };
  const read = readPastedAddress(url, pasted);
  if (read.problem !== undefined) {
    show({ problem: read.problem });
    return;
  }
  if (timed && Date.now() - flow.startedAt > MCP_SIGN_IN_MINUTES * 60_000) {
    // Without the page's address, which only a new start could use.
    setFlow({
      ...flow,
      phase: {
        step: "not-started",
        failure: m(msg("This sign-in took too long and no longer works. Start over.")),
      },
    });
    return;
  }
  const finishing = show({ finishing: true });
  const result = await requestComplete(target, read.address);
  if (current() !== finishing) return;
  if (!("failure" in result)) {
    done(target);
    return;
  }
  show({ failure: result.failure });
  // Another window or device may have finished it, which only the environment knows.
  appAtomRegistry.refresh(
    serverEnvironment.mcpGatewayServers({
      environmentId: target.environmentId,
      input: target.projectId === undefined ? {} : { projectId: target.projectId },
    }),
  );
}
