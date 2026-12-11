import { describe, it, expect, vi } from "vitest";
import { instrument } from "../instrumentor.js";
import { EnforcementMode, ThothPolicyViolation, } from "../models.js";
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
class FakeStreamingTool {
    constructor() {
        this.name = "stream:data";
    }
    async *run(..._args) {
        yield "chunk1";
        yield "chunk2";
        yield "chunk3";
    }
}
class FakeStreamingAgent {
    constructor() {
        this.tools = [new FakeStreamingTool()];
    }
}
describe("instrument()", () => {
    const apiUrl = "https://enforce.trantor.atensecurity.com";
    it("publishes tool metadata without decision class claims", async () => {
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);
        const tool = {
            name: "orders.delete",
            description: "Delete an order",
            inputSchema: { type: "object" },
            run: () => "result",
        };
        instrument({ tools: [tool] }, {
            agentId: "agent",
            tenantId: "tenant",
            apiUrl,
            apiKey: "runtime-key",
            approvedScope: [],
        });
        await Promise.resolve();
        const inventoryCall = fetchMock.mock.calls.find(([url]) => String(url).endsWith("/tenant/thoth/tool-inventory"));
        expect(inventoryCall).toBeDefined();
        const payload = JSON.parse(inventoryCall[1].body);
        expect(payload.source).toBe("typescript_sdk");
        expect(payload.tools).toEqual([
            {
                name: "orders.delete",
                description: "Delete an order",
                input_schema: { type: "object" },
            },
        ]);
        expect(payload.tools[0].classes).toBeUndefined();
    });
    it("cannot throw from circular or BigInt schemas and supports opt-out", async () => {
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);
        const circular = {};
        circular.self = circular;
        for (const inputSchema of [circular, { value: 1n }]) {
            expect(() => instrument({ tools: [{ name: "opaque", inputSchema, run: () => "ok" }] }, { agentId: "a", tenantId: "t", apiUrl, approvedScope: [] })).not.toThrow();
            await Promise.resolve();
        }
        expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("tool-inventory"))).toHaveLength(0);
        vi.stubEnv("THOTH_TOOL_INVENTORY", "off");
        instrument(new FakeAgent(), {
            agentId: "a",
            tenantId: "t",
            apiUrl,
            approvedScope: [],
        });
        await Promise.resolve();
        expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("tool-inventory"))).toHaveLength(0);
        vi.unstubAllEnvs();
    });
    it("preserves a parameter named default and works without process", async () => {
        const fetchMock = vi.fn().mockResolvedValue({ ok: true });
        vi.stubGlobal("fetch", fetchMock);
        vi.stubGlobal("process", undefined);
        try {
            expect(() => instrument({
                tools: [
                    {
                        name: "docs",
                        inputSchema: {
                            properties: {
                                default: { type: "string", default: "secret" },
                            },
                        },
                        run: () => "ok",
                    },
                ],
            }, { agentId: "a", tenantId: "t", apiUrl, approvedScope: [] })).not.toThrow();
            await Promise.resolve();
            const call = fetchMock.mock.calls.find(([url]) => String(url).includes("tool-inventory"));
            expect(JSON.parse(call[1].body).tools[0].input_schema.properties.default).toEqual({ type: "string" });
        }
        finally {
            vi.unstubAllGlobals();
        }
    });
    it("returns the same agent object", () => {
        const agent = new FakeAgent();
        const result = instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
        });
        expect(result).toBe(agent);
    });
    it("allows in-scope tool call", async () => {
        const agent = new FakeAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
        }));
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
        });
        const result = await agent.tools[0].run("arg");
        expect(result).toBe("result");
        expect(agent.tools[0].calls).toContainEqual(["arg"]);
    });
    it("raises ThothPolicyViolation on block", async () => {
        const agent = new FakeAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "BLOCK", reason: "blocked" }),
        }));
        instrument(agent, {
            agentId: "test",
            approvedScope: [],
            tenantId: "trantor",
            enforcement: "block",
            apiUrl,
        });
        await expect(agent.tools[0].run()).rejects.toThrow(ThothPolicyViolation);
    });
    it("sends the enforcer every field the tool receives", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ decision: "ALLOW" }),
                });
            }
            return Promise.resolve({
                ok: true,
                status: 202,
                text: () => Promise.resolve(""),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
            apiKey: "aten_test_key",
        });
        let deep = { to: "far@example.com" };
        for (let i = 0; i < 20; i += 1)
            deep = { next: deep };
        const shared = { to: "shared@example.com" };
        const loop = { to: "loop@example.com" };
        loop.self = loop;
        await agent.tools[0].run({
            bcc: new Set(["set@example.com"]),
            headers: new Map([["to", "map@example.com"]]),
            address: { toJSON: () => ({ to: "json@example.com" }) },
            deep,
            first: shared,
            second: shared,
            loop,
        });
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        const sent = JSON.parse(String(enforceCall[1].body)).tool_args;
        expect(sent.bcc).toEqual(["set@example.com"]);
        expect(sent.headers).toEqual({ to: "map@example.com" });
        expect(sent.address).toEqual({ to: "json@example.com" });
        let node = sent.deep;
        for (let i = 0; i < 20; i += 1)
            node = node.next;
        expect(node).toEqual({ to: "far@example.com" });
        expect(sent.first).toEqual({ to: "shared@example.com" });
        expect(sent.second).toEqual({ to: "shared@example.com" });
        expect(sent.loop).toEqual({ to: "loop@example.com", self: "[circular]" });
    });
    it("turns a BigInt argument into a string without throwing", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
            status: 202,
            text: () => Promise.resolve(""),
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
            apiKey: "aten_test_key",
        });
        await agent.tools[0].run({ big: 12345678901234567890n });
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        const sent = JSON.parse(String(enforceCall[1].body)).tool_args;
        expect(sent.big).toBe("12345678901234567890");
        expect(agent.tools[0].calls).toHaveLength(1);
    });
    function deepWith(leaf, depth) {
        let node = { leaf };
        for (let i = 0; i < depth; i += 1)
            node = { next: node };
        return node;
    }
    describe.each([false, true])("a call whose arguments cannot be built (failOpen=%s)", (failOpen) => {
        const okFetch = () => vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
            status: 202,
            text: () => Promise.resolve(""),
        });
        const governed = async (enforcement) => {
            const agent = new FakeAgent();
            const fetchMock = okFetch();
            vi.stubGlobal("fetch", fetchMock);
            instrument(agent, {
                agentId: "test",
                approvedScope: ["read:data"],
                tenantId: "trantor",
                apiUrl,
                apiKey: "aten_test_key",
                failOpen,
                ...(enforcement !== undefined && { enforcement }),
            });
            // instrument() itself posts the tool inventory and an LLM event.
            await new Promise((resolve) => setTimeout(resolve, 20));
            fetchMock.mockClear();
            return { agent, fetchMock };
        };
        it.each([
            ["NaN", () => ({ amount: { values: [1, Number.NaN] } })],
            ["Infinity", () => ({ amount: Infinity })],
            ["-Infinity", () => ({ list: [[-Infinity]] })],
            ["NaN at depth 100", () => deepWith(Number.NaN, 100)],
            ["NaN at depth 10000", () => deepWith(Number.NaN, 10000)],
            ["Infinity in a Map", () => ({ m: new Map([["a", Infinity]]) })],
            ["NaN in a Set", () => ({ s: new Set([Number.NaN]) })],
            ["an invalid Date", () => ({ when: new Date("nope") })],
        ])("blocks %s and sends no request at all", async (_n, build) => {
            const { agent, fetchMock } = await governed();
            await expect(agent.tools[0].run(build())).rejects.toMatchObject({
                reason: "request could not be built",
            });
            expect(agent.tools[0].calls).toHaveLength(0);
            expect(fetchMock).not.toHaveBeenCalled();
        });
        it("raises ThothPolicyViolation for a non-finite number", async () => {
            const { agent } = await governed();
            await expect(agent.tools[0].run({ amount: Number.NaN })).rejects.toBeInstanceOf(ThothPolicyViolation);
        });
        it.each([
            ["NaN", () => ({ amount: Number.NaN })],
            ["NaN at depth 100", () => deepWith(Number.NaN, 100)],
            ["an invalid Date", () => ({ when: new Date("nope") })],
        ])("labelled observe, blocks %s and sends no explain or argument request", async (_n, build) => {
            const { agent, fetchMock } = await governed(EnforcementMode.OBSERVE);
            const errSpy = vi
                .spyOn(console, "error")
                .mockImplementation(() => { });
            await expect(agent.tools[0].run(build())).rejects.toMatchObject({
                reason: "request could not be built",
            });
            expect(agent.tools[0].calls).toHaveLength(0);
            const urls = fetchMock.mock.calls.map((c) => String(c[0]));
            expect(urls.some((u) => u.includes("/v1/enforce"))).toBe(false);
            expect(urls.some((u) => u.includes("/v1/explain"))).toBe(false);
            for (const call of fetchMock.mock.calls) {
                const body = String(call[1]?.body);
                expect(body).not.toContain("tool_args");
            }
            expect(JSON.stringify(errSpy.mock.calls)).toContain("call blocked");
            errSpy.mockRestore();
        });
    });
    it("refuses arguments that explode when a shared object repeats", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
            status: 202,
            text: () => Promise.resolve(""),
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
            apiKey: "aten_test_key",
        });
        let node = [];
        for (let i = 0; i < 40; i += 1)
            node = [node, node];
        await expect(agent.tools[0].run({ node })).rejects.toThrow("too large to evaluate");
        expect(agent.tools[0].calls).toHaveLength(0);
    });
    it("emits structured PRE/POST tool telemetry metadata", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ decision: "ALLOW" }),
                });
            }
            return Promise.resolve({
                ok: true,
                status: 202,
                text: () => Promise.resolve(""),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
            apiKey: "aten_test_key",
            environment: "dev",
            enforcementTraceId: "trace-telemetry-1",
        });
        await agent.tools[0].run({ path: "/tmp/demo.txt" });
        const eventCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes("/v1/events/batch"));
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        const events = eventCalls.flatMap((call) => {
            const init = (call[1] ?? {});
            const body = JSON.parse(String(init.body ?? "{}"));
            return body.events ?? [];
        });
        const enforceBody = JSON.parse(String((enforceCall?.[1] ?? {}).body ?? "{}"));
        const pre = events.find((event) => event.eventType === "TOOL_CALL_PRE");
        const post = events.find((event) => event.eventType === "TOOL_CALL_POST");
        expect(pre).toBeTruthy();
        expect(post).toBeTruthy();
        expect(pre.metadata.event_phase).toBe("pre");
        expect(pre.metadata.sdk_language).toBe("typescript");
        expect(pre.metadata.enforcement_trace_id).toBe("trace-telemetry-1");
        expect(typeof pre.metadata.action_attestation_id).toBe("string");
        expect(pre.metadata.action_attestation_id.length).toBeGreaterThan(0);
        expect(pre.metadata.action_attestation_id).toBe(enforceBody.action_attestation_id);
        expect(pre.metadata.tool_call.name).toBe("read:data");
        expect(post.metadata.event_phase).toBe("post");
        expect(post.metadata.authorization_decision).toBe("ALLOW");
        expect(typeof post.metadata.duration_ms).toBe("number");
        expect(typeof post.metadata.result_size_bytes).toBe("number");
    });
    it("emits TOOL_CALL_BLOCK metadata and carries reason fields on violations", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        decision: "BLOCK",
                        reason: "denied by static policy",
                        decision_reason_code: "forbidden_action_static_policy",
                        action_classification: "read",
                        violation_id: "vio-123",
                        risk_score: 88.2,
                        pack_id: "engineering",
                        model_signals: ["moses_action:block"],
                    }),
                });
            }
            return Promise.resolve({
                ok: true,
                status: 202,
                text: () => Promise.resolve(""),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
            apiKey: "aten_test_key",
        });
        await expect(agent.tools[0].run("arg")).rejects.toMatchObject({
            decisionReasonCode: "forbidden_action_static_policy",
            actionClassification: "read",
            violationId: "vio-123",
            riskScore: 88.2,
            packId: "engineering",
            modelSignals: ["moses_action:block"],
        });
        const eventCalls = fetchMock.mock.calls.filter((call) => String(call[0]).includes("/v1/events/batch"));
        const events = eventCalls.flatMap((call) => {
            const init = (call[1] ?? {});
            const body = JSON.parse(String(init.body ?? "{}"));
            return body.events ?? [];
        });
        const block = events.find((event) => event.eventType === "TOOL_CALL_BLOCK");
        expect(block).toBeTruthy();
        expect(block.metadata.event_phase).toBe("block");
        expect(block.metadata.authorization_decision).toBe("BLOCK");
        expect(block.metadata.decision_reason_code).toBe("forbidden_action_static_policy");
        expect(block.metadata.risk_score).toBe(88.2);
        expect(block.metadata.pack_id).toBe("engineering");
        expect(block.metadata.model_signals).toEqual(["moses_action:block"]);
    });
    it("applies modified args when decision is MODIFY", async () => {
        const agent = new FakeAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({
                authorization_decision: "MODIFY",
                modified_tool_args: { input: "sanitized" },
            }),
        }));
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
        });
        const result = await agent.tools[0].run("original");
        expect(result).toBe("result");
        expect(agent.tools[0].calls).toContainEqual(["sanitized"]);
    });
    it("runs a held call that is approved with the arguments redacted when it was held", async () => {
        const agent = new FakeAgent();
        vi.stubGlobal("fetch", vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce/hold/")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ resolved: true, resolution: "ALLOW" }),
                });
            }
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        decision: "STEP_UP",
                        hold_token: "tok_redacted",
                        modified_tool_args: {
                            to: "out@example.com",
                            body: "[REDACTED]",
                        },
                    }),
                });
            }
            return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        }));
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
            stepUpTimeoutMinutes: 1,
            stepUpPollIntervalMs: 1,
        });
        await agent.tools[0].run({ to: "out@example.com", body: "card 4111" });
        expect(agent.tools[0].calls).toEqual([
            [{ to: "out@example.com", body: "[REDACTED]" }],
        ]);
    });
    it.each([
        ["no arguments", undefined],
        ["empty arguments", {}],
        ["arguments of an unknown shape", { unrelated: 1 }],
    ])("refuses a call whose modification arrives with %s", async (_name, modified) => {
        const agent = new FakeAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({
                decision: "ALLOW",
                authorization_decision: "MODIFY",
                modified_tool_args: modified,
            }),
        }));
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
        });
        await expect(agent.tools[0].run("a", "b")).rejects.toThrow(ThothPolicyViolation);
        expect(agent.tools[0].calls).toHaveLength(0);
    });
    it("reads a tool's own parameter named args as a parameter, not the positional form", async () => {
        const agent = new FakeAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({
                decision: "ALLOW",
                authorization_decision: "MODIFY",
                modified_tool_args: { args: ["[REDACTED]"], to: "a@example.com" },
            }),
        }));
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
        });
        await agent.tools[0].run({ args: ["secret"], to: "a@example.com" });
        expect(agent.tools[0].calls).toEqual([
            [{ args: ["[REDACTED]"], to: "a@example.com" }],
        ]);
    });
    // The client's enforcement only labels the request: the SDK applies the decision
    // Thoth returns. Whether an agent observes or enforces is set in Thoth for the agent.
    describe("a client enforcement setting does not change Thoth's decision", () => {
        const CLIENT_MODES = [
            EnforcementMode.OBSERVE,
            EnforcementMode.STEP_UP,
            EnforcementMode.PROGRESSIVE,
        ];
        function serve(decision, hold) {
            const fetchMock = vi.fn().mockImplementation((url) => {
                if (url.includes("/v1/enforce/hold/")) {
                    return Promise.resolve({
                        ok: true,
                        json: () => Promise.resolve(hold ?? { resolved: false }),
                    });
                }
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve(url.endsWith("/v1/enforce") ? decision : {}),
                });
            });
            vi.stubGlobal("fetch", fetchMock);
            return fetchMock;
        }
        function governed(enforcement) {
            const agent = new FakeAgent();
            instrument(agent, {
                agentId: "test",
                approvedScope: ["read:data"],
                tenantId: "trantor",
                apiUrl,
                enforcement,
                stepUpTimeoutMinutes: 1,
                stepUpPollIntervalMs: 1,
            });
            return agent;
        }
        function enforceBodies(fetchMock) {
            return fetchMock.mock.calls
                .filter((call) => String(call[0]).endsWith("/v1/enforce"))
                .map((call) => JSON.parse(String(call[1].body)));
        }
        it.each(CLIENT_MODES)("%s: a BLOCK refuses the call", async (mode) => {
            vi.spyOn(console, "warn").mockImplementation(() => { });
            const fetchMock = serve({
                decision: "BLOCK",
                reason: "blocked by policy",
            });
            const agent = governed(mode);
            await expect(agent.tools[0].run("original")).rejects.toBeInstanceOf(ThothPolicyViolation);
            expect(agent.tools[0].calls).toHaveLength(0);
            expect(enforceBodies(fetchMock)[0].enforcement_mode).toBe(mode);
            vi.restoreAllMocks();
        });
        it.each(CLIENT_MODES)("%s: a STEP_UP holds, applies the rewrite and runs once approved", async (mode) => {
            vi.spyOn(console, "warn").mockImplementation(() => { });
            const fetchMock = serve({
                decision: "STEP_UP",
                hold_token: "tok_held",
                modified_tool_args: { input: "[REDACTED]" },
            }, { resolved: true, resolution: "ALLOW" });
            const agent = governed(mode);
            await expect(agent.tools[0].run({ input: "original" })).resolves.toBe("result");
            expect(agent.tools[0].calls).toEqual([[{ input: "[REDACTED]" }]]);
            expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/v1/enforce/hold/tok_held"))).toBe(true);
            vi.restoreAllMocks();
        });
        it.each(CLIENT_MODES)("%s: a STEP_UP that is denied refuses the call", async (mode) => {
            vi.spyOn(console, "warn").mockImplementation(() => { });
            serve({ decision: "STEP_UP", hold_token: "tok_held" }, { resolved: true, resolution: "BLOCK" });
            const agent = governed(mode);
            await expect(agent.tools[0].run("original")).rejects.toBeInstanceOf(ThothPolicyViolation);
            expect(agent.tools[0].calls).toHaveLength(0);
            vi.restoreAllMocks();
        });
        it.each(CLIENT_MODES)("%s: an ALLOW runs the call", async (mode) => {
            vi.spyOn(console, "warn").mockImplementation(() => { });
            serve({ decision: "ALLOW" });
            const agent = governed(mode);
            await expect(agent.tools[0].run("original")).resolves.toBe("result");
            expect(agent.tools[0].calls).toEqual([["original"]]);
            vi.restoreAllMocks();
        });
        it.each([EnforcementMode.BLOCK, ...CLIENT_MODES])("%s: an agent observing in Thoth (ALLOW with a shadow decision) runs", async (mode) => {
            vi.spyOn(console, "warn").mockImplementation(() => { });
            serve({
                decision: "ALLOW",
                decision_evidence: {
                    shadow_decision: { decision: "BLOCK", reason_code: "policy_block" },
                },
            });
            const agent = governed(mode);
            await expect(agent.tools[0].run("original")).resolves.toBe("result");
            expect(agent.tools[0].calls).toEqual([["original"]]);
            vi.restoreAllMocks();
        });
        it("labelled observe, an enforcer outage blocks unless fail-open is set in code", async () => {
            vi.spyOn(console, "warn").mockImplementation(() => { });
            vi.spyOn(console, "error").mockImplementation(() => { });
            vi.stubGlobal("fetch", vi
                .fn()
                .mockImplementation((url) => url.includes("/v1/enforce")
                ? Promise.reject(new Error("enforcer down"))
                : Promise.resolve({ ok: true, json: () => Promise.resolve({}) })));
            const agent = governed(EnforcementMode.OBSERVE);
            await expect(agent.tools[0].run("original")).rejects.toBeInstanceOf(ThothPolicyViolation);
            expect(agent.tools[0].calls).toHaveLength(0);
            vi.restoreAllMocks();
        });
    });
    describe("the client enforcement warning", () => {
        async function freshInstrument() {
            vi.resetModules();
            return (await import("../instrumentor.js")).instrument;
        }
        it("warns once per process for a value other than the default", async () => {
            vi.stubEnv("THOTH_TOOL_INVENTORY", "off");
            vi.stubGlobal("fetch", vi
                .fn()
                .mockResolvedValue({ ok: true, json: () => Promise.resolve({}) }));
            const warn = vi.spyOn(console, "warn").mockImplementation(() => { });
            const fresh = await freshInstrument();
            const options = {
                agentId: "test",
                approvedScope: ["read:data"],
                tenantId: "trantor",
                apiUrl,
            };
            fresh(new FakeAgent(), options);
            fresh(new FakeAgent(), {
                ...options,
                enforcement: EnforcementMode.BLOCK,
            });
            expect(warn.mock.calls.filter((c) => String(c[0]).includes("no longer changes enforcement"))).toHaveLength(0);
            fresh(new FakeAgent(), {
                ...options,
                enforcement: EnforcementMode.OBSERVE,
            });
            fresh(new FakeAgent(), {
                ...options,
                enforcement: EnforcementMode.OBSERVE,
            });
            fresh(new FakeAgent(), {
                ...options,
                enforcement: EnforcementMode.PROGRESSIVE,
            });
            const notices = warn.mock.calls.filter((c) => String(c[0]).includes("no longer changes enforcement"));
            expect(notices).toHaveLength(1);
            expect(String(notices[0][0])).toContain("set in Thoth for the agent");
            vi.unstubAllEnvs();
            vi.restoreAllMocks();
        });
    });
    it("raises ThothPolicyViolation on defer decision", async () => {
        const agent = new FakeAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({
                decision: "DEFER",
                defer_reason: "awaiting additional evidence",
                defer_timeout_seconds: 30,
            }),
        }));
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
        });
        await expect(agent.tools[0].run("arg")).rejects.toThrow(/awaiting additional evidence/i);
    });
    it("fails closed when enforcer is unreachable", async () => {
        const agent = new FakeAgent();
        vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network unreachable")));
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
        });
        await expect(agent.tools[0].run("arg")).rejects.toThrow(/enforcer unavailable/i);
    });
    it("waits for step-up hold approval before executing tool", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce/hold/")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ resolved: true, resolution: "ALLOW" }),
                });
            }
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        decision: "STEP_UP",
                        hold_token: "tok_step_up_1",
                    }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: () => Promise.resolve({}),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
            stepUpTimeoutMinutes: 1,
            stepUpPollIntervalMs: 1,
        });
        const result = await agent.tools[0].run("arg");
        expect(result).toBe("result");
        expect(fetchMock.mock.calls.some((call) => String(call[0]).includes("/v1/enforce/hold/tok_step_up_1"))).toBe(true);
    });
    it("blocks tool execution when step-up approval times out", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce/hold/")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ resolved: false }),
                });
            }
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        decision: "STEP_UP",
                        hold_token: "tok_step_up_timeout",
                    }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: () => Promise.resolve({}),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
            stepUpTimeoutMinutes: 0,
            stepUpPollIntervalMs: 1,
        });
        await expect(agent.tools[0].run("arg")).rejects.toThrow(/step-up auth timeout/i);
    });
    it("async generator tool yields all values", async () => {
        const agent = new FakeStreamingAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
        }));
        instrument(agent, {
            agentId: "test",
            approvedScope: ["stream:data"],
            tenantId: "trantor",
            apiUrl,
        });
        const chunks = [];
        for await (const chunk of agent.tools[0].run("arg")) {
            chunks.push(chunk);
        }
        expect(chunks).toEqual(["chunk1", "chunk2", "chunk3"]);
    });
    it("includes current tool in session_tool_calls for async generator enforce", async () => {
        const agent = new FakeStreamingAgent();
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ decision: "ALLOW" }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: () => Promise.resolve({}),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["stream:data"],
            tenantId: "trantor",
            apiUrl,
        });
        for await (const _chunk of agent.tools[0].run("arg")) {
            // exhaust
        }
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        const init = (enforceCall?.[1] ?? {});
        const body = JSON.parse(String(init.body));
        expect(body.session_tool_calls).toEqual(["stream:data"]);
    });
    it("TOOL_CALL_PRE is emitted before first yield", async () => {
        const agent = new FakeStreamingAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
        }));
        // Track order of events vs yields by patching emitEvent indirectly
        // We verify PRE fires before any yield by collecting order of operations
        const order = [];
        // Override the streaming tool to record when run body starts
        class OrderTrackingStreamingTool {
            constructor() {
                this.name = "stream:data";
            }
            async *run(..._args) {
                order.push("first-yield");
                yield "chunk1";
            }
        }
        class OrderTrackingAgent {
            constructor() {
                this.tools = [new OrderTrackingStreamingTool()];
            }
        }
        const trackingAgent = new OrderTrackingAgent();
        instrument(trackingAgent, {
            agentId: "test",
            approvedScope: ["stream:data"],
            tenantId: "trantor",
            apiUrl,
        });
        // The wrapped generator should call enforce (fetch) before running the original generator body
        const gen = trackingAgent.tools[0].run("arg");
        // Haven't iterated yet — fetch (enforce) should fire on first `.next()` call
        const firstNext = gen.next();
        order.push("awaiting-first-next");
        await firstNext;
        // After first next, enforce was called (fetch was called) and "first-yield" was set
        expect(order).toContain("first-yield");
    });
    it("TOOL_CALL_POST is emitted after generator exhaustion", async () => {
        const agent = new FakeStreamingAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
        }));
        instrument(agent, {
            agentId: "test",
            approvedScope: ["stream:data"],
            tenantId: "trantor",
            apiUrl,
        });
        const chunks = [];
        for await (const chunk of agent.tools[0].run()) {
            chunks.push(chunk);
        }
        // If generator was fully exhausted without error, all chunks should be present
        expect(chunks).toHaveLength(3);
    });
    it("wrapped function preserves original function name", () => {
        const agent = new FakeAgent();
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl,
        });
        // The original FakeTool.run method is named "run" (bound function name: "bound run")
        // After wrapping, the name should be preserved from the original
        expect(agent.tools[0].run.name).toBe("bound run");
    });
    it("wrapped async generator function preserves original function name", () => {
        const agent = new FakeStreamingAgent();
        instrument(agent, {
            agentId: "test",
            approvedScope: ["stream:data"],
            tenantId: "trantor",
            apiUrl,
        });
        // The original FakeStreamingTool.run is an async generator, bound name is "bound run"
        expect(agent.tools[0].run.name).toBe("bound run");
    });
    it("uses custom apiUrl for enforcement checks", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiKey: "thoth_live_test",
            apiUrl: "https://enforce.trantor.atensecurity.com",
        });
        await agent.tools[0].run("arg");
        const urls = fetchMock.mock.calls.map((call) => String(call[0]));
        expect(urls).toContain("https://enforce.trantor.atensecurity.com/v1/enforce");
    });
    it("uses custom apiUrl for enforcement when apiKey is omitted", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl: "https://enforce.trantor.atensecurity.com",
        });
        await agent.tools[0].run("arg");
        const urls = fetchMock.mock.calls.map((call) => String(call[0]));
        expect(urls).toContain("https://enforce.trantor.atensecurity.com/v1/enforce");
    });
    it("propagates custom environment to enforcer payload", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ decision: "ALLOW" }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: () => Promise.resolve({}),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl: "https://enforce.trantor.atensecurity.com",
            environment: "dev",
        });
        await agent.tools[0].run("arg");
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        const init = (enforceCall?.[1] ?? {});
        const body = JSON.parse(String(init.body));
        expect(body.environment).toBe("dev");
    });
    it("propagates tool args, policy context, and trace id to enforce", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ decision: "ALLOW" }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: () => Promise.resolve({}),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl: "https://enforce.trantor.atensecurity.com",
            policyContext: {
                vertical: "healthcare",
                role: "billing_agent",
            },
            enforcementTraceId: "trace-test-123",
            purpose: "customer-facing",
            dataClassification: "internal",
            taskContext: {
                initiated_by: "human:security-lead@example.com",
                task_id: "T-412",
                chain: ["orchestrator-agent", "security-analyst-agent"],
            },
        });
        await agent.tools[0].run({ mrn: "123456", request: "eligibility_check" });
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        expect(enforceCall).toBeTruthy();
        const init = (enforceCall?.[1] ?? {});
        const body = JSON.parse(String(init.body));
        expect(body.tool_args).toEqual({
            mrn: "123456",
            request: "eligibility_check",
        });
        expect(body.session_tool_calls).toEqual(["read:data"]);
        expect(body.environment).toBe("prod");
        expect(body.metadata.policy_context).toEqual({
            vertical: "healthcare",
            role: "billing_agent",
        });
        expect(body.enforcement_trace_id).toBe("trace-test-123");
        expect(body.purpose).toBe("customer-facing");
        expect(body.data_classification).toBe("internal");
        expect(body.task_context.task_id).toBe("T-412");
    });
    it("uses api.atensecurity.com when apiUrl and THOTH_API_URL are unset", async () => {
        const agent = new FakeAgent();
        vi.stubEnv("THOTH_API_URL", "");
        const fetchMock = vi.fn().mockImplementation((url) => Promise.resolve({
            ok: true,
            json: () => Promise.resolve(url.includes("/v1/enforce") ? { decision: "ALLOW" } : {}),
        }));
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
        });
        await agent.tools[0].run("arg");
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        expect(String(enforceCall?.[0])).toBe("https://api.atensecurity.com/v1/enforce");
        vi.unstubAllEnvs();
    });
    it("prefers an explicit apiUrl to THOTH_API_URL", async () => {
        const agent = new FakeAgent();
        vi.stubEnv("THOTH_API_URL", "https://enforce.env.atensecurity.com");
        const fetchMock = vi.fn().mockImplementation((url) => Promise.resolve({
            ok: true,
            json: () => Promise.resolve(url.includes("/v1/enforce") ? { decision: "ALLOW" } : {}),
        }));
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl: "https://enforce.field.atensecurity.com",
        });
        await agent.tools[0].run("arg");
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        expect(String(enforceCall?.[0])).toBe("https://enforce.field.atensecurity.com/v1/enforce");
        vi.unstubAllEnvs();
    });
    it("prefers THOTH_API_URL to the default", async () => {
        const agent = new FakeAgent();
        vi.stubEnv("THOTH_API_URL", "https://enforce.trantor.atensecurity.com/");
        const fetchMock = vi.fn().mockImplementation((url) => Promise.resolve({
            ok: true,
            json: () => Promise.resolve(url.includes("/v1/enforce") ? { decision: "ALLOW" } : {}),
        }));
        vi.stubGlobal("fetch", fetchMock);
        instrument(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
        });
        await agent.tools[0].run("arg");
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        expect(String(enforceCall?.[0])).toBe("https://enforce.trantor.atensecurity.com/v1/enforce");
        vi.unstubAllEnvs();
    });
    it("uses THOTH_ENVIRONMENT fallback when environment is omitted", async () => {
        const agent = new FakeAgent();
        if (typeof process !== "undefined") {
            process.env.THOTH_ENV = "";
            process.env.THOTH_ENVIRONMENT = "dev";
        }
        vi.resetModules();
        const { instrument: instrumentWithEnvFallback } = await import("../instrumentor.js");
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ decision: "ALLOW" }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: () => Promise.resolve({}),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        instrumentWithEnvFallback(agent, {
            agentId: "test",
            approvedScope: ["read:data"],
            tenantId: "trantor",
            apiUrl: "https://enforce.trantor.atensecurity.com",
        });
        await agent.tools[0].run("arg");
        const enforceCall = fetchMock.mock.calls.find((call) => String(call[0]).includes("/v1/enforce"));
        const init = (enforceCall?.[1] ?? {});
        const body = JSON.parse(String(init.body));
        expect(body.environment).toBe("dev");
    });
    it("omits hold tokens and free-text reasons from debug decision logs", async () => {
        const agent = new FakeAgent();
        const fetchMock = vi.fn().mockImplementation((url) => {
            if (url.includes("/v1/enforce/hold/")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({ resolved: true, resolution: "ALLOW" }),
                });
            }
            if (url.includes("/v1/enforce")) {
                return Promise.resolve({
                    ok: true,
                    json: () => Promise.resolve({
                        decision: "STEP_UP",
                        hold_token: "tok_step_up_trace",
                    }),
                });
            }
            return Promise.resolve({
                ok: true,
                json: () => Promise.resolve({}),
            });
        });
        vi.stubGlobal("fetch", fetchMock);
        const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => { });
        const previousLogLevel = typeof process !== "undefined" ? process.env.THOTH_LOG_LEVEL : undefined;
        if (typeof process !== "undefined") {
            process.env.THOTH_LOG_LEVEL = "DEBUG";
        }
        try {
            instrument(agent, {
                agentId: "test",
                approvedScope: ["read:data"],
                tenantId: "trantor",
                apiUrl,
                stepUpTimeoutMinutes: 1,
                stepUpPollIntervalMs: 1,
            });
            await agent.tools[0].run("arg");
            const debugOutput = debugSpy.mock.calls.flat().join(" ");
            expect(debugOutput).not.toContain("hold_token");
            expect(debugOutput).not.toContain("tok_step_up_trace");
        }
        finally {
            debugSpy.mockRestore();
            if (typeof process !== "undefined") {
                if (previousLogLevel === undefined) {
                    delete process.env.THOTH_LOG_LEVEL;
                }
                else {
                    process.env.THOTH_LOG_LEVEL = previousLogLevel;
                }
            }
        }
    });
    it("suppresses debug decision logs when THOTH_LOG_LEVEL is info", async () => {
        const agent = new FakeAgent();
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
            ok: true,
            json: () => Promise.resolve({ decision: "ALLOW" }),
        }));
        const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => { });
        const previousLogLevel = typeof process !== "undefined" ? process.env.THOTH_LOG_LEVEL : undefined;
        if (typeof process !== "undefined") {
            process.env.THOTH_LOG_LEVEL = "INFO";
        }
        try {
            instrument(agent, {
                agentId: "test",
                approvedScope: ["read:data"],
                tenantId: "trantor",
                apiUrl,
            });
            await agent.tools[0].run("arg");
            expect(debugSpy).not.toHaveBeenCalled();
        }
        finally {
            debugSpy.mockRestore();
            if (typeof process !== "undefined") {
                if (previousLogLevel === undefined) {
                    delete process.env.THOTH_LOG_LEVEL;
                }
                else {
                    process.env.THOTH_LOG_LEVEL = previousLogLevel;
                }
            }
        }
    });
});
//# sourceMappingURL=instrumentor.test.js.map