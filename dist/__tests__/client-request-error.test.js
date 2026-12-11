import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FLAGGED_IDENTIFIER_FIELDS, MAX_REQUEST_BYTES, checkEnforce, resetClientRequestErrorCapability, } from "../enforcer-client.js";
import { instrument } from "../instrumentor.js";
import { EnforcementMode } from "../models.js";
const apiUrl = "https://enforce.example.test";
const CANARY = "canary-secret-value-9f3a";
class FakeTool {
    constructor() {
        this.name = "read:data";
        this.calls = [];
    }
    run(...args) {
        this.calls.push(args);
        return "result";
    }
}
class FakeAgent {
    constructor() {
        this.tools = [new FakeTool()];
    }
}
const supportedAnswer = reply(200, {
    status: "ok",
    capabilities: { client_request_error: true },
});
function reply(status, body) {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(JSON.stringify(body)),
    };
}
// v1: what GET /v1/capabilities answers (default: an older enforcer, 404); health: what
// GET /health answers; enforce: what POST /v1/enforce answers.
function fakeServer(opts = {}) {
    const supported = reply(200, {
        status: "ok",
        capabilities: { client_request_error: true },
    });
    const route = (url) => {
        if (url.endsWith("/v1/capabilities")) {
            const v = opts.v1 ?? reply(404, { error: "not found" });
            if (v instanceof Error)
                return Promise.reject(v);
            return Promise.resolve(v);
        }
        if (url.endsWith("/health")) {
            const h = opts.health ?? supported;
            if (h instanceof Error)
                return Promise.reject(h);
            return Promise.resolve(h);
        }
        if (url.endsWith("/v1/enforce")) {
            const e = opts.enforce ?? reply(200, { decision: "ALLOW" });
            if (e instanceof Error)
                return Promise.reject(e);
            return Promise.resolve(e);
        }
        return Promise.resolve(reply(200, { decision: "ALLOW" }));
    };
    const fetchMock = vi.fn((url, init) => route(String(url), init));
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
}
function enforcePosts(fetchMock) {
    return fetchMock.mock.calls
        .filter(([u]) => String(u).endsWith("/v1/enforce"))
        .map(([, init]) => JSON.parse(String(init.body)));
}
function capabilityGets(fetchMock) {
    return fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/v1/capabilities"));
}
function healthGets(fetchMock) {
    return fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/health"));
}
async function governed(enforcement, fetchMock, extra = {}) {
    const agent = new FakeAgent();
    instrument(agent, {
        agentId: "agent_1",
        tenantId: "tenant_1",
        approvedScope: ["read:data"],
        apiUrl,
        apiKey: "key_1",
        enforcement,
        ...extra,
    });
    // instrument() posts the tool inventory and an LLM event itself.
    await new Promise((r) => setTimeout(r, 20));
    fetchMock.mockClear();
    return agent;
}
// The observe label still sends the argument-free record, but the call is blocked:
// the client's mode no longer changes what the SDK does.
async function runBlocked(agent, ...args) {
    await expect(agent.tools[0].run(...args)).rejects.toMatchObject({
        reason: "request could not be built",
    });
}
function deepWith(leaf, depth) {
    let node = { leaf };
    for (let i = 0; i < depth; i += 1)
        node = { next: node };
    return node;
}
describe("a client labelled observe records a request the SDK cannot build, and the call is blocked", () => {
    beforeEach(() => {
        resetClientRequestErrorCapability();
        vi.spyOn(console, "error").mockImplementation(() => { });
        vi.spyOn(console, "warn").mockImplementation(() => { });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    it.each([
        ["NaN", () => ({ amount: Number.NaN, note: CANARY }), "non_finite_number"],
        ["Infinity", () => ({ amount: Infinity }), "non_finite_number"],
        ["NaN at depth 100", () => deepWith(Number.NaN, 100), "non_finite_number"],
        ["an invalid Date", () => ({ when: new Date("nope") }), "invalid_date"],
    ])("sends one flagged request for %s and the call is blocked", async (_n, build, kind) => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, build());
        expect(agent.tools[0].calls).toHaveLength(0);
        const posts = enforcePosts(fetchMock);
        expect(posts).toHaveLength(1);
        const body = posts[0];
        expect(body.client_request_error).toBe(kind);
        expect(body).not.toHaveProperty("tool_args");
        expect(body).not.toHaveProperty("toolArgs");
        expect(body).not.toHaveProperty("client_findings");
        expect(body).not.toHaveProperty("data_handling");
        expect(body.agent_id).toBe("agent_1");
        expect(body.tool_name).toBe("read:data");
        expect(typeof body.session_id).toBe("string");
        expect(typeof body.enforcement_trace_id).toBe("string");
        expect(typeof body.action_attestation_id).toBe("string");
        expect(body.enforcement_mode).toBe("observe");
        expect(JSON.stringify(posts)).not.toContain(CANARY);
        expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(CANARY);
        // The health probe carries no call data.
        const probe = healthGets(fetchMock)[0];
        expect(probe[1].method).toBe("GET");
        expect(probe[1].body).toBeUndefined();
        const v1probe = capabilityGets(fetchMock)[0];
        expect(v1probe[1].method).toBe("GET");
        expect(v1probe[1].body).toBeUndefined();
    });
    it("uses a new action_attestation_id per call and a stable trace id", async () => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { a: Number.NaN });
        await runBlocked(agent, { a: Number.NaN });
        const [one, two] = enforcePosts(fetchMock);
        expect(one.action_attestation_id).not.toBe(two.action_attestation_id);
        expect(one.enforcement_trace_id).toBe(two.enforcement_trace_id);
    });
    it("sends nothing in enforce mode and still blocks", async () => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.PROGRESSIVE, fetchMock);
        await expect(agent.tools[0].run({ a: Number.NaN })).rejects.toMatchObject({
            reason: "request could not be built",
        });
        expect(agent.tools[0].calls).toHaveLength(0);
        expect(fetchMock).not.toHaveBeenCalled();
    });
    it.each([
        ["no capabilities key", reply(200, { status: "ok" })],
        [
            "capability false",
            reply(200, { capabilities: { client_request_error: false } }),
        ],
        ["non-2xx", reply(503, { capabilities: { client_request_error: true } })],
        ["a network error", new Error("boom")],
        [
            "a body that is not JSON",
            {
                ok: true,
                status: 200,
                json: () => Promise.reject(new SyntaxError("x")),
            },
        ],
    ])("treats %s as unsupported: nothing is sent, the call is blocked, one log", async (_n, health) => {
        const fetchMock = fakeServer({ health });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { a: Number.NaN });
        await runBlocked(agent, { a: Number.NaN });
        expect(agent.tools[0].calls).toHaveLength(0);
        expect(enforcePosts(fetchMock)).toHaveLength(0);
        const unsupportedLogs = vi
            .mocked(console.warn)
            .mock.calls.filter((c) => JSON.stringify(c).includes("client_request_error"));
        expect(unsupportedLogs).toHaveLength(1);
    });
    it("reads the capability once and caches it for about ten minutes", async () => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        let now = Date.now();
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        await runBlocked(agent, { a: Number.NaN });
        await runBlocked(agent, { a: Number.NaN });
        expect(healthGets(fetchMock)).toHaveLength(1);
        expect(capabilityGets(fetchMock)).toHaveLength(1);
        now += 5 * 60 * 1000;
        await runBlocked(agent, { a: Number.NaN });
        expect(healthGets(fetchMock)).toHaveLength(1);
        now += 6 * 60 * 1000;
        await runBlocked(agent, { a: Number.NaN });
        expect(healthGets(fetchMock)).toHaveLength(2);
        expect(capabilityGets(fetchMock)).toHaveLength(2);
        expect(enforcePosts(fetchMock)).toHaveLength(4);
        clock.mockRestore();
    });
    it("does not read /health for a healthy call", async () => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await agent.tools[0].run({ a: 1 });
        expect(healthGets(fetchMock)).toHaveLength(0);
        expect(capabilityGets(fetchMock)).toHaveLength(0);
    });
    it.each([
        ["a rejected request", new Error("down")],
        ["a 500", reply(500, {})],
        [
            "an unreadable reply",
            {
                ok: true,
                status: 200,
                json: () => Promise.reject(new SyntaxError("x")),
            },
        ],
        ["a BLOCK reply", reply(200, { decision: "BLOCK", reason: "x" })],
    ])("ignores the reply and swallows failure of the flagged request: %s", async (_n, enforce) => {
        const fetchMock = fakeServer({ enforce });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { a: Number.NaN });
        expect(agent.tools[0].calls).toHaveLength(0);
        expect(enforcePosts(fetchMock)).toHaveLength(1);
    });
    it("gives the flagged request and the probe a short timeout signal", async () => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { a: Number.NaN });
        const ours = fetchMock.mock.calls.filter(([u]) => String(u).endsWith("/v1/capabilities") ||
            String(u).endsWith("/health") ||
            String(u).endsWith("/v1/enforce"));
        expect(ours).toHaveLength(3);
        for (const [, init] of ours) {
            expect(init.signal).toBeInstanceOf(AbortSignal);
        }
    });
    it("does not hang the call when the flagged request never answers", async () => {
        const fetchMock = vi.fn((url, init) => {
            if (String(url).endsWith("/v1/capabilities")) {
                return Promise.resolve(reply(404, {}));
            }
            if (String(url).endsWith("/health")) {
                return Promise.resolve(reply(200, { capabilities: { client_request_error: true } }));
            }
            if (!String(url).endsWith("/v1/enforce")) {
                return Promise.resolve(reply(200, { decision: "ALLOW" }));
            }
            return new Promise((_res, rej) => {
                init?.signal?.addEventListener("abort", () => rej(new Error("abort")));
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        const started = Date.now();
        await runBlocked(agent, { a: Number.NaN });
        expect(Date.now() - started).toBeLessThan(4000);
        expect(agent.tools[0].calls).toHaveLength(0);
    }, 8000);
});
describe("checkEnforce in observe mode, the other unbuildable cases", () => {
    function config(overrides = {}) {
        return {
            agentId: "agent_1",
            approvedScope: ["read:data"],
            tenantId: "tenant_1",
            userId: "system",
            enforcement: EnforcementMode.OBSERVE,
            apiKey: "key_1",
            apiUrl,
            stepUpTimeoutMinutes: 1,
            stepUpPollIntervalMs: 1,
            environment: "prod",
            failOpen: false,
            ...overrides,
        };
    }
    beforeEach(() => {
        resetClientRequestErrorCapability();
        vi.spyOn(console, "error").mockImplementation(() => { });
        vi.spyOn(console, "warn").mockImplementation(() => { });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    it("flags a request over the limit as too_large without the arguments", async () => {
        const fetchMock = fakeServer();
        const big = "x".repeat(MAX_REQUEST_BYTES + 10);
        const decision = await checkEnforce(config(), "read:data", "sess_1", ["read:data"], { blob: big }, "trace_1", "att_1");
        expect(decision.reason).toContain("enforcer_request_too_large");
        const posts = enforcePosts(fetchMock);
        expect(posts).toHaveLength(1);
        expect(posts[0].client_request_error).toBe("too_large");
        expect(posts[0]).not.toHaveProperty("tool_args");
        expect(posts[0].enforcement_trace_id).toBe("trace_1");
        expect(posts[0].action_attestation_id).toBe("att_1");
        expect(JSON.stringify(posts)).not.toContain("xxxxxxxx");
    });
    it("sends nothing when the culprit is outside the arguments", async () => {
        const fetchMock = fakeServer();
        await checkEnforce(config({ policyContext: "y".repeat(MAX_REQUEST_BYTES + 10) }), "read:data", "sess_1", ["read:data"], { a: 1 });
        expect(enforcePosts(fetchMock)).toHaveLength(0);
    });
    it("flags a non-finite number passed straight to checkEnforce", async () => {
        const fetchMock = fakeServer();
        const decision = await checkEnforce(config(), "read:data", "sess_1", ["read:data"], { a: Number.NaN }, "trace_1", "att_1");
        expect(decision.reason).toBe("request could not be built");
        const posts = enforcePosts(fetchMock);
        expect(posts).toHaveLength(1);
        expect(posts[0].client_request_error).toBe("non_finite_number");
        expect(posts[0]).not.toHaveProperty("tool_args");
    });
    it("sends nothing in enforce mode", async () => {
        const fetchMock = fakeServer();
        const decision = await checkEnforce(config({ enforcement: EnforcementMode.PROGRESSIVE }), "read:data", "sess_1", ["read:data"], { a: Number.NaN });
        expect(decision.decision).toBe("BLOCK");
        expect(fetchMock).not.toHaveBeenCalled();
    });
});
describe("the flagged request and the workspace's data handling", () => {
    const context = {
        sessionIntent: "intent-text-SENTINEL",
        purpose: "purpose-text-SENTINEL",
        taskContext: "task-text-SENTINEL",
        dataClassification: "internal",
    };
    beforeEach(() => {
        resetClientRequestErrorCapability();
        vi.spyOn(console, "error").mockImplementation(() => { });
        vi.spyOn(console, "warn").mockImplementation(() => { });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    it("keeps the configured context when data handling is not configured", async () => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock, context);
        await runBlocked(agent, { amount: Number.NaN });
        const [body] = enforcePosts(fetchMock);
        expect(body.session_intent).toBe(context.sessionIntent);
        expect(body.purpose).toBe(context.purpose);
        expect(body.task_context).toBe(context.taskContext);
    });
    it.each([
        ["tool arguments", { dataHandlingToolArguments: "hash" }],
        ["prompts", { dataHandlingPrompts: "drop" }],
    ])("sends identifiers only when data handling is configured for %s", async (_name, handling) => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock, {
            ...context,
            ...handling,
        });
        await runBlocked(agent, { amount: Number.NaN });
        const [body] = enforcePosts(fetchMock);
        expect(body.client_request_error).toBe("non_finite_number");
        for (const field of [
            "session_intent",
            "purpose",
            "task_context",
            "metadata",
            "tool_args",
            "data_handling",
        ]) {
            expect(body).not.toHaveProperty(field);
        }
        expect(JSON.stringify(body)).not.toContain("SENTINEL");
        expect(body.agent_id).toBe("agent_1");
        expect(body.tool_name).toBe("read:data");
        expect(body.data_classification).toBe("internal");
    });
    it.each([
        ["unset", {}, true],
        ["prompts", { dataHandlingPrompts: "drop" }, false],
        ["tool arguments", { dataHandlingToolArguments: "hash" }, false],
    ])("the identity binding carries the caller's own keys only when data handling is %s", async (_name, handling, keepsCallerKeys) => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock, {
            userId: "user_1",
            identityBinding: {
                agent_id: "agent_1",
                tenant_id: "tenant_1",
                note: "binding-text-SENTINEL",
            },
            ...handling,
        });
        await runBlocked(agent, { amount: Number.NaN });
        const [body] = enforcePosts(fetchMock);
        expect(body.client_request_error).toBe("non_finite_number");
        if (keepsCallerKeys) {
            expect(body.identity_binding.note).toBe("binding-text-SENTINEL");
        }
        else {
            expect(Object.keys(body.identity_binding).sort()).toEqual([
                "agent_id",
                "tenant_id",
                "user_id",
            ]);
            expect(JSON.stringify(body)).not.toContain("SENTINEL");
        }
    });
    it("sends only allowlisted fields when data handling is configured", async () => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock, {
            ...context,
            dataHandlingPrompts: "drop",
        });
        await runBlocked(agent, { amount: Number.NaN });
        const [body] = enforcePosts(fetchMock);
        for (const key of Object.keys(body)) {
            expect(FLAGGED_IDENTIFIER_FIELDS.has(key)).toBe(true);
        }
    });
});
describe("the capability probe", () => {
    beforeEach(() => {
        resetClientRequestErrorCapability();
        vi.spyOn(console, "error").mockImplementation(() => { });
        vi.spyOn(console, "warn").mockImplementation(() => { });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    it("sends no credential to either probe and refuses redirects", async () => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { amount: Number.NaN });
        const [v1url, v1init] = capabilityGets(fetchMock)[0];
        const [url, init] = healthGets(fetchMock)[0];
        expect(String(v1url)).toMatch(/\/v1\/capabilities$/);
        expect(String(url)).toMatch(/\/health$/);
        for (const i of [v1init, init]) {
            const headers = JSON.stringify(i.headers ?? {}).toLowerCase();
            expect(headers).not.toContain("key_1");
            expect(headers).not.toContain("authorization");
            expect(i.redirect).toBe("error");
            expect(i.signal).toBeInstanceOf(AbortSignal);
        }
    });
    it("treats an oversized /health body as unsupported and sends nothing", async () => {
        const fetchMock = fakeServer({
            health: reply(200, {
                capabilities: { client_request_error: true },
                pad: "x".repeat(70000),
            }),
        });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { amount: Number.NaN });
        expect(agent.tools[0].calls).toHaveLength(0);
        expect(enforcePosts(fetchMock)).toHaveLength(0);
    });
    it("shares one probe between concurrent unbuildable calls", async () => {
        const fetchMock = fakeServer();
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await Promise.all([
            runBlocked(agent, { amount: Number.NaN }),
            runBlocked(agent, { amount: Infinity }),
            runBlocked(agent, { when: new Date("nope") }),
        ]);
        expect(capabilityGets(fetchMock)).toHaveLength(1);
        expect(healthGets(fetchMock)).toHaveLength(1);
        expect(enforcePosts(fetchMock)).toHaveLength(3);
    });
    it("shares one probe when /v1/capabilities answers", async () => {
        const fetchMock = fakeServer({ v1: supportedAnswer });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await Promise.all([
            runBlocked(agent, { amount: Number.NaN }),
            runBlocked(agent, { amount: Infinity }),
            runBlocked(agent, { when: new Date("nope") }),
        ]);
        expect(capabilityGets(fetchMock)).toHaveLength(1);
        expect(healthGets(fetchMock)).toHaveLength(0);
        expect(enforcePosts(fetchMock)).toHaveLength(3);
    });
});
describe("the capability is read from /v1/capabilities, then /health", () => {
    beforeEach(() => {
        resetClientRequestErrorCapability();
        vi.spyOn(console, "error").mockImplementation(() => { });
        vi.spyOn(console, "warn").mockImplementation(() => { });
    });
    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllGlobals();
    });
    const unsupportedLogs = () => vi
        .mocked(console.warn)
        .mock.calls.filter((c) => JSON.stringify(c).includes("client_request_error"));
    it("one GET and the flagged request when /v1/capabilities says supported", async () => {
        const fetchMock = fakeServer({
            v1: supportedAnswer,
            health: reply(200, { status: "ok" }),
        });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { a: Number.NaN });
        expect(capabilityGets(fetchMock)).toHaveLength(1);
        expect(healthGets(fetchMock)).toHaveLength(0);
        expect(enforcePosts(fetchMock)).toHaveLength(1);
        expect(unsupportedLogs()).toHaveLength(0);
    });
    it("falls back to /health after a 404 and sends when it says supported", async () => {
        const fetchMock = fakeServer({ health: supportedAnswer });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { a: Number.NaN });
        expect(capabilityGets(fetchMock)).toHaveLength(1);
        expect(healthGets(fetchMock)).toHaveLength(1);
        expect(enforcePosts(fetchMock)).toHaveLength(1);
    });
    it("falls back to /health when /v1/capabilities says unsupported", async () => {
        const fetchMock = fakeServer({
            v1: reply(200, { capabilities: { client_request_error: false } }),
            health: supportedAnswer,
        });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { a: Number.NaN });
        expect(capabilityGets(fetchMock)).toHaveLength(1);
        expect(healthGets(fetchMock)).toHaveLength(1);
        expect(enforcePosts(fetchMock)).toHaveLength(1);
    });
    it.each([
        ["a network error", new Error("boom")],
        ["a 503", reply(503, { capabilities: { client_request_error: true } })],
        [
            "an oversized body",
            reply(200, {
                capabilities: { client_request_error: true },
                pad: "x".repeat(70000),
            }),
        ],
    ])("falls back to /health when /v1/capabilities gives %s", async (_n, v1) => {
        const fetchMock = fakeServer({ v1, health: supportedAnswer });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { a: Number.NaN });
        expect(healthGets(fetchMock)).toHaveLength(1);
        expect(enforcePosts(fetchMock)).toHaveLength(1);
    });
    it("sends nothing and warns once when neither supports it", async () => {
        const fetchMock = fakeServer({
            health: reply(200, { status: "ok" }),
        });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        await runBlocked(agent, { a: Number.NaN });
        await runBlocked(agent, { a: Number.NaN });
        expect(capabilityGets(fetchMock)).toHaveLength(1);
        expect(healthGets(fetchMock)).toHaveLength(1);
        expect(enforcePosts(fetchMock)).toHaveLength(0);
        expect(agent.tools[0].calls).toHaveLength(0);
        expect(unsupportedLogs()).toHaveLength(1);
    });
    it("caches the final outcome: a clean /health after a failed /v1 is kept ten minutes", async () => {
        const fetchMock = fakeServer({
            v1: reply(503, {}),
            health: reply(200, { status: "ok" }),
        });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        let now = Date.now();
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        await runBlocked(agent, { a: Number.NaN });
        now += 5 * 60 * 1000;
        await runBlocked(agent, { a: Number.NaN });
        expect(capabilityGets(fetchMock)).toHaveLength(1);
        expect(healthGets(fetchMock)).toHaveLength(1);
        clock.mockRestore();
    });
    it("caches an error for sixty seconds when both requests fail", async () => {
        const fetchMock = fakeServer({
            v1: new Error("down"),
            health: new Error("down"),
        });
        const agent = await governed(EnforcementMode.OBSERVE, fetchMock);
        let now = Date.now();
        const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
        await runBlocked(agent, { a: Number.NaN });
        now += 30 * 1000;
        await runBlocked(agent, { a: Number.NaN });
        expect(healthGets(fetchMock)).toHaveLength(1);
        now += 40 * 1000;
        await runBlocked(agent, { a: Number.NaN });
        expect(healthGets(fetchMock)).toHaveLength(2);
        expect(enforcePosts(fetchMock)).toHaveLength(0);
        clock.mockRestore();
    });
});
//# sourceMappingURL=client-request-error.test.js.map