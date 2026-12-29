import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentCaller } from "@genesiscz/utils/agent/runtime";
import { accountEnvVar } from "@genesiscz/utils/ai/account-env";
import { env } from "@genesiscz/utils/env";
import { encodeRgbaToPng } from "@genesiscz/utils/image/raster";
import { SafeJSON } from "@genesiscz/utils/json";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { serveHostedGenesisTools } from "./hosted";
import { CAPABILITIES_HEADER, serveGenesisToolsHttp } from "./http";
import { type ToolTextRow, toolTextId, toolTextLogPath } from "./tool-text-log";

/**
 * One resident server, many sessions: each request must be recorded as the session that sent
 * it. The test server takes the caller from a test header; the gateway takes it from the socket.
 */
describe("genesis-tools MCP over HTTP (resident, per-request caller)", () => {
    const logBase = mkdtempSync(join(tmpdir(), "qa-http-"));
    const cwdA = realpathSync(mkdtempSync(join(tmpdir(), "caller-a-")));
    const cwdB = realpathSync(mkdtempSync(join(tmpdir(), "caller-b-")));
    const callers: Record<string, AgentCaller> = {
        a: { agent: "claude-code", sessionId: "session-alpha", cwd: cwdA },
        b: { agent: "codex", sessionId: null, cwd: cwdB },
    };
    let server: ReturnType<typeof Bun.serve>;

    beforeAll(() => {
        const cfgPath = join(mkdtempSync(join(tmpdir(), "qa-http-cfg-")), "config.json");
        writeFileSync(cfgPath, SafeJSON.stringify({ sinks: { obsidian: false, sound: false, notify: false } }));
        env.testing.set("QUESTION_LOG_BASE", logBase);
        env.testing.set("QUESTION_CONFIG_PATH", cfgPath);
        server = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => serveGenesisToolsHttp(request, callers[request.headers.get("x-test-caller") ?? "a"]),
        });
    });

    afterAll(() => {
        server.stop(true);
        env.testing.unset("QUESTION_LOG_BASE");
        env.testing.unset("QUESTION_CONFIG_PATH");
    });

    async function connect(caller: string, capabilities: string): Promise<Client> {
        const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
            requestInit: { headers: { "x-test-caller": caller, [CAPABILITIES_HEADER]: capabilities } },
        });
        const client = new Client({ name: `test-${caller}`, version: "1" });
        await client.connect(transport);
        return client;
    }

    it("records each concurrent call as its own caller and filters tools by the capabilities header", async () => {
        const [a, b] = await Promise.all([connect("a", "question_answer,handoff"), connect("b", "question_answer")]);

        const toolsB = (await b.listTools()).tools.map((tool) => tool.name);
        expect(toolsB).toEqual(["question_answer"]);
        expect((await a.listTools()).tools.map((tool) => tool.name)).toContain("handoff_post");

        const responses = await Promise.all([
            a.callTool({ name: "question_answer", arguments: { question: "qa from a", answer: "x", tag: "action" } }),
            b.callTool({ name: "question_answer", arguments: { question: "qa from b", answer: "y", tag: "action" } }),
        ]);
        for (const response of responses) {
            expect(response.isError).not.toBe(true);
        }

        await Promise.all([a.close(), b.close()]);

        const rows = readdirSync(logBase).flatMap((file) =>
            readFileSync(join(logBase, file), "utf8")
                .trim()
                .split("\n")
                .map(
                    (line) =>
                        SafeJSON.parse(line) as { question: string; sessionId: string; cwd: string; agent: string }
                )
        );
        const byQuestion = Object.fromEntries(rows.map((row) => [row.question, row]));
        expect(byQuestion["qa from a"]).toMatchObject({ sessionId: "session-alpha", cwd: cwdA, agent: "claude-code" });
        expect(byQuestion["qa from b"]).toMatchObject({ sessionId: "unknown", cwd: cwdB, agent: "codex" });
    }, 20000);

    it("records which text of genesis_replace each session was given, and nothing for a session without the tool", async () => {
        const [a, b] = await Promise.all([connect("a", "replace"), connect("b", "question_answer")]);
        const given = (await a.listTools()).tools.find((tool) => tool.name === "genesis_replace");
        await b.listTools();
        await Promise.all([a.close(), b.close()]);

        const rows = readFileSync(toolTextLogPath(), "utf8")
            .trim()
            .split("\n")
            .map((line): ToolTextRow => SafeJSON.parse(line, { strict: true }));
        const mine = rows.filter((row) => row.session === "session-alpha").at(-1);
        expect(mine).toMatchObject({ agent: "claude-code", tool: "genesis_replace" });
        expect(mine?.text).toBe(
            toolTextId({ description: given?.description ?? "", inputSchema: given?.inputSchema ?? {} })
        );
        expect(mine?.version).toMatch(/^\d+\.\d+\.\d+$/);
        expect(rows.some((row) => row.agent === "codex")).toBe(false);
    }, 20000);

    it("returns durable image metadata across the actual tools/call boundary", async () => {
        const client = await connect("a", "question_answer");
        const path = join(cwdA, "screenshot.png");
        writeFileSync(path, await encodeRgbaToPng(new Uint8ClampedArray([10, 20, 30, 255]), 1, 1));
        try {
            const response = await client.callTool({
                name: "question_answer",
                arguments: {
                    question: "A visual answer",
                    answer: "Here is the screenshot.",
                    tag: "question",
                    attachments: [{ type: "image", path, label: "Result" }],
                },
            });
            expect(response.isError).not.toBe(true);
            const content = response.content as { type: string; text?: string }[];
            const text = content.find((item) => item.type === "text")?.text;
            expect(text).toBeDefined();
            const receipt: { id: string; attachments: { path: string; label: string }[] } = SafeJSON.parse(text!);
            expect(receipt.id).toBeTruthy();
            expect(receipt.attachments).toHaveLength(1);
            expect(receipt.attachments[0].label).toBe("Result");
            expect(receipt.attachments[0].path).not.toBe(path);
            expect(readFileSync(receipt.attachments[0].path).equals(readFileSync(path))).toBe(true);
        } finally {
            await client.close();
        }
    });

    it("a hosted request with no known peer is recorded as an unknown caller, never as the gateway's own session", async () => {
        const gatewayEnv: Record<string, string> = {
            CLAUDE_CODE_SESSION_ID: "gateway-own-session",
            CMUX_SURFACE_ID: "gateway-surface",
            [accountEnvVar("claude")]: "gateway-account",
        };
        const saved = { ...process.env };
        const hosted = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => serveHostedGenesisTools(request, null),
        });
        Object.assign(process.env, gatewayEnv);
        const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${hosted.port}/mcp`), {
            requestInit: { headers: { [CAPABILITIES_HEADER]: "question_answer" } },
        });
        const client = new Client({ name: "test-hosted", version: "1" });

        try {
            await client.connect(transport);
            const response = await client.callTool({
                name: "question_answer",
                arguments: { question: "qa from an unnamed peer", answer: "z", tag: "action" },
            });
            expect(response.isError).not.toBe(true);
        } finally {
            await client.close();
            hosted.stop(true);

            for (const key of Object.keys(gatewayEnv)) {
                if (key in saved) {
                    process.env[key] = saved[key];
                } else {
                    delete process.env[key];
                }
            }
        }

        const rows = readdirSync(logBase).flatMap((file) =>
            readFileSync(join(logBase, file), "utf8")
                .trim()
                .split("\n")
                .map((line) => SafeJSON.parse(line) as { question: string; sessionId: string; agent: string })
        );
        const row = rows.find((candidate) => candidate.question === "qa from an unnamed peer");
        expect(row).toMatchObject({ sessionId: "unknown", agent: "unknown" });
    }, 20000);
});
