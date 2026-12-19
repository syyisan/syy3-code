import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import { describe, expect, it } from "vite-plus/test";

import { extractDroidElicitationForm } from "./droidAcp.ts";

type ElicitationRequest = Parameters<NonNullable<AcpAdapterV2Flavor["extractElicitationForm"]>>[0];

const form = extractDroidElicitationForm({
  mode: "form",
  sessionId: "session-id",
  message: "Questions",
  requestedSchema: {
    type: "object",
    properties: {
      question_1: {
        type: "string",
        title: "Database",
        description: "Which database?",
        oneOf: [
          { const: "option_1", title: "Postgres" },
          { const: "other", title: "Other" },
        ],
      },
      question_1_other: { type: "string" },
    },
    required: ["question_1"],
  },
} as ElicitationRequest);

describe("Droid question form", () => {
  it("sends a chosen option as the choice", () => {
    expect(form?.respond({ question_1: "option_1" })).toEqual({
      action: "accept",
      content: { question_1: "option_1" },
    });
  });

  it("sends typed text that spells an option id as the Other answer when the client says so", () => {
    expect(form?.respond({ question_1: "option_1" }, { question_1: ["option_1"] })).toEqual({
      action: "accept",
      content: { question_1: "other", question_1_other: "option_1" },
    });
  });
});
