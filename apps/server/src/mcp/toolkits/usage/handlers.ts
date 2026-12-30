import * as Effect from "effect/Effect";

import * as ProviderUsageService from "../../../provider/ProviderUsageService.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { UsageToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(UsageToolkit, {
  syy3_usage_read: McpToolAccess.reads(() =>
    ProviderUsageService.ProviderUsageService.pipe(Effect.flatMap((usage) => usage.read())),
  ),
});
