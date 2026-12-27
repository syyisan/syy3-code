import type { ThreadHandoffAttachmentNotice } from "@t3tools/contracts";
import { useGT } from "gt-react";

export function HandoffAttachmentWarning({
  notice,
  legacySource,
}: {
  readonly notice: ThreadHandoffAttachmentNotice | undefined;
  readonly legacySource: boolean;
}) {
  const gt = useGT();
  if (notice === undefined && !legacySource) return null;
  const reason = (value: ThreadHandoffAttachmentNotice["omitted"][number]["reason"]) => {
    switch (value) {
      case "unsupported":
        return gt("The destination cannot receive attachments.");
      case "unavailable":
        return gt("The file is missing or unreadable.");
      case "limit":
        return gt("The file exceeds the move limits.");
    }
  };
  return (
    <div role="status" className="space-y-1 text-sm text-foreground">
      {notice === undefined ? (
        <p>{gt("Attachments stay here when moving from this version.")}</p>
      ) : (
        <>
          <p>
            {gt(
              "{count, plural, one {{count} attachment will stay here.} other {{count} attachments will stay here.}}",
              { count: notice.omitted.length },
            )}
          </p>
          <ul className="max-h-32 space-y-1 overflow-y-auto text-xs text-muted-foreground">
            {notice.omitted.map(({ id, name, reason: value }) => (
              <li key={id}>
                <bdi>{name}</bdi>
                {" · "}
                {reason(value)}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
