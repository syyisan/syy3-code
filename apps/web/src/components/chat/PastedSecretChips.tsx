import { connectionSecurityBadge } from "@t3tools/client-runtime/connection";
import {
  pastedSecretNameProblem,
  secretRequestPrivacyNote,
} from "@t3tools/client-runtime/secret-request";
import type { EnvironmentId, SecretReference } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { T, useGT, useMessages } from "gt-react";
import {
  ChevronDownIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { useState } from "react";
import {
  useEnvironment,
  useEnvironmentLabel,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";

export type PastedKey = {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly text: string;
  /** Saved by reading this through a secret provider; `value` then holds the reference text. */
  readonly reference?: SecretReference;
  /** Where the pasted line was; without it the line goes back at the end. */
  readonly place?: PastedKeyPlace;
};

/** A gap in the draft, known by the text on both sides, and the line break the line had. */
export type PastedKeyPlace = {
  readonly before: string;
  readonly after: string;
  readonly ending: string;
};

/** Shown before a key is sent over a connection the environment's security badge calls unencrypted. */
export function UnencryptedKeyNotice({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const environment = useEnvironment(environmentId);
  const prepared = usePreparedConnection(environmentId);
  if (environment === null) return null;
  const badge = connectionSecurityBadge({
    entry: environment.entry,
    connectedTarget: Option.getOrNull(prepared)?.target ?? null,
  });
  if (badge?.kind !== "unencrypted") return null;
  return (
    <p className="flex items-start gap-1.5 text-xs text-warning-foreground">
      <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
      <T>
        This connection is not encrypted. Others on the network could read the key while it is sent.
      </T>
    </p>
  );
}

/** Names the machine a key goes to when it isn't the one this app runs with, and an open route. */
export function SecretDestination({
  environmentId,
  sendsValue,
}: {
  readonly environmentId: EnvironmentId;
  /** False when only a secret provider reference is sent, which the server reads itself. */
  readonly sendsValue: boolean;
}) {
  const gt = useGT();
  const primary = usePrimaryEnvironmentId();
  const environment = useEnvironmentLabel(environmentId);
  return (
    <>
      {environmentId === primary || environment === null ? null : (
        <p className="text-xs text-muted-foreground">
          {gt("The key is saved on {environment}.", { environment })}
        </p>
      )}
      {sendsValue ? <UnencryptedKeyNotice environmentId={environmentId} /> : null}
    </>
  );
}

// The last characters help tell keys apart, but would give away most of a short secret.
const maskedValue = (value: string) =>
  value.length < 16 ? "•••• ••••" : `•••• •••• ${value.trimEnd().slice(-4)}`;

interface PastedSecretChipsProps {
  readonly environmentId: EnvironmentId;
  readonly items: readonly PastedKey[];
  readonly savedNames: readonly string[];
  readonly busy: boolean;
  readonly onRemove: (id: number) => void;
  readonly onPlain: (id: number) => void;
  readonly onRename: (id: number, name: string) => void;
  readonly onReplace: (id: number) => void;
}

export function PastedSecretChips(props: PastedSecretChipsProps) {
  const seen = new Set(props.savedNames);
  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap gap-1.5">
        {props.items.map((item) => {
          const duplicate = seen.has(item.name);
          seen.add(item.name);
          const Icon = duplicate ? TriangleAlertIcon : KeyRoundIcon;
          return (
            <Popover key={item.id}>
              <PopoverTrigger
                disabled={props.busy}
                render={
                  <Button
                    type="button"
                    size="xs"
                    variant={duplicate ? "warning-outline" : "outline"}
                  />
                }
              >
                <Icon aria-hidden className="text-warning-foreground" />
                <span dir="auto" className="max-w-[min(55vw,14rem)] truncate">
                  {item.name}
                </span>
                <ChevronDownIcon aria-hidden />
              </PopoverTrigger>
              <PopoverPopup
                side="top"
                align="start"
                width="md"
                padding="compact"
                aria-label={item.name}
              >
                <KeyDetails {...props} item={item} duplicate={duplicate} />
              </PopoverPopup>
            </Popover>
          );
        })}
      </div>
      <SecretDestination
        environmentId={props.environmentId}
        sendsValue={props.items.some((item) => item.reference === undefined)}
      />
    </div>
  );
}

function KeyDetails(props: PastedSecretChipsProps & { item: PastedKey; duplicate: boolean }) {
  const { item, duplicate, busy } = props;
  const gt = useGT();
  const messages = useMessages();
  const [revealed, setRevealed] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [name, setName] = useState(item.name);
  const trimmedName = name.trim();
  const canRename =
    trimmedName !== item.name &&
    pastedSecretNameProblem(trimmedName, [
      ...props.savedNames,
      ...props.items.map((key) => key.name),
    ]) === null;
  if (confirming)
    return (
      <div className="space-y-2 text-xs">
        <p>
          <T>The full key will appear in your draft and chat history if you send it.</T>
        </p>
        <div className="flex flex-wrap justify-end gap-1">
          <Button type="button" variant="ghost" size="xs" onClick={() => setConfirming(false)}>
            <T>Cancel</T>
          </Button>
          <Button
            type="button"
            disabled={busy}
            variant="destructive"
            size="xs"
            onClick={() => props.onPlain(item.id)}
          >
            <T>Paste as is</T>
          </Button>
        </div>
      </div>
    );
  return (
    <div className="space-y-2 text-xs">
      <div className="flex items-center gap-1">
        <Input
          size="compact"
          font="mono"
          aria-label={gt("Key name")}
          autoComplete="off"
          spellCheck={false}
          value={name}
          disabled={busy}
          onChange={(event) => setName(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.stopPropagation();
              if (canRename) props.onRename(item.id, trimmedName);
            }
          }}
        />
        {trimmedName !== item.name ? (
          <Button
            type="button"
            size="xs"
            disabled={!canRename || busy}
            onClick={() => props.onRename(item.id, trimmedName)}
          >
            <T>Rename</T>
          </Button>
        ) : null}
      </div>
      <div className="flex items-center justify-between gap-2">
        <code className="break-all whitespace-pre-wrap">
          {revealed ? item.value : maskedValue(item.value)}
        </code>
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={gt("Show {label}", { label: item.name })}
          aria-pressed={revealed}
          onClick={() => setRevealed(!revealed)}
        >
          {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
        </Button>
      </div>
      {duplicate ? (
        <div className="flex flex-wrap items-center justify-between gap-1 text-warning-foreground">
          <T>Duplicate key name</T>
          <Button
            type="button"
            size="xs"
            variant="warning-outline"
            disabled={busy}
            onClick={() => props.onReplace(item.id)}
          >
            <T>Replace existing</T>
          </Button>
        </div>
      ) : null}
      <p className="text-muted-foreground">
        {secretRequestPrivacyNote({ delivery: "file" }, messages)}
      </p>
      <div className="flex flex-wrap justify-between gap-1">
        <Button
          type="button"
          size="xs"
          variant="ghost-destructive"
          disabled={busy}
          onClick={() => props.onRemove(item.id)}
        >
          <T>Remove</T>
        </Button>
        <Button
          type="button"
          size="xs"
          variant="outline"
          disabled={busy}
          onClick={() => setConfirming(true)}
        >
          <T>Paste as is</T>
        </Button>
      </div>
    </div>
  );
}
