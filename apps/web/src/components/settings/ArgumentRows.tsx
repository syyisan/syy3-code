import {
  addsArgumentLines,
  type ArgumentRow,
  editArgumentRow,
  newArgumentRow,
} from "@t3tools/client-runtime/argument-rows";
import { T, useGT } from "gt-react";
import { PlusIcon, XIcon } from "lucide-react";
import { type ClipboardEvent, useId, useState } from "react";

import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Edits a command's arguments, one row each. */
export function ArgumentRows({
  rows,
  onChange,
}: {
  readonly rows: ReadonlyArray<ArgumentRow>;
  readonly onChange: (rows: ReadonlyArray<ArgumentRow>) => void;
}) {
  const gt = useGT();
  const titleId = useId();
  const [addedId, setAddedId] = useState<string | null>(null);
  const edit = (id: string, text: string) => {
    const next = editArgumentRow(rows, id, text);
    if (next.focus !== null) setAddedId(next.focus);
    onChange(next.rows);
  };
  // A one-line input would run pasted lines together.
  const paste = (id: string, event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData("text/plain");
    // A single line copied with its line break stays in its row.
    if (!addsArgumentLines("", pasted.replace(/^[\r\n]+|[\r\n]+$/g, ""))) return;
    event.preventDefault();
    const { value, selectionStart, selectionEnd } = event.currentTarget;
    const start = selectionStart ?? value.length;
    edit(id, value.slice(0, start) + pasted + value.slice(selectionEnd ?? start));
  };
  return (
    <div role="group" aria-labelledby={titleId} className="grid gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Label id={titleId} render={<span />} className="grow basis-0">
          <T>Arguments</T>
        </Label>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            const added = newArgumentRow();
            setAddedId(added.id);
            onChange([...rows, added]);
          }}
        >
          <PlusIcon aria-hidden />
          <T>Add argument</T>
        </Button>
      </div>
      {rows.map((row, index) => (
        <div key={row.id} className="flex min-w-0 items-center gap-1.5">
          <Input
            size="sm"
            font="mono"
            value={row.value}
            autoFocus={row.id === addedId}
            autoComplete="off"
            spellCheck={false}
            aria-label={gt("Argument {number}", { number: index + 1 })}
            onPaste={(event) => paste(row.id, event)}
            onChange={(event) => edit(row.id, event.target.value)}
          />
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-sm"
                variant="ghost-destructive"
                onClick={() => onChange(rows.filter(({ id }) => id !== row.id))}
                aria-label={gt("Remove argument {number}", { number: index + 1 })}
              >
                <XIcon aria-hidden />
              </Button>
            }
            label={gt("Remove argument")}
          />
        </div>
      ))}
      <p className="text-xs text-muted-foreground">
        <T>One per row, in order. Each is passed exactly as written, so leave out quotes.</T>
      </p>
    </div>
  );
}
