import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCH_ID_ENV, LAUNCHER_PID_ENV } from "@app/claude/lib/launch-tag";
import type { SessionPin } from "@genesiscz/utils/agent-sessions/pins";
import { agentHostFromEnv } from "@genesiscz/utils/ai/active-processes";
import { findProjectRoot } from "@genesiscz/utils/fs/project-root";
import { SafeJSON } from "@genesiscz/utils/json";
import {
    AGENT_HOST_MARKERS,
    launchIdFor,
    type ProcessHop,
    priorAccount,
} from "../../../../plugins/genesis-tools/hooks/record-session-account";

/**
 * The pin journal is written by a standalone hook script in the plugin (it cannot import
 * anything from src/), so the only honest test is to run it the way Claude Code does:
 * a real process, payload on stdin, and assert on the file it leaves behind.
 */
const HOOK = join(
    findProjectRoot(import.meta.dir) ?? process.cwd(),
    "plugins/genesis-tools/hooks/record-session-account.ts"
);

let home: string;

async function runHook(payload: string, env: Record<string, string> = {}): Promise<number> {
    const proc = Bun.spawn(["bun", HOOK], {
        stdin: new TextEncoder().encode(payload),
        stdout: "pipe",
        stderr: "pipe",
        // Every variable resolveAuth reads is neutralised, not just the two that
        // used to be: a developer whose own shell was launched by `tools claude
        // start` has CLAUDE_CODE_OAUTH_TOKEN and TOOLS_CLAUDE_AUTH set, and they
        // would leak in and silently flip the default-bare / default-named
        // expectations to "oauth-env" (PR #343 review t6).
        env: {
            ...process.env,
            GENESIS_TOOLS_HOME: home,
            TOOLS_CLAUDE_ACCOUNT: "",
            TOOLS_CLAUDE_AUTH: "",
            // Every harness's variable, not just Claude's: this suite runs inside whichever
            // agent the developer launched it from, and an inherited TOOLS_CODEX_ACCOUNT would
            // make the "never captures another harness's account" test pass for free.
            TOOLS_CODEX_ACCOUNT: "",
            TOOLS_GROK_ACCOUNT: "",
            CLAUDE_CODE_OAUTH_TOKEN: "",
            CMUX_WORKSPACE_ID: "",
            // A suite run inside a session that `tools claude run` started inherits its launch tag, and the hook's walk
            // would find that session's claude and launcher above it and tag every pin here.
            [LAUNCH_ID_ENV]: "",
            [LAUNCHER_PID_ENV]: "",
            // This suite may run inside a T3 Code thread, whose marker would give every pin a host.
            // Every host marker the hook reads, so a run inside T3 Code does not record its host here.
            ...Object.fromEntries(AGENT_HOST_MARKERS.map((marker) => [marker.envKey, ""])),
            ...env,
        },
    });

    return await proc.exited;
}

async function readPins(): Promise<SessionPin[]> {
    const text = await readFile(join(home, ".genesis-tools", "claude-code", "session-pins.jsonl"), "utf8");

    return text
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => SafeJSON.parse(line, { strict: true }) as SessionPin);
}

beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "record-hook-"));
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

