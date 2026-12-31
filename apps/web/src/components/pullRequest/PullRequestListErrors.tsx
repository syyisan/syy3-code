import { T } from "gt-react";
import { TriangleAlertIcon } from "lucide-react";

import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { type EnvironmentPullRequestError, pullRequestProjectKey } from "./pullRequestList.logic";

/** Names the repositories missing from a list that still has rows from others. */
export function PullRequestListErrors({
  errors,
  refreshing,
  onRetry,
}: {
  errors: ReadonlyArray<EnvironmentPullRequestError>;
  refreshing: boolean;
  onRetry: () => void;
}) {
  if (errors.length === 0) return null;
  return (
    <Alert variant="warning" size="compact" className="mb-2">
      <TriangleAlertIcon aria-hidden />
      <AlertTitle>
        <T>Some pull requests could not be loaded</T>
      </AlertTitle>
      <AlertDescription>
        <ul className="max-h-24 space-y-0.5 overflow-y-auto wrap-break-word">
          {errors.map((error) => (
            <li
              key={pullRequestProjectKey({
                id: error.projectId,
                environmentId: error.environmentId,
              })}
            >
              {error.message}
            </li>
          ))}
        </ul>
      </AlertDescription>
      <AlertAction>
        <Button size="xs" variant="outline" disabled={refreshing} onClick={onRetry}>
          <T>Retry</T>
        </Button>
      </AlertAction>
    </Alert>
  );
}
