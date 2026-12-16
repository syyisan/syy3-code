import { createFileRoute } from "@tanstack/react-router";
import { Syy3codeSettingsPanel } from "../components/settings/Syy3codeSettingsPanel";

export const Route = createFileRoute("/_chat/settings/syy3code")({
  component: Syy3codeSettingsPanel,
});
