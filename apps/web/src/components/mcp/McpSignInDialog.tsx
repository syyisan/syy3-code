import { T, useGT, Var } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { DialogWindow } from "../DialogWindow";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { mcpSignInPage, type McpSignInPage, type PastedAddressProblem } from "./mcpSignInAddress";
import {
  closeMcpSignIn,
  finishMcpSignIn,
  MCP_SIGN_IN_MINUTES,
  startMcpSignIn,
  useMcpSignInFlow,
  type McpSignInFlow,
  type McpSignInPhase,
} from "./mcpSignInFlow";

export function McpSignInDialogHost() {
  const flow = useMcpSignInFlow((state) => state.flow);
  if (flow === null) return null;
  return (
    <DialogWindow onWindowClosed={closeMcpSignIn}>
      <McpSignInDialog flow={flow} />
    </DialogWindow>
  );
}

function McpSignInDialog({ flow }: { readonly flow: McpSignInFlow }) {
  const gt = useGT();
  const formId = useId();
  const { target, phase } = flow;
  const { server } = target;
  const open = phase.step === "open" ? phase : null;
  const page = open && mcpSignInPage(open.url);
  // The address holds the sign-in's code: kept here only, and gone with the dialog.
  const [pasted, setPasted] = useState("");
  const restart = () => {
    setPasted("");
    void startMcpSignIn(target);
  };
  const stuck = open !== null && (open.problem !== undefined || open.failure !== undefined);
  return (
    <Dialog
      open
      // The user comes back from the browser with a click, which must not end the sign-in.
      disablePointerDismissal
      onOpenChange={(next) => {
        if (!next) closeMcpSignIn();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>{gt("Sign in to {server}", { server })}</DialogTitle>
          <DialogDescription>
            <T>Approve access in your browser, then bring the address it ends up at back here.</T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            <dl className="grid gap-2 rounded-lg border bg-muted/25 px-3 py-2.5 text-xs">
              {target.address === undefined ? null : (
                <Address label={<T>MCP server</T>} address={target.address} />
              )}
              <Address
                label={<T>Sign-in page</T>}
                address={page?.address}
                pending={phase.step === "starting"}
              />
            </dl>
            {phase.step === "not-started" ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {phase.failure}
              </p>
            ) : null}
            {open !== null && page !== null ? (
              <SignInSteps
                // A new page starts over from the first step.
                key={open.url}
                formId={formId}
                page={page}
                phase={open}
                timed={target.thread === undefined}
                pasted={pasted}
                onPasted={setPasted}
              />
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={closeMcpSignIn}>
            <T>Cancel</T>
          </Button>
          {phase.step === "not-started" ? (
            <Button onClick={restart}>
              <T>Try again</T>
            </Button>
          ) : (
            <>
              {stuck ? (
                <Button variant="outline" onClick={restart}>
                  <T>Start over</T>
                </Button>
              ) : null}
              <Button
                type="submit"
                form={formId}
                disabled={open === null || open.finishing || pasted.trim().length === 0}
                aria-busy={open?.finishing === true}
              >
                {open?.finishing ? <T>Finishing…</T> : <T>Finish sign-in</T>}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function Address({
  label,
  address,
  pending = false,
}: {
  readonly label: ReactNode;
  readonly address: string | undefined;
  readonly pending?: boolean;
}) {
  if (address === undefined && !pending) return null;
  return (
    <div className="grid gap-0.5">
      <dt className="text-muted-foreground">{label}</dt>
      <dd>
        {address === undefined ? (
          <span role="status" className="flex items-center gap-2 text-muted-foreground">
            <Spinner size="sm" tone="muted" />
            <T>Asking the server…</T>
          </span>
        ) : (
          <span dir="ltr" className="font-mono break-all text-foreground">
            {address}
          </span>
        )}
      </dd>
    </div>
  );
}

function SignInSteps({
  formId,
  page,
  phase,
  timed,
  pasted,
  onPasted,
}: {
  readonly formId: string;
  readonly page: McpSignInPage;
  readonly phase: McpSignInPhase & { readonly step: "open" };
  /** T3 runs this sign-in, and how long it waits is known. */
  readonly timed: boolean;
  readonly pasted: string;
  readonly onPasted: (value: string) => void;
}) {
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [blocked, setBlocked] = useState(false);
  const wrong = phase.problem !== undefined || phase.failure !== undefined;
  return (
    <form
      id={formId}
      className="grid gap-4 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        if (pasted.trim().length === 0) return;
        void finishMcpSignIn(pasted).then(() => field.current?.focus());
      }}
    >
      <ol className="grid list-decimal gap-4 ps-5 marker:text-muted-foreground">
        <li>
          <div className="grid gap-2">
            <p>
              <T>Open the sign-in page and approve access.</T>
              {timed ? (
                <span className="text-muted-foreground">
                  {" "}
                  <T>
                    It works for <Var>{MCP_SIGN_IN_MINUTES}</Var> minutes.
                  </T>
                </span>
              ) : null}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                autoFocus
                variant="outline"
                size="sm"
                onClick={() => {
                  setBlocked(false);
                  ensureLocalApi()
                    .shell.openExternal(phase.url)
                    .catch(() => setBlocked(true));
                }}
              >
                <ExternalLinkIcon aria-hidden />
                <T>Open sign-in page</T>
              </Button>
              <Button variant="ghost" size="sm" onClick={() => copyToClipboard(phase.url)}>
                {isCopied ? <CheckIcon aria-hidden /> : <CopyIcon aria-hidden />}
                <T>Copy link</T>
              </Button>
            </div>
            {blocked ? (
              <p role="alert" className="text-xs text-destructive-foreground">
                <T>Could not open the sign-in page. Copy the link and open it in your browser.</T>
              </p>
            ) : null}
          </div>
        </li>
        <li>
          <p>
            <T>
              Your browser then goes to a page that usually can't load. That is expected: leave it
              open.
            </T>
          </p>
          {page.returnsTo === null ? null : (
            <p className="text-xs text-muted-foreground">
              <T>
                Its address starts with{" "}
                <Var>
                  <span dir="ltr" className="font-mono break-all">
                    {page.returnsTo}
                  </span>
                </Var>
              </T>
            </p>
          )}
        </li>
        <li>
          <div className="grid gap-1.5">
            <Label htmlFor={id}>
              <T>Copy the whole address from that page's address bar and paste it here</T>
            </Label>
            <Input
              ref={field}
              id={id}
              dir="ltr"
              inputMode="url"
              data-broadcast-field
              autoComplete="off"
              spellCheck={false}
              value={pasted}
              maxLength={16_384}
              placeholder={page.returnsTo === null ? undefined : `${page.returnsTo}?…`}
              readOnly={phase.finishing}
              aria-invalid={wrong}
              aria-describedby={wrong ? `${id}-problem` : undefined}
              onChange={(event) => onPasted(event.target.value)}
            />
            {wrong ? (
              <div
                id={`${id}-problem`}
                role="alert"
                className="grid gap-1 text-xs text-destructive-foreground"
              >
                {phase.problem === undefined ? (
                  <>
                    <p>{phase.failure}</p>
                    <p>
                      <T>
                        If you started this sign-in somewhere else too, only the newest one works.
                        Finish it there, or start over here.
                      </T>
                    </p>
                  </>
                ) : (
                  <p>
                    <AddressProblem problem={phase.problem} returnsTo={page.returnsTo} />
                  </p>
                )}
              </div>
            ) : null}
          </div>
        </li>
      </ol>
    </form>
  );
}

function AddressProblem({
  problem,
  returnsTo,
}: {
  readonly problem: PastedAddressProblem | "expired";
  readonly returnsTo: string | null;
}) {
  const gt = useGT();
  switch (problem) {
    case "not-address":
      return gt("That is not an address. Copy everything in your browser's address bar.");
    case "sign-in-page":
      return gt(
        "That is the sign-in page itself. Approve access on it first, then copy the address your browser goes to next.",
      );
    case "other-address":
      return gt("That address is from another page. Copy the one that starts with {address}.", {
        address: returnsTo ?? "",
      });
    case "other-attempt":
      return gt(
        "That address is from an earlier try. Use the page you opened last, or start over.",
      );
    case "incomplete":
      return gt("Part of the address is missing. Copy all of it, to the very end.");
    case "declined":
      return gt("Access was declined on the sign-in page. Start over to approve it.");
    case "expired":
      return gt("This sign-in took too long and no longer works. Start over.");
  }
}
