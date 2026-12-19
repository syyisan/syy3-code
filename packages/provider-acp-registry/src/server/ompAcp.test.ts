import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import { describe, expect, it } from "vite-plus/test";

import { extractOmpElicitationForm } from "./ompAcp.ts";

type ElicitationRequest = Parameters<NonNullable<AcpAdapterV2Flavor["extractElicitationForm"]>>[0];

const form = extractOmpElicitationForm({
  mode: "form",
  sessionId: "session-id",
  message: "Questions",
  requestedSchema: {
    type: "object",
    properties: {
      q0: {
        type: "string",
        title: "Use Postgres?",
        oneOf: [
          { const: "Yes", title: "Yes" },
          { const: "No", title: "No" },
        ],
      },
      q0__other: { type: "string", title: "Other (type your own)" },
    },
  },
} as ElicitationRequest);

describe("OMP ask dialog", () => {
  it("sends a chosen option and typed text to their own fields", () => {
    expect(form?.respond({ q0: "No" })).toEqual({ action: "accept", content: { q0: "No" } });
    expect(form?.respond({ q0: "Maybe" }, { q0: ["Maybe"] })).toEqual({
      action: "accept",
      content: { q0__other: "Maybe" },
    });
  });

  it("keeps typed text that spells an option as the Other answer when the client says so", () => {
    expect(form?.respond({ q0: "No" }, { q0: ["No"] })).toEqual({
      action: "accept",
      content: { q0__other: "No" },
    });
  });
});
