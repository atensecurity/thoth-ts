import { afterEach, describe, it, expect, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { checkEnforce } from "../enforcer-client.js";
import { EnforcementMode } from "../models.js";
function loadRefusalGolden() {
    const relativePath = "testdata/sdk/refusal_golden.json";
    let current = dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 10; i += 1) {
        const candidate = join(current, relativePath);
        if (existsSync(candidate)) {
            const parsed = JSON.parse(readFileSync(candidate, "utf-8"));
            return parsed.billing_refusal;
        }
        const parent = dirname(current);
        if (parent === current)
            break;
        current = parent;
    }
    throw new Error(`unable to locate ${relativePath}`);
}
function buildConfig(failOpen) {
    return {
        agentId: "agent_1",
        approvedScope: ["read:data"],
        tenantId: "tenant_1",
        userId: "system",
        enforcement: EnforcementMode.PROGRESSIVE,
        apiKey: "thoth_test_key",
        apiUrl: "https://enforce.trantor.atensecurity.com",
        stepUpTimeoutMinutes: 1,
        stepUpPollIntervalMs: 1,
        environment: "prod",
        failOpen,
    };
}
const golden = loadRefusalGolden();
describe("refusal answers match the shared contract", () => {
    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });
    for (const failOpen of [true, false]) {
        for (const c of golden.cases) {
            it(`${c.name} (fail-open ${failOpen ? "on" : "off"})`, async () => {
                vi.spyOn(console, "error").mockImplementation(() => { });
                vi.spyOn(console, "warn").mockImplementation(() => { });
                vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
                    ok: false,
                    status: c.status,
                    text: () => Promise.resolve(c.body),
                    json: () => Promise.resolve(JSON.parse(c.body)),
                }));
                const decision = await checkEnforce(buildConfig(failOpen), "read:data", "sess_1", ["read:data"]);
                expect(decision.decision).toBe(c.expect.decision);
                expect(decision.reason).toBe(c.expect.reason);
                expect(decision.decisionReasonCode ?? null).toBe(c.expect.decision_reason_code);
            });
        }
    }
    it("logs a billing reason once, not once per tool call", async () => {
        const error = vi.spyOn(console, "error").mockImplementation(() => { });
        const body = JSON.stringify({
            error: { type: "billing_error", code: "logged_once_probe", message: "m" },
        });
        vi.stubGlobal("fetch", vi.fn().mockImplementation(() => Promise.resolve({
            ok: false,
            status: 402,
            text: () => Promise.resolve(body),
        })));
        for (let i = 0; i < 3; i += 1) {
            await checkEnforce(buildConfig(false), "read:data", "sess_1", [
                "read:data",
            ]);
        }
        const billingLogs = error.mock.calls.filter((args) => args[0] === "thoth: %s" && args[1] === "m");
        expect(billingLogs).toHaveLength(1);
    });
    it("names the default message and code the contract names", () => {
        const source = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "enforcer-client.ts"), "utf-8");
        expect(source).toContain(golden.default_message);
        expect(source).toContain(`"${golden.default_code}"`);
    });
});
//# sourceMappingURL=refusal-golden.test.js.map