describe("record-session-account hook", () => {
    test("records the pinned account for a session", async () => {
        const code = await runHook('{"session_id":"abc","cwd":"/tmp/project","source":"startup"}', {
            TOOLS_CLAUDE_ACCOUNT: "max-primary",
            CMUX_WORKSPACE_ID: "7D16C03C",
        });

        expect(code).toBe(0);
        expect(await readPins()).toEqual([
            expect.objectContaining({
                sessionId: "abc",
                account: "max-primary",
                cwd: "/tmp/project",
                workspaceId: "7D16C03C",
                source: "hook",
            }),
        ]);
    });

    test("an unpinned (keychain) session records a null account, not a missing row", async () => {
        await runHook('{"session_id":"abc","cwd":"/tmp/project"}');

        const pins = await readPins();

        expect(pins).toHaveLength(1);
        expect(pins[0].account).toBeNull();
        expect(pins[0].auth).toBe("keychain");
        expect(pins[0].authSource).toBe("default-bare");
    });

    test("a named account without CLAUDE_CODE_OAUTH_TOKEN is still a token launch", async () => {
        // Claude Code strips the OAuth token from hook children. Inferring
        // keychain from its absence marked every `tools claude start <account>`
        // session as --keychain and resumed them on the wrong credential.
        await runHook('{"session_id":"abc","cwd":"/tmp"}', { TOOLS_CLAUDE_ACCOUNT: "work" });

        expect(await readPins()).toEqual([
            expect.objectContaining({
                account: "work",
                auth: "token",
                authSource: "default-named",
            }),
        ]);
    });

    test("TOOLS_CLAUDE_AUTH=keychain wins even when an OAuth token is in the env", async () => {
        await runHook('{"session_id":"abc","cwd":"/tmp"}', {
            TOOLS_CLAUDE_ACCOUNT: "work",
            TOOLS_CLAUDE_AUTH: "keychain",
            CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-should-not-matter",
        });

        expect((await readPins())[0]).toEqual(expect.objectContaining({ auth: "keychain", authSource: "launch-env" }));
    });

    test("TOOLS_CLAUDE_AUTH=token wins when the OAuth token was stripped", async () => {
        await runHook('{"session_id":"abc","cwd":"/tmp"}', {
            TOOLS_CLAUDE_ACCOUNT: "work",
            TOOLS_CLAUDE_AUTH: "token",
        });

        expect((await readPins())[0]).toEqual(expect.objectContaining({ auth: "token", authSource: "launch-env" }));
    });

    test("a bare OAuth token in the env is a token launch attributed to the env", async () => {
        // The one resolveAuth branch the suite did not reach (review t6). It only
        // fires when TOOLS_CLAUDE_AUTH is absent, so a launch that predates
        // `tools claude start` setting it is still recorded correctly.
        await runHook('{"session_id":"abc","cwd":"/tmp"}', {
            CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-from-the-environment",
        });

        expect((await readPins())[0]).toEqual(
            expect.objectContaining({ account: null, auth: "token", authSource: "oauth-env" })
        );
    });

    test("appends, so a resumed session re-pins without losing history", async () => {
        await runHook('{"session_id":"abc","cwd":"/tmp"}', { TOOLS_CLAUDE_ACCOUNT: "first" });
        await runHook('{"session_id":"abc","cwd":"/tmp"}', { TOOLS_CLAUDE_ACCOUNT: "second" });

        expect((await readPins()).map((p) => p.account)).toEqual(["first", "second"]);
    });

    test("a model switch pins the session again with the model it runs now", async () => {
        await runHook('{"session_id":"abc","cwd":"/tmp/project","source":"startup","model":"claude-opus-5-5"}', {
            TOOLS_CLAUDE_ACCOUNT: "work",
        });
        await runHook(
            '{"session_id":"abc","cwd":"/tmp/project","hook_event_name":"PostModelSwitch","from_model":"claude-opus-5-5","to_model":"claude-fable-5-2"}',
            { TOOLS_CLAUDE_ACCOUNT: "work" }
        );

        expect((await readPins()).map((pin) => [pin.account, pin.model])).toEqual([
            ["work", "claude-opus-5-5"],
            ["work", "claude-fable-5-2"],
        ]);
    });

    test("a payload with no session id writes nothing and still exits 0", async () => {
        expect(await runHook('{"cwd":"/tmp"}')).toBe(0);
        expect(await runHook("not json")).toBe(0);
        expect(await runHook("")).toBe(0);
        expect(readPins()).rejects.toThrow();
    });

    // Claude and Codex inject SessionStart stdout. Grok 1.0.44 ignores it. Stay silent either way.
    test("prints nothing on stdout", async () => {
        const proc = Bun.spawn(["bun", HOOK], {
            stdin: new TextEncoder().encode('{"session_id":"abc","cwd":"/tmp"}'),
            stdout: "pipe",
            stderr: "pipe",
            env: { ...process.env, GENESIS_TOOLS_HOME: home },
        });
        const [stdout] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);

        expect(stdout).toBe("");
    });
});
describe("the launch that started a session", () => {
    const env = { [LAUNCH_ID_ENV]: "launch-1", [LAUNCHER_PID_ENV]: "100" };
    const table = (hops: ProcessHop[]) => (pid: number) => hops.find((hop) => hop.pid === pid) ?? null;

    test("a claude whose parent is the launcher records the launch id", () => {
        expect(launchIdFor(env, { pid: 300, ppid: 100, command: "/opt/bin/claude --resume x" }, table([]))).toBe(
            "launch-1"
        );
    });

    test("the zsh -ic the launcher runs claude through is not another claude, even when its text names claude", () => {
        const hops = [{ pid: 200, ppid: 100, command: "/bin/zsh -ic exec claude --model opus" }];

        expect(launchIdFor(env, { pid: 300, ppid: 200, command: "/opt/bin/claude --model opus" }, table(hops))).toBe(
            "launch-1"
        );
    });

    test("a claude -p that a tool runs inside the session does not take the session's tag", () => {
        // claude -p (400) → the tool's shell (350) → the session's claude (300) → zsh -ic (200) → the launcher (100)
        const hops = [
            { pid: 350, ppid: 300, command: "/bin/zsh -c claude -p summarize" },
            { pid: 300, ppid: 200, command: "/opt/bin/claude --resume x" },
            { pid: 200, ppid: 100, command: "/bin/zsh -ic exec ccc --resume x" },
        ];

        expect(launchIdFor(env, { pid: 400, ppid: 350, command: "claude -p summarize" }, table(hops))).toBeNull();
    });

    test("NEGATIVE CONTROL: without the launcher's variables, or with a launcher far above, nothing is recorded", () => {
        const far = [
            { pid: 250, ppid: 240, command: "/bin/zsh" },
            { pid: 240, ppid: 230, command: "/bin/zsh" },
            { pid: 230, ppid: 100, command: "/bin/zsh" },
        ];

        expect(launchIdFor({}, { pid: 300, ppid: 100, command: "/opt/bin/claude" }, table([]))).toBeNull();
        expect(launchIdFor(env, { pid: 300, ppid: 250, command: "/opt/bin/claude" }, table(far))).toBeNull();
    });

    test("the hook writes no launch id when its claude is not the launcher's child", async () => {
        await runHook('{"session_id":"abc","cwd":"/tmp/project"}', {
            [LAUNCH_ID_ENV]: "launch-1",
            [LAUNCHER_PID_ENV]: "999999",
        });

        expect((await readPins())[0]).not.toHaveProperty("launchId");
    });
});

