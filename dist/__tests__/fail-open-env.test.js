import { afterEach, describe, expect, it, vi } from "vitest";
import { ThothPolicyViolation } from "../models.js";
// fail-open is a code-only setting: THOTH_FAIL_OPEN is not read in either direction.
class FakeAgent {
    constructor() {
        this.tools = [{ name: "read:data", run: (..._args) => "result" }];
    }
}
const config = {
    agentId: "test",
    approvedScope: ["read:data"],
    tenantId: "trantor",
    apiUrl: "https://enforce.trantor.atensecurity.com",
};
function stubEnforce(status) {
    vi.stubGlobal("fetch", vi
        .fn()
        .mockImplementation((url) => Promise.resolve(String(url).endsWith("/v1/enforce")
        ? { ok: false, status }
        : { ok: true, json: () => Promise.resolve({}) })));
}
async function freshInstrument() {
    vi.resetModules();
    return (await import("../instrumentor.js")).instrument;
}
describe("THOTH_FAIL_OPEN is not honoured", () => {
    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });
    it.each(["true", "1", "yes", "on"])("THOTH_FAIL_OPEN=%s does not turn fail-open on, and warns once", async (value) => {
        vi.stubEnv("THOTH_FAIL_OPEN", value);
        vi.stubEnv("THOTH_TOOL_INVENTORY", "off");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => { });
        vi.spyOn(console, "error").mockImplementation(() => { });
        stubEnforce(503);
        const instrument = await freshInstrument();
        const agent = instrument(new FakeAgent(), config);
        instrument(new FakeAgent(), config);
        await expect(agent.tools[0].run("arg")).rejects.toMatchObject({
            name: new ThothPolicyViolation("read:data", "x").name,
            reason: "enforcer unavailable (status=503)",
        });
        const notices = warn.mock.calls.filter((call) => String(call[0]).includes("THOTH_FAIL_OPEN"));
        expect(notices).toHaveLength(1);
        expect(String(notices[0][0])).toContain("no longer honoured");
    });
    it("THOTH_FAIL_OPEN=false does not turn off failOpen set in code", async () => {
        vi.stubEnv("THOTH_FAIL_OPEN", "false");
        vi.stubEnv("THOTH_TOOL_INVENTORY", "off");
        vi.spyOn(console, "warn").mockImplementation(() => { });
        stubEnforce(503);
        const instrument = await freshInstrument();
        const agent = instrument(new FakeAgent(), { ...config, failOpen: true });
        await expect(agent.tools[0].run("arg")).resolves.toBe("result");
    });
    it("a 429 blocks with failOpen set in code", async () => {
        vi.stubEnv("THOTH_TOOL_INVENTORY", "off");
        vi.spyOn(console, "error").mockImplementation(() => { });
        stubEnforce(429);
        const instrument = await freshInstrument();
        const agent = instrument(new FakeAgent(), { ...config, failOpen: true });
        await expect(agent.tools[0].run("arg")).rejects.toMatchObject({
            reason: "enforcer rate limited (status=429)",
        });
    });
    it("does not warn when the variable is unset", async () => {
        vi.stubEnv("THOTH_FAIL_OPEN", "");
        vi.stubEnv("THOTH_TOOL_INVENTORY", "off");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => { });
        stubEnforce(200);
        const instrument = await freshInstrument();
        instrument(new FakeAgent(), config);
        expect(warn.mock.calls.filter((call) => String(call[0]).includes("THOTH_FAIL_OPEN"))).toHaveLength(0);
    });
});
//# sourceMappingURL=fail-open-env.test.js.map