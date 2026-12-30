import {
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProviderUsageReadResult,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/ai";

import * as ProviderUsageService from "../../../provider/ProviderUsageService.ts";

const UsageReadTool = Tool.make("syy3_usage_read", {
  description: "Read cached provider quota remaining and reset times before delegating.",
  parameters: Schema.Struct({ environmentId: OrchestratorMcpEnvironmentTarget }),
  success: ProviderUsageReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [ProviderUsageService.ProviderUsageService],
})
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false);

export const UsageToolkit = Toolkit.make(UsageReadTool);