describe("the harness decides which account variable is read", () => {
    const CODEX_TRANSCRIPT =
        "/Users/u/.codex/sessions/2026/09/10/rollout-2026-09-10T22-56-02-01a08d1b-296d-73f2-9e9c-a5d515cbc1ae.jsonl";

    test("a codex session records its own account, and is tagged codex", async () => {
        const code = await runHook(
            SafeJSON.stringify({
                session_id: "01a08d1b-296d-73f2-9e9c-a5d515cbc1ae",
                cwd: "/repo",
                transcript_path: CODEX_TRANSCRIPT,
            }),
            { TOOLS_CODEX_ACCOUNT: "work" }
        );

        expect(code).toBe(0);
        const [pin] = await readPins();
        expect(pin).toMatchObject({ provider: "codex", account: "work" });
        // Claude's token-versus-keychain question does not exist on codex, so it is not answered.
        expect(pin.auth).toBeUndefined();
        expect(pin.authSource).toBeUndefined();
    });

    /**
     * The bug this guards. A codex session started from inside a claude pane inherits
     * TOOLS_CLAUDE_ACCOUNT, and the env-first hook wrote that claude account against a codex
     * thread id — 9 times in the real journal before the harness check existed.
     */
    test("a codex session started inside a claude pane never captures the claude account", async () => {
        const code = await runHook(
            SafeJSON.stringify({
                session_id: "01a0862a-1cc3-7643-b2b9-2a06424f5276",
                transcript_path: CODEX_TRANSCRIPT,
            }),
            { TOOLS_CLAUDE_ACCOUNT: "personal", TOOLS_CLAUDE_AUTH: "token" }
        );

        expect(code).toBe(0);
        const [pin] = await readPins();
        expect(pin).toMatchObject({ provider: "codex", account: null });
    });

    // Regression test: a Codex or Grok session launched outside `tools <agent> run` has no
    // TOOLS_*_ACCOUNT, but the ai config already names the account that owns that home.
    test("a codex session with no launch env takes the account bound to its home", async () => {
        await mkdir(join(home, ".genesis-tools", "ai"), { recursive: true });
        await writeFile(
            join(home, ".genesis-tools", "ai", "config.json"),
            SafeJSON.stringify({
                accounts: [
                    {
                        id: "acc_shop",
                        name: "shop",
                        provider: "openai-sub",
                        credentials: { authFile: "/Users/u/.codex/auth.json" },
                    },
                ],
            })
        );

        await runHook(
            SafeJSON.stringify({
                session_id: "01a0cccc-dddd-7eee-8fff-000000000001",
                transcript_path: CODEX_TRANSCRIPT,
            })
        );

        expect((await readPins())[0]).toMatchObject({ provider: "codex", account: "shop" });
    });

    // Regression test: the saved Codex authFile is often empty, so the home's auth.json account id
    // is the only link to the config account.
    test("a codex home with no authFile path is named by the account id in its auth.json", async () => {
        const codexHome = join(home, "Users", "u", ".codex-work");
        await mkdir(join(home, ".genesis-tools", "ai"), { recursive: true });
        await mkdir(codexHome, { recursive: true });
        await writeFile(join(codexHome, "auth.json"), SafeJSON.stringify({ tokens: { account_id: "acct_fixture" } }));
        await writeFile(
            join(home, ".genesis-tools", "ai", "config.json"),
            SafeJSON.stringify({
                accounts: [
                    {
                        id: "acc_work",
                        name: "work",
                        provider: "openai-sub",
                        accountUuid: "acct_fixture",
                        credentials: { authFile: "" },
                    },
                ],
            })
        );

        await runHook(
            SafeJSON.stringify({
                session_id: "01a0dddd-eeee-7fff-8000-000000000002",
                transcript_path: `${codexHome}/sessions/2026/09/11/rollout-2026-09-11T10-00-00-id.jsonl`,
            })
        );

        expect((await readPins())[0]).toMatchObject({ provider: "codex", account: "work" });
    });

    // Regression test: grok home discovery stores the JWT `sub` as accountUuid, and the authFile path is often empty.
    test("a grok home is named by the subject in its auth.json", async () => {
        const grokHome = join(home, "Users", "u", ".grok-side");
        const payload = Buffer.from(SafeJSON.stringify({ sub: "user_fixture" })).toString("base64url");
        await mkdir(join(home, ".genesis-tools", "ai"), { recursive: true });
        await mkdir(grokHome, { recursive: true });
        await writeFile(
            join(grokHome, "auth.json"),
            SafeJSON.stringify({ default: { key: `e30.${payload}.sig`, user_id: "not-the-config-id" } })
        );
        await writeFile(
            join(home, ".genesis-tools", "ai", "config.json"),
            SafeJSON.stringify({
                accounts: [
                    {
                        id: "acc_side",
                        name: "side",
                        provider: "grok-sub",
                        accountUuid: "user_fixture",
                        credentials: { authFile: "" },
                    },
                ],
            })
        );

        await runHook(
            SafeJSON.stringify({
                session_id: "01a0eeee-ffff-7000-8000-000000000003",
                transcript_path: `${grokHome}/sessions/chat.jsonl`,
            })
        );

        expect((await readPins())[0]).toMatchObject({ provider: "grok", account: "side" });
    });

    // Regression test: Grok's SessionStart payload uses sessionId and transcriptPath, not the snake names.
    test("a grok payload that only has sessionId and transcriptPath is pinned as grok", async () => {
        const pins = await runHook(
            SafeJSON.stringify({
                sessionId: "01a0aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee",
                hookEventName: "session_start",
                transcriptPath: "/Users/u/.grok/sessions/chat.jsonl",
            })
        ).then(() => readPins().catch(() => []));

        expect(pins[0]).toMatchObject({
            sessionId: "01a0aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee",
            provider: "grok",
        });
    });

    test("a grok payload with no transcript path is pinned as grok, never with the claude account", async () => {
        await runHook(
            SafeJSON.stringify({
                sessionId: "01a0aaaa-bbbb-7ccc-8ddd-ffffffffffff",
                hookEventName: "session_start",
            }),
            { TOOLS_CLAUDE_ACCOUNT: "personal" }
        );

        const pin = (await readPins())[0];
        expect(pin).toMatchObject({ sessionId: "01a0aaaa-bbbb-7ccc-8ddd-ffffffffffff", provider: "grok" });
        expect(pin?.account).not.toBe("personal");
    });

    test("the launch env wins over the home binding", async () => {
        await mkdir(join(home, ".genesis-tools", "ai"), { recursive: true });
        await writeFile(
            join(home, ".genesis-tools", "ai", "config.json"),
            SafeJSON.stringify({
                accounts: [
                    {
                        id: "acc_shop",
                        name: "shop",
                        provider: "openai-sub",
                        credentials: { authFile: "/Users/u/.codex/auth.json" },
                    },
                ],
            })
        );

        await runHook(
            SafeJSON.stringify({
                session_id: "01a0cccc-dddd-7eee-8fff-000000000009",
                transcript_path: CODEX_TRANSCRIPT,
            }),
            { TOOLS_CODEX_ACCOUNT: "work" }
        );

        expect((await readPins())[0]).toMatchObject({ provider: "codex", account: "work" });
    });

    test("two accounts on one home leave the pin unnamed", async () => {
        const codexHome = join(home, "Users", "u", ".codex");
        await mkdir(join(home, ".genesis-tools", "ai"), { recursive: true });
        await mkdir(codexHome, { recursive: true });
        await writeFile(join(codexHome, "auth.json"), SafeJSON.stringify({ tokens: { account_id: "acct_shared" } }));
        await writeFile(
            join(home, ".genesis-tools", "ai", "config.json"),
            SafeJSON.stringify({
                accounts: [
                    {
                        id: "acc_shop",
                        name: "shop",
                        provider: "openai-sub",
                        accountUuid: "acct_shared",
                        credentials: {},
                    },
                    {
                        id: "acc_side",
                        name: "side",
                        provider: "openai-sub",
                        accountUuid: "acct_shared",
                        credentials: {},
                    },
                ],
            })
        );

        await runHook(
            SafeJSON.stringify({
                session_id: "01a0cccc-dddd-7eee-8fff-00000000000a",
                transcript_path: `${codexHome}/sessions/2026/09/11/rollout-2026-09-11T10-00-00-id.jsonl`,
            })
        );

        expect((await readPins())[0]).toMatchObject({ provider: "codex", account: null });
    });

    test("a claude account in the env is not the account of a codex home", async () => {
        await mkdir(join(home, ".genesis-tools", "ai"), { recursive: true });
        await writeFile(
            join(home, ".genesis-tools", "ai", "config.json"),
            SafeJSON.stringify({
                accounts: [
                    {
                        id: "acc_shop",
                        name: "shop",
                        provider: "openai-sub",
                        credentials: { authFile: "/Users/u/.codex/auth.json" },
                    },
                ],
            })
        );

        await runHook(
            SafeJSON.stringify({
                session_id: "01a0cccc-dddd-7eee-8fff-00000000000b",
                transcript_path: CODEX_TRANSCRIPT,
            }),
            { TOOLS_CLAUDE_ACCOUNT: "personal", TOOLS_CLAUDE_AUTH: "token" }
        );

        expect((await readPins())[0]).toMatchObject({ provider: "codex", account: "shop" });
    });

    test("a claude session is still untagged, so every existing record keeps its meaning", async () => {
        await runHook(
            SafeJSON.stringify({ session_id: "abc", transcript_path: "/Users/u/.claude/projects/p/abc.jsonl" }),
            {
                TOOLS_CLAUDE_ACCOUNT: "personal",
            }
        );

        const [pin] = await readPins();
        expect(pin.provider).toBeUndefined();
        expect(pin.account).toBe("personal");
    });

    // Codex 0.155's SessionStart schema requires `model`. The pin was hardcoded null
    // outside Claude, so a Codex session never recorded the model it was started with.
    test("a codex session records the model named in its payload", async () => {
        await runHook(
            SafeJSON.stringify({
                session_id: "01a0ffff-1111-7222-8333-444444444444",
                transcript_path: CODEX_TRANSCRIPT,
                model: "fixture-model",
            })
        );

        expect((await readPins())[0]).toMatchObject({ provider: "codex", model: "fixture-model" });
    });
});

