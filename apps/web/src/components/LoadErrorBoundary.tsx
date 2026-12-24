import { useGT } from "gt-react";
import type { ReactNode } from "react";

import { RenderErrorBoundary } from "./RenderErrorBoundary";

/** Keeps a part of the page whose code failed to load from replacing the whole app with an error. */
export function LoadErrorBoundary(props: {
  readonly children: ReactNode;
  readonly resetKeys?: ReadonlyArray<unknown>;
}) {
  const gt = useGT();
  return (
    <RenderErrorBoundary
      {...(props.resetKeys ? { resetKeys: props.resetKeys } : {})}
      fallback={
        <p role="alert" className="p-3 text-sm text-muted-foreground">
          {gt("This part of the app could not be loaded. Reload the app to try again.")}
        </p>
      }
    >
      {props.children}
    </RenderErrorBoundary>
  );
}
