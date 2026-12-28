import {
  configuredSecretSources,
  detectPastedSecret,
  pastedSecretAssignment,
  pastedSecretNameProblem,
  secretRequestPrivacyNote,
  secretRequestReference,
  type PastedSecretSource,
  type SecretRequestSource,
} from "@t3tools/client-runtime/secret-request";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import {
  AuthProvidersManageScope,
  SECRET_VALUE_MAX_LENGTH,
  type EnvironmentId,
  type SecretProviderId,
  type ServerSettings,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages } from "gt-react";
import { useId, useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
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
import { Textarea } from "../ui/textarea";
import { SecretSourceSelect } from "../settings/SecretSourceInput";
import { SecretDestination } from "./PastedSecretChips";

const EXAMPLE_KEY_NAME = "API_KEY";
const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
const EMPTY_SECRET_PROVIDERS: ServerSettings["secretProviders"] = {};

function usePastedSecretSources(environmentId: EnvironmentId) {
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const supportsReferences = useAtomValue(
    configAtom,
    (config) =>
      hasFeatureFlag(config, "secretProviders") && config?.pastedSecretReferences === true,
  );
  const secretProviders = useAtomValue(
    configAtom,
    (config) => config?.settings.secretProviders ?? EMPTY_SECRET_PROVIDERS,
  );
  const messages = useMessages();
  // The server reads a reference only for this scope; without it the dialog is typed.
  const canUseReferences = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return canUseReferences && supportsReferences
    ? configuredSecretSources(secretProviders, messages)
    : NO_SOURCES;
}

/** Adds a key to the message on purpose, typed or read from a secret provider. */
export function AddSecretDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly takenNames: readonly string[];
  readonly onAdd: (name: string, secret: PastedSecretSource) => void;
  readonly close: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const formId = useId();
  const sources = usePastedSecretSources(props.environmentId);
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const [value, setValue] = useState("");
  const [reference, setReference] = useState("");
  const [referenceError, setReferenceError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [nameEdited, setNameEdited] = useState(false);
  const assignment = pastedSecretAssignment(value);
  const [valueOnly, setValueOnly] = useState<boolean | null>(null);
  const savesValueOnly = assignment !== null && (valueOnly ?? assignment.likely);
  // A value of several lines, such as a PEM key, keeps its edges.
  const savedValue = savesValueOnly
    ? assignment.value
    : /[\r\n]/.test(value.trim())
      ? value
      : value.trim();
  const tooLong = savedValue.length > SECRET_VALUE_MAX_LENGTH;
  const trimmedName = name.trim();
  const problem =
    trimmedName === "" ? null : pastedSecretNameProblem(trimmedName, props.takenNames);
  const canAdd =
    (source === null ? savedValue.trim() !== "" && !tooLong : reference.trim() !== "") &&
    trimmedName !== "" &&
    problem === null;
  const submit = () => {
    if (!canAdd) return;
    if (source === null) {
      props.onAdd(trimmedName, { value: savedValue });
    } else {
      const parsed = secretRequestReference(source, reference);
      if (parsed === undefined) {
        setReferenceError(source.invalidReferenceMessage);
        return;
      }
      props.onAdd(trimmedName, { reference: parsed });
    }
    props.close();
  };
  return (
    <Dialog open onOpenChange={(open) => !open && props.close()}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>Add a secret</T>
          </DialogTitle>
          <DialogDescription>
            {secretRequestPrivacyNote({ delivery: "file" }, messages)}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-value`}>
                <T>Value</T>
              </Label>
              <div className="flex min-w-0 items-center gap-1.5">
                {sources.length > 0 ? (
                  <SecretSourceSelect
                    value={source?.id ?? null}
                    sources={sources}
                    label={gt("Value", { $context: "noun, the secret's value" })}
                    onValueChange={(next) => {
                      setSourceId(next);
                      setReferenceError(null);
                    }}
                  />
                ) : null}
                <div className="min-w-0 flex-1">
                  {source === null ? (
                    <Textarea
                      id={`${formId}-value`}
                      autoFocus
                      masked
                      rows={1}
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      data-1p-ignore
                      data-lpignore="true"
                      data-bwignore
                      placeholder={gt("Paste the secret")}
                      value={value}
                      aria-invalid={tooLong || undefined}
                      onChange={(event) => {
                        const next = event.currentTarget.value;
                        setValue(next);
                        setValueOnly(null);
                        const typed = pastedSecretAssignment(next);
                        if (!nameEdited)
                          setName(
                            detectPastedSecret(next)?.name ?? (typed?.likely ? typed.name : ""),
                          );
                      }}
                    />
                  ) : (
                    <Input
                      key={source.id}
                      id={`${formId}-value`}
                      autoFocus
                      font="mono"
                      autoComplete="off"
                      autoCorrect="off"
                      autoCapitalize="off"
                      spellCheck={false}
                      placeholder={source.referencePlaceholder}
                      value={reference}
                      aria-invalid={referenceError !== null || undefined}
                      onChange={(event) => {
                        setReference(event.currentTarget.value);
                        setReferenceError(null);
                      }}
                    />
                  )}
                </div>
              </div>
              {source === null && tooLong ? (
                <p role="alert" className="text-sm text-destructive">
                  {gt("This secret has {length} characters. The limit is {limit}.", {
                    length: savedValue.length,
                    limit: SECRET_VALUE_MAX_LENGTH,
                  })}
                </p>
              ) : null}
              {source === null && assignment !== null ? (
                <Label>
                  <Checkbox
                    checked={savesValueOnly}
                    onCheckedChange={(checked) => setValueOnly(checked === true)}
                  />
                  {gt("Save only the part after {name}=", { name: assignment.name })}
                </Label>
              ) : null}
              {referenceError !== null ? (
                <p role="alert" className="text-sm text-destructive">
                  {referenceError}
                </p>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor={`${formId}-name`}>
                <T>Name</T>
              </Label>
              <Input
                id={`${formId}-name`}
                font="mono"
                placeholder={EXAMPLE_KEY_NAME}
                autoComplete="off"
                spellCheck={false}
                value={name}
                onChange={(event) => {
                  setName(event.currentTarget.value);
                  setNameEdited(true);
                }}
              />
              {problem === "taken" ? (
                <p className="text-sm text-warning-foreground">
                  <T>This message already has a key with that name.</T>
                </p>
              ) : problem === "invalid" ? (
                <p className="text-sm text-muted-foreground">
                  <T>Use letters, digits and underscores, starting with a letter or underscore.</T>
                </p>
              ) : null}
            </div>
            <SecretDestination environmentId={props.environmentId} sendsValue={source === null} />
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={props.close}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form={formId} disabled={!canAdd}>
            <T>Add to message</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
