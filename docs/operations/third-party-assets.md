# Third-party asset provenance

Internal provenance and permission records for retained non-npm assets in this repository.
User-facing third-party software notices live in [open-source-licenses.md](../user/open-source-licenses.md)
and the in-app license viewer generated from `third-party-licenses.config.json`.

## Provider icons

Provider icons are used solely as nominative brand marks to identify third-party coding agents and
model providers without implying endorsement. All trademarks remain the property of their respective
owners.

| Asset                         | Location                                                                            | Provenance / Permission                                                                            |
| ----------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| OpenAI (Codex)                | `apps/web/src/components/Icons.tsx`                                                 | OpenAI brand mark (nominative identification)                                                      |
| Claude (Anthropic)            | `apps/web/src/components/Icons.tsx`                                                 | Anthropic brand mark (nominative identification)                                                   |
| Cursor                        | `apps/web/src/components/Icons.tsx`, `packages/provider-cursor/src/client.ts`       | Anysphere Inc. brand mark (nominative identification)                                              |
| Antigravity                   | `apps/web/src/components/Icons.tsx`                                                 | Google Antigravity app mark (nominative identification)                                            |
| Kiro                          | `apps/web/src/components/Icons.tsx`, `packages/provider-kiro/src/client.ts`         | AWS Kiro brand mark (nominative identification)                                                    |
| Grok                          | `packages/provider-grok/src/client.ts`                                              | xAI Grok brand mark (nominative identification)                                                    |
| Muse Code                     | `packages/provider-muse/src/client.ts`                                              | Meta brand mark (nominative identification)                                                        |
| OpenCode                      | `packages/provider-opencode/src/client.ts`                                          | Anomaly / OpenCode brand mark (<https://github.com/anomalyco/opencode>, nominative identification) |
| ACP Registry                  | `apps/web/src/components/Icons.tsx`, `packages/provider-acp-registry/src/client.ts` | Agent Client Protocol Registry mark (nominative identification)                                    |
| Pi                            | `packages/provider-pi/src/client.ts`                                                | Pi agent glyph (nominative identification)                                                         |
| fx                            | `packages/provider-fx/src/client.ts`                                                | fx agent glyph (nominative identification)                                                         |
| LLM Gateway                   | `apps/web/src/components/Icons.tsx`                                                 | LLM Gateway brand asset (<https://llmgateway.io/brand>, nominative identification)                 |
| OpenRouter, Ollama, Anthropic | `apps/web/src/components/Icons.tsx`                                                 | Simple Icons (`CC0-1.0`, <https://simpleicons.org/>; trademarks belong to their respective owners) |
| NoName, OMP                   | `packages/provider-noname/src/client.ts`, `packages/provider-omp/src/client.ts`     | Original geometric glyphs created in this repository (`MIT`)                                       |

## Launch-video skill fonts (not shipped in releases)

The fonts under `.agents/skills/launch-video/assets/` are used only by the internal launch-video
authoring skill and are not included in desktop, web, or CLI distributions. The full SIL Open Font
License 1.1 text is stored alongside them at `.agents/skills/launch-video/assets/OFL.txt`.

- **Inter** (`inter.woff2`, version `4.001`): Copyright 2016 The Inter Project Authors
  (<https://github.com/rsms/inter>), licensed under `OFL-1.1`.
- **JetBrains Mono** (`jbmono.woff2`, version `2.211`): Copyright 2020 The JetBrains Mono Project
  Authors (<https://github.com/JetBrains/JetBrainsMono>), licensed under `OFL-1.1`.