describe("an existing session keeps its pinned account", () => {
    test("the newest pin of the same session and provider wins; other sessions and providers do not count", async () => {
        const dir = await mkdtemp(join(tmpdir(), "pins-prior-"));
        const path = join(dir, "session-pins.jsonl");
        const pin = (sessionId: string, provider: string, account: string) =>
            SafeJSON.stringify({ sessionId, provider, account, source: "hook", at: 1 });
        await writeFile(
            path,
            [
                pin("s1", "codex", "work"),
                pin("s2", "codex", "side"),
                pin("s1", "grok", "personal"),
                pin("s1", "codex", "shop"),
            ]
                .join("\n")
                .concat("\n")
        );

        expect(priorAccount(path, "s1", "codex")).toBe("shop");
        expect(priorAccount(path, "s3", "codex")).toBeNull();
        expect(priorAccount(join(dir, "missing.jsonl"), "s1", "codex")).toBeNull();
        await rm(dir, { recursive: true, force: true });
    });
});

describe("an old session's pin far from the journal's tail", () => {
    test("is found past more than a chunk of later pins, and a line split across chunks still reads", async () => {
        const dir = await mkdtemp(join(tmpdir(), "pins-far-"));
        const path = join(dir, "session-pins.jsonl");
        const line = (sessionId: string, account: string) =>
            SafeJSON.stringify({ sessionId, provider: "codex", account, source: "hook", at: 1 });
        // About 2.5 MB of other sessions' pins after the one this session wrote long ago.
        const later = Array.from({ length: 30_000 }, (_, i) => line(`other-${i}`, "side")).join("\n");
        await writeFile(path, `${line("old-session", "work")}\n${later}\n`);

        expect(priorAccount(path, "old-session", "codex")).toBe("work");
        expect(priorAccount(path, "other-29999", "codex")).toBe("side");
        expect(priorAccount(path, "never", "codex")).toBeNull();
        await rm(dir, { recursive: true, force: true });
    });
});

