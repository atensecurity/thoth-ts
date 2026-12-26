import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkEnforce } from "../enforcer-client.js";
import { withPromptRef } from "../index.js";
import { EnforcementMode } from "../models.js";

const base = {
  agentId: "trader",
  tenantId: "acme",
  userId: "alice",
  approvedScope: [],
  apiUrl: "https://enforce.example.test",
  environment: "prod",
  enforcement: EnforcementMode.BLOCK,
  apiKey: "test-key",
  stepUpTimeoutMinutes: 1,
  stepUpPollIntervalMs: 1,
  failOpen: false,
};
const PROMPT = "delete the patient table";
let bodies: Record<string, unknown>[] = [];

beforeEach(() => {
  bodies = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
    if (!init?.body) {
      return Response.json({ capabilities: { client_request_error: true } });
    }
    bodies.push(JSON.parse(String(init.body)));
    return Response.json({ decision: "ALLOW", reason: "ok" });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const check = (config = {}, args?: Record<string, unknown>, session = "s") =>
  checkEnforce({ ...base, ...config }, "read", session, [], args);

describe("withPromptRef", () => {
  it("sends the ID with calls inside it and not with others", async () => {
    await check();
    await withPromptRef("msg-1", async () => {
      await check();
      await withPromptRef("msg:2.b_c", () => check());
      await check();
    });
    await check();
    expect(bodies.map((b) => b.prompt_ref)).toEqual([
      undefined,
      "msg-1",
      "msg:2.b_c",
      "msg-1",
      undefined,
    ]);
  });

  it("keeps the ID of each concurrent request", async () => {
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        withPromptRef(`m-${i}`, async () => {
          await Promise.resolve();
          await check({}, undefined, `m-${i}`);
        }),
      ),
    );
    expect(bodies).toHaveLength(20);
    for (const body of bodies) expect(body.prompt_ref).toBe(body.session_id);
  });

  it.each(["", PROMPT, "a".repeat(129), "café", "id\n", null, 42])(
    "leaves out %j without logging it",
    async (ref) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const decision = await withPromptRef("outer", () =>
        withPromptRef(ref as string, () => check()),
      );
      expect(decision.decision).toBe("ALLOW");
      expect(bodies[0]).not.toHaveProperty("prompt_ref");
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(PROMPT);
    },
  );

  it("survives data handling", async () => {
    await withPromptRef("a".repeat(128), () =>
      check(
        { dataHandlingToolArguments: "drop", dataHandlingPrompts: "drop" },
        { path: "x" },
      ),
    );
    expect(bodies[0].prompt_ref).toBe("a".repeat(128));
  });

  it.each([{}, { dataHandlingPrompts: "drop" }])(
    "names the prompt of a request that could not be built (%j)",
    async (handling) => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      await withPromptRef("msg-1", () =>
        check(
          { enforcement: EnforcementMode.OBSERVE, ...handling },
          { x: Number.NaN },
        ),
      );
      expect(bodies).toHaveLength(1);
      expect(bodies[0]).toMatchObject({
        prompt_ref: "msg-1",
        client_request_error: "non_finite_number",
      });
    },
  );
});
