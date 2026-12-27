import { AuthProvidersManageScope, type EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T } from "gt-react";

import { useEnvironmentScope } from "../../state/session";
import { InlineButton } from "../ui/button";

/** Opens Settings → Tools, which lists the servers a thread started without and what to do. */
export function McpStartupAction({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const allowed = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  if (!allowed) return null;
  return (
    <InlineButton
      className="shrink-0"
      render={<Link to="/settings/tools" search={{ machine: environmentId }} />}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <T>Open settings</T>
    </InlineButton>
  );
}