describe("pin lines split across chunks", () => {
    test("a non-ASCII account split at any byte boundary reads back intact", async () => {
        const dir = await mkdtemp(join(tmpdir(), "pins-utf8-"));
        const path = join(dir, "session-pins.jsonl");
        const pin = (sessionId: string, account: string) =>
            SafeJSON.stringify({ sessionId, provider: "codex", account, source: "hook", at: 1 });
        await writeFile(path, `${pin("s1", "wörk-ünïcödé")}\n${pin("s2", "side")}\n`);

        for (const chunk of [3, 5, 7, 11, 64]) {
            expect(priorAccount(path, "s1", "codex", chunk)).toBe("wörk-ünïcödé");
        }
        await rm(dir, { recursive: true, force: true });
    });
});

describe("the app that hosts a session", () => {
    test("a T3 Code env records the host as one nested object", async () => {
        await runHook('{"session_id":"t3-session","cwd":"/tmp/project"}', { T3CODE_THREAD_ID: "thread-fixture-1" });

        expect((await readPins())[0]?.host).toEqual({ kind: "t3", id: "thread-fixture-1" });
    });

    test("no host marker records no host field at all", async () => {
        await runHook('{"session_id":"plain-session","cwd":"/tmp/project"}');

        const text = await readFile(join(home, ".genesis-tools", "claude-code", "session-pins.jsonl"), "utf8");
        expect(text).not.toContain('"host"');
    });

    // The hook cannot import src/, so it keeps a copy of the marker table. A proxy env records every key
    // `agentHostFromEnv` asks for, which is the source table's whole key list, in order.
    test("the plugin's marker table matches the one in src/utils/ai/active-processes.ts", () => {
        const asked: string[] = [];
        const recorder = new Proxy({} as Record<string, string>, {
            get(_target, key) {
                if (typeof key === "string") {
                    asked.push(key);
                }

                return undefined;
            },
        });
        agentHostFromEnv(recorder);
        const source = asked.map((envKey) => {
            const host = agentHostFromEnv({ [envKey]: "x" });
            return { kind: host?.kind, envKey, carriesId: host?.id !== undefined };
        });

        expect(source).toEqual(AGENT_HOST_MARKERS.map(({ kind, envKey, carriesId }) => ({ kind, envKey, carriesId })));
    });
});
