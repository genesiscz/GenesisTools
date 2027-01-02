import { describe, expect, it, spyOn } from "bun:test";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    readlinkSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    utimesSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withSpawnCounter } from "@app/benchmark/lib";
import { claudeActiveSince } from "@genesiscz/utils/agent-sessions/readers/claude-active";
import { claudeCompactedSince } from "@genesiscz/utils/agent-sessions/readers/claude-compaction";
import { claudeCurrentModel } from "@genesiscz/utils/agent-sessions/readers/claude-model";
import { claudeToolCalls } from "@genesiscz/utils/agent-sessions/readers/claude-tool-calls";
import { codexActiveSince } from "@genesiscz/utils/agent-sessions/readers/codex-active";
import { codexCompactedSince } from "@genesiscz/utils/agent-sessions/readers/codex-compaction";
import { codexCurrentModel } from "@genesiscz/utils/agent-sessions/readers/codex-model";
import { codexToolCalls } from "@genesiscz/utils/agent-sessions/readers/codex-tool-calls";
import { grokActiveSince } from "@genesiscz/utils/agent-sessions/readers/grok-active";
import { grokCompactedSince } from "@genesiscz/utils/agent-sessions/readers/grok-compaction";
import { grokCurrentModel } from "@genesiscz/utils/agent-sessions/readers/grok-model";
import { grokToolCalls } from "@genesiscz/utils/agent-sessions/readers/grok-tool-calls";
import { changedOnly, SHIPPED_DEFAULTS_KEY, storedOverrides } from "@genesiscz/utils/agents/hooks/config-section";
import { env } from "@genesiscz/utils/env";
import { isJsonObject, SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { boundedCommand } from "@genesiscz/utils/process/bounded-command";
import type { RmRequest } from "@genesiscz/utils/rm";
import { AREA_RULES_DEFAULTS, mergeAreaRules } from "../../../../plugins/genesis-tools/hooks/area-rules";
import { codexEntriesFor, codexWiring, installCodexHooks, uninstallCodexHooks } from "./codex";
import {
    DEFAULT_HOOKS_CONFIG,
    defaultLogPath,
    diffFor,
    doctorRows,
    HOOK_CONFIG_SECTIONS,
    HOOK_SECTION_NAMES,
    keepsCommand,
    lastConfigLoadError,
    lastConfigProblems,
    loadHooksConfig,
    wantedEntryKinds,
} from "./config";
import { callHasOwnRow, scriptCallIdNotice } from "./diff/script-calls";
import { collectStaleCaptures, parseHorizon, sweepAbandonedCaptures } from "./gc";
import { evaluateGuard } from "./guard";
import { lastSeenPerHarness } from "./harnesses";
import {
    claudeSettingsPath,
    entriesFor,
    hooksDistPath,
    installAndPoint,
    installHooks,
    pointDist,
    readSettings,
    subagentLineFor,
    uninstallHooks,
    wireSubagentLine,
    wiringStatus,
} from "./install";
import {
    firedLogPath,
    logDecision,
    readDecisionLog,
    releaseRotationLock,
    setDiagLogPath,
    setMaxLogBytes,
    takeRotationLock,
} from "./log";
import { readModelFromSettings } from "./model";
import {
    MODS_PLUGIN,
    modsPluginDisabled,
    modsPluginState,
    modsWatched,
    modsWatchState,
    pluginDirsOf,
    withModsWatch,
} from "./mods";
import { nativeDiffState } from "./native-diff";
import { createdRequestUrls, openArgs, openCreatedRequests } from "./open-prs";
import { allOrders, hintText, promptOrders, type SeenOrders } from "./orders";
import { resolveOutcome } from "./outcome";
import { callDir, hookDataRoot, safeSegment, sessionDir, unpushedRoot } from "./paths";
import {
    detectHarness,
    detectHookCaller,
    HARNESS_HOOK_FACTS,
    harnessHookFacts,
    hookCallerFacts,
    isDiffedTool,
    isReplaceTool,
    parseHookPayload,
} from "./payload";
import { rmRequestNotice } from "./rm-requests";
import {
    decideReplaceNudge,
    REPLACE_NUDGE_HOOK_SECTION,
    REPLACE_NUDGE_TEXT,
    type ReplaceNudgeFacts,
    toolsOfDefinition,
} from "./sections/replace-nudge";
import { applySetting, describeSetting, SETTABLE_KEYS, setHooksConfig } from "./set-config";
import {
    bumpContextCounts,
    type HookSessionState,
    hooksStateDir,
    migrateHookState,
    readContextCounts,
    readHookState,
} from "./state";
import { reminderLine, unpushedReminders, unpushedState } from "./unpushed";
import { cleanupNote, doneWorktrees } from "./worktree-cleanup";
import { writeJsonFile } from "./write-json";

describe("DEFAULT_HOOKS_CONFIG", () => {
    it("ships the measured long-command thresholds", () => {
        expect(DEFAULT_HOOKS_CONFIG.guard.longCommand).toEqual({ lines: 30, chars: 2500 });
    });

    it("keeps the zsh glob rule off for codex and grok, which honour it", () => {
        expect(DEFAULT_HOOKS_CONFIG.guard.harnesses.codex?.["zsh-glob-qualifier"]).toBe("allow");
        expect(DEFAULT_HOOKS_CONFIG.guard.harnesses.grok?.["zsh-glob-qualifier"]).toBe("allow");
    });

    it("caps the diff so one command cannot flood the transcript", () => {
        expect(DEFAULT_HOOKS_CONFIG.diff.maxFiles).toBe(15);
        expect(DEFAULT_HOOKS_CONFIG.diff.maxLinesPerFile).toBe(30);
        expect(DEFAULT_HOOKS_CONFIG.diff.maxRoots).toBe(4);
    });
});

describe("parseHookPayload", () => {
    it("retains event-specific turn and subagent fields in raw payloads for each wire shape", () => {
        const cases = [
            {
                raw: {
                    hook_event_name: "SubagentStop",
                    session_id: "s1",
                    agent_id: "a1",
                    agent_type: "worker",
                    agent_transcript_path: "/fixture/agent.jsonl",
                },
                harness: "claude",
                event: "SubagentStop",
                agentId: "a1",
            },
            {
                raw: {
                    hook_event_name: "Stop",
                    session_id: "s2",
                    model: "model-1",
                    turn_id: "turn-1",
                    transcript_path: "/fixture/rollout-2026.jsonl",
                },
                harness: "codex",
                event: "Stop",
                agentId: undefined,
            },
            {
                raw: { hookEventName: "PreToolUse", sessionId: "s3", promptId: "prompt-1", toolUseId: "call-1" },
                harness: "grok",
                event: "PreToolUse",
                agentId: undefined,
            },
            {
                raw: {
                    hookEventName: "subagentStop",
                    sessionId: "s4",
                    agentId: "a4",
                    agentType: "worker",
                    parentAgentId: "root",
                },
                harness: "grok",
                event: "subagentStop",
                agentId: "a4",
            },
            {
                raw: {
                    hook_event_name: "SubagentStop",
                    session_id: "s5",
                    agent_id: "a5",
                    agent_type: "worker",
                    parent_agent_id: "root",
                },
                harness: "claude",
                event: "SubagentStop",
                agentId: "a5",
            },
        ] as const;

        // The turn is a typed field where the harness's dialect names one (Codex `turn_id`, Grok `promptId`).
        const turns = [undefined, "turn-1", "prompt-1", undefined, undefined];
        const callers = ["claude", "codex", "grok", "copilot", "copilot"];

        for (const [index, { raw, harness, event, agentId }] of cases.entries()) {
            const payload = parseHookPayload(SafeJSON.stringify(raw));
            expect(detectHarness(raw)).toBe(harness);
            expect(payload).toMatchObject({ harness, event, agentId, raw, caller: callers[index] });
            expect(payload?.turnId).toBe(turns[index]);
            expect(payload).not.toHaveProperty("parentAgentId");
        }
    });

    it("a Grok event in snake_case (session_start, post_tool_use) stays Grok's, with its prompt id as the turn", () => {
        for (const event of ["session_start", "post_tool_use", "session_end"]) {
            const raw = {
                hookEventName: event,
                sessionId: "g1",
                promptId: "p-1",
                transcriptPath: "/fixture/updates.jsonl",
            };
            const payload = parseHookPayload(SafeJSON.stringify(raw));

            expect(detectHookCaller(raw)).toBe("grok");
            expect(payload).toMatchObject({ harness: "grok", caller: "grok", turnId: "p-1" });
        }

        // Copilot's own lower camelCase events still name Copilot.
        expect(detectHookCaller({ hookEventName: "postToolUse", sessionId: "c1" })).toBe("copilot");
    });

    it("reads the snake_case wire shape Claude sends", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PostToolUse",
                tool_name: "Bash",
                cwd: "/repo",
                session_id: "s1",
                tool_use_id: "t1",
                tool_input: { command: "ls" },
                tool_response: { stdout: "" },
            })
        );

        expect(payload?.harness).toBe("claude");
        expect(payload?.event).toBe("PostToolUse");
        expect(payload?.toolUseId).toBe("t1");
        expect(payload?.command).toBe("ls");
    });

    it("reads Grok's camelCase shape and labels the harness", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hookEventName: "PreToolUse",
                toolName: "Bash",
                cwd: "/repo",
                toolInput: { command: "ls" },
            })
        );

        expect(payload?.harness).toBe("grok");
        expect(payload?.event).toBe("PreToolUse");
    });

    it("collects the native diff file list when the harness rendered one", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PostToolUse",
                tool_name: "Bash",
                cwd: "/repo",
                tool_response: { bashEditDiff: { files: [{ filePath: "/repo/a.ts" }] } },
            })
        );

        expect(payload?.nativeDiffFiles).toEqual(["/repo/a.ts"]);
    });

    it("reads the subagent that made the call in either spelling; the main agent has none", () => {
        const base = { hook_event_name: "PostToolUse", tool_name: "Bash", cwd: "/repo", session_id: "s1" };

        expect(parseHookPayload(SafeJSON.stringify({ ...base, agent_id: "sub-1" }))?.agentId).toBe("sub-1");
        expect(parseHookPayload(SafeJSON.stringify({ ...base, agentId: "sub-2" }))?.agentId).toBe("sub-2");
        expect(parseHookPayload(SafeJSON.stringify({ ...base, agent_id: "" }))?.agentId).toBeUndefined();
        expect(parseHookPayload(SafeJSON.stringify(base))?.agentId).toBeUndefined();
    });

    it("returns null for input that is not JSON", () => {
        expect(parseHookPayload("not json")).toBeNull();
    });
});

describe("hook data paths", () => {
    it("settings.json and the model fallback follow CLAUDE_CONFIG_DIR, as Claude Code does", async () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-hooks-claude-home-"));

        try {
            writeFileSync(join(dir, "settings.json"), SafeJSON.stringify({ model: "fixture-model" }));
            await env.testing.withOverrides({ CLAUDE_CONFIG_DIR: dir }, () => {
                expect(claudeSettingsPath()).toBe(join(dir, "settings.json"));
                expect(readModelFromSettings()).toBe("fixture-model");
            });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("nests a call under its harness and session", () => {
        expect(callDir("claude", "sess", "call")).toBe(`${hookDataRoot()}/claude/sess/diff/call`);
    });

    it("exposes the session directory so cleanup is one delete", () => {
        expect(sessionDir("grok", "sess")).toBe(`${hookDataRoot()}/grok/sess`);
    });
});

describe("installHooks", () => {
    function settingsFile(body: unknown): string {
        const path = join(mkdtempSync(join(tmpdir(), "gt-hooks-settings-")), "settings.json");

        writeFileSync(path, SafeJSON.stringify(body));

        return path;
    }

    it("adds one Bash entry per event and never touches the existing ones", () => {
        const path = settingsFile({
            hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "/existing.sh" }] }] },
            model: "keep-me",
        });

        installHooks({ dist: "/dist", settingsPath: path, write: true });

        const after = readSettings(path);

        expect(after.model).toBe("keep-me");
        expect(after.hooks?.PreToolUse?.[0]?.hooks[0]?.command).toBe("/existing.sh");
        expect(after.hooks?.PreToolUse?.[1]?.matcher).toBe("Bash|mcp__genesis-tools__genesis_replace");
        expect(after.hooks?.PreToolUse?.[1]?.hooks.map((hook) => hook.command)).toEqual([
            "bun '/dist/src/agents/bin/hook-pre.ts'",
        ]);
        expect(after.hooks?.PostToolUse?.[0]?.hooks[0]?.command).toBe("bun '/dist/src/agents/bin/hook-diff-post.ts'");
        // The file tools reach the post hook only for the session change log.
        expect(after.hooks?.PostToolUse?.[0]?.matcher).toBe(
            "Bash|Edit|MultiEdit|Write|mcp__genesis-tools__genesis_replace"
        );
    });

    it("wires subagentStatusLine while mods.agentRow is on, removes its own when off, and leaves another one", () => {
        const path = settingsFile({ hooks: {} });

        expect(installHooks({ dist: "/dist", settingsPath: path, write: true, agentRow: true }).added).toContain(
            "subagentStatusLine"
        );
        expect(readSettings(path).subagentStatusLine).toEqual({
            type: "command",
            command: "bun '/dist/src/agents/bin/hook-subagent-line.ts'",
        });

        expect(installHooks({ dist: "/dist", settingsPath: path, write: true, agentRow: false }).removed).toContain(
            "subagentStatusLine"
        );
        expect(readSettings(path).subagentStatusLine).toBeUndefined();

        const theirs = { type: "command", command: "/home/alice/rows.sh" };
        const other = settingsFile({ subagentStatusLine: theirs });

        expect(installHooks({ dist: "/dist", settingsPath: other, write: true, agentRow: true }).subagentLine).toBe(
            "theirs"
        );
        expect(wireSubagentLine({ on: false, write: true, dist: "/dist", settingsPath: other })).toBe("absent");
        expect(readSettings(other).subagentStatusLine).toEqual(theirs);
    });

    it("replaces another subagentStatusLine only when asked, and disable or uninstall puts it back", () => {
        const theirs = { type: "command", command: "/home/alice/rows.sh" };
        const path = settingsFile({ subagentStatusLine: theirs });
        const wire = (on: boolean, replace?: boolean) =>
            wireSubagentLine({ on, write: true, replace, dist: "/dist", settingsPath: path });

        expect(wire(true, true)).toBe("replaced");
        expect(readSettings(path).subagentStatusLine).toEqual(subagentLineFor("/dist"));
        expect(existsSync(`${path}.subagent-line-owned`)).toBe(true);
        // Enabling again finds our own command, so the kept one is not overwritten with ours.
        expect(wire(true, true)).toBe("unchanged");

        expect(wire(false)).toBe("restored");
        expect(readSettings(path).subagentStatusLine).toEqual(theirs);
        expect(existsSync(`${path}.subagent-line-owned`)).toBe(false);

        expect(wire(true, true)).toBe("replaced");
        expect(uninstallHooks({ settingsPath: path, write: true }).removed).toBe(1);
        expect(readSettings(path).subagentStatusLine).toEqual(theirs);
    });

    it("quotes the script path, so a dist under a directory with a space still runs", () => {
        const path = settingsFile({ hooks: {} });

        installHooks({ dist: "/My Home/dist", settingsPath: path, write: true });

        expect(readSettings(path).hooks?.PreToolUse?.[0]?.hooks[0]?.command).toBe(
            "bun '/My Home/dist/src/agents/bin/hook-pre.ts'"
        );
    });

    it("is idempotent: a second install reports unchanged and does not touch the file", () => {
        const path = settingsFile({ hooks: {} });

        installHooks({ dist: "/dist", settingsPath: path, write: true });

        const bytes = readFileSync(path, "utf8");
        const mtime = statSync(path).mtimeMs;
        const second = installHooks({ dist: "/dist", settingsPath: path, write: true });

        expect(second.added).toEqual([]);
        expect(second.updated).toEqual([]);
        expect(second.unchanged).toEqual(["Stop", "PreToolUse", "PostToolUse", "PostToolUseFailure", "SessionEnd"]);
        expect(second.changed).toBe(false);
        expect(readFileSync(path, "utf8")).toBe(bytes);
        // A no-op must be a NO-OP: the earlier version rewrote the file every time.
        expect(statSync(path).mtimeMs).toBe(mtime);
    });

    it("converges on a new dist instead of reporting success and doing nothing", () => {
        const path = settingsFile({ hooks: {} });

        installHooks({ dist: "/dist-A", settingsPath: path, write: true });

        const moved = installHooks({ dist: "/dist-B", settingsPath: path, write: true });
        const after = readFileSync(path, "utf8");

        expect(moved.updated).toEqual(["Stop", "PreToolUse", "PostToolUse", "PostToolUseFailure", "SessionEnd"]);
        expect(moved.changed).toBe(true);
        expect(after).toContain("/dist-B/src/agents/bin/hook-pre.ts");
        expect(after).not.toContain("/dist-A");
    });

    it("migrates an entry left over from an older layout", () => {
        // The two-command PreToolUse this port replaced with one merged entrypoint. The
        // marker-based check saw "something of ours is here" and never migrated it.
        const path = settingsFile({
            hooks: {
                PreToolUse: [
                    {
                        matcher: "Bash",
                        hooks: [
                            { type: "command", command: "bun /dist/src/agents/bin/hook-diff-pre.ts", timeout: 10 },
                            { type: "command", command: "bun /dist/src/agents/bin/hook-guard.ts", timeout: 10 },
                        ],
                    },
                ],
            },
        });
        const result = installHooks({ dist: "/dist", settingsPath: path, write: true });
        const commands = (readSettings(path).hooks?.PreToolUse ?? []).flatMap((entry) =>
            entry.hooks.map((hook) => hook.command)
        );

        expect(result.updated).toContain("PreToolUse");
        expect(commands).toEqual(["bun '/dist/src/agents/bin/hook-pre.ts'"]);
    });

    it("keeps an unrelated entry and its position", () => {
        const path = settingsFile({
            hooks: {
                PreToolUse: [
                    { hooks: [{ type: "command", command: "/first.sh" }] },
                    { hooks: [{ type: "command", command: "/second.sh" }] },
                ],
            },
        });

        installHooks({ dist: "/dist", settingsPath: path, write: true });
        installHooks({ dist: "/dist-B", settingsPath: path, write: true });

        const commands = (readSettings(path).hooks?.PreToolUse ?? []).flatMap((entry) =>
            entry.hooks.map((hook) => hook.command)
        );

        expect(commands).toEqual(["/first.sh", "/second.sh", "bun '/dist-B/src/agents/bin/hook-pre.ts'"]);
    });

    it("writes a backup once, before the first change", () => {
        const path = settingsFile({ hooks: {}, marker: "original" });
        const result = installHooks({ dist: "/dist", settingsPath: path, write: true });

        expect(result.backup).toBe(`${path}.pre-agents-hooks`);
        expect(SafeJSON.parse(readFileSync(result.backup as string, "utf8"))).toEqual({
            hooks: {},
            marker: "original",
        });
    });

    it("uninstall removes exactly what install added", () => {
        const path = settingsFile({
            hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "/existing.sh" }] }] },
        });

        installHooks({ dist: "/dist", settingsPath: path, write: true });

        const removed = uninstallHooks({ settingsPath: path, write: true });
        const after = readSettings(path);

        expect(removed.removed).toBe(5);
        expect(after.hooks?.PreToolUse).toEqual([{ hooks: [{ type: "command", command: "/existing.sh" }] }]);
        expect(after.hooks?.PostToolUse).toEqual([]);
        expect(after.hooks?.SessionEnd).toEqual([]);
    });

    it("doctor's wiring check calls an entry from an older install stale, not installed", () => {
        // What this machine had on 2026-09-24: the post hook on Bash only, from before Edit and
        // Write were recorded, so no file-tool call ever reached the session change log.
        const post = "bun /dist/src/agents/bin/hook-diff-post.ts";
        const path = settingsFile({
            hooks: { PostToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: post, timeout: 15 }] }] },
        });

        expect(wiringStatus({ dist: "/dist", settingsPath: path, decisions: false, unpushed: false })).toEqual({
            state: "stale",
            events: ["PreToolUse", "PostToolUseFailure", "SessionEnd", "PostToolUse"],
        });

        installHooks({ dist: "/dist", settingsPath: path, write: true, decisions: false, unpushed: false });
        expect(wiringStatus({ dist: "/dist", settingsPath: path, decisions: false, unpushed: false })).toEqual({
            state: "installed",
            events: [],
        });
        expect(
            wiringStatus({ dist: "/dist", settingsPath: settingsFile({}), decisions: false, unpushed: false }).state
        ).toBe("missing");
        expect(readSettings(path).hooks?.PostToolUse?.[0]?.matcher).toBe(
            "Bash|Edit|MultiEdit|Write|mcp__genesis-tools__genesis_replace"
        );
    });

    it("keeps Claude Code's Bash diff on while shadow is on", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-hooks-shadow-"));
        const configDir = join(home, ".genesis-tools", "agents");

        mkdirSync(configDir, { recursive: true });

        try {
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
                const configPath = join(configDir, "hooks.json");

                writeFileSync(configPath, SafeJSON.stringify({ shadow: true }));

                const shadowed = settingsFile({ hooks: {}, bashEditDiffEnabled: true });
                const kept = installHooks({ dist: "/dist", settingsPath: shadowed, write: true });

                expect(kept.nativeDiff).toBe("kept");
                expect(readSettings(shadowed).bashEditDiffEnabled).toBe(true);

                writeFileSync(configPath, SafeJSON.stringify({ shadow: false }));

                const live = settingsFile({ hooks: {}, bashEditDiffEnabled: true });
                const turned = installHooks({ dist: "/dist", settingsPath: live, write: true });

                expect(turned.nativeDiff).toBe("turned-off");
                expect(readSettings(live).bashEditDiffEnabled).toBe(false);

                writeFileSync(configPath, SafeJSON.stringify({ shadow: false, diff: { replaceNative: false } }));

                const stood = settingsFile({ hooks: {}, bashEditDiffEnabled: true });
                const alone = installHooks({ dist: "/dist", settingsPath: stood, write: true });

                expect(alone.nativeDiff).toBe("kept");
                expect(readSettings(stood).bashEditDiffEnabled).toBe(true);
            });
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("restores the native diff uninstall took over, and leaves one the user changed", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-hooks-native-restore-"));
        const configDir = join(home, ".genesis-tools", "agents");

        mkdirSync(configDir, { recursive: true });
        writeFileSync(join(configDir, "hooks.json"), SafeJSON.stringify({ shadow: false }));

        try {
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
                const turned = settingsFile({ hooks: {}, bashEditDiffEnabled: true });

                installHooks({ dist: "/dist", settingsPath: turned, write: true });
                expect(readSettings(turned).bashEditDiffEnabled).toBe(false);
                uninstallHooks({ settingsPath: turned, write: true });
                expect(readSettings(turned).bashEditDiffEnabled).toBe(true);

                const absent = settingsFile({ hooks: {} });

                installHooks({ dist: "/dist", settingsPath: absent, write: true });
                expect(readSettings(absent).bashEditDiffEnabled).toBe(false);
                uninstallHooks({ settingsPath: absent, write: true });
                expect(readSettings(absent).bashEditDiffEnabled).toBeUndefined();

                const owned = settingsFile({ hooks: {}, bashEditDiffEnabled: true });

                installHooks({ dist: "/dist", settingsPath: owned, write: true });

                const edited = readSettings(owned);
                edited.bashEditDiffEnabled = true;
                writeJsonFile(owned, edited);
                uninstallHooks({ settingsPath: owned, write: true });
                expect(readSettings(owned).bashEditDiffEnabled).toBe(true);

                const already = settingsFile({ hooks: {}, bashEditDiffEnabled: false });

                installHooks({ dist: "/dist", settingsPath: already, write: true });
                uninstallHooks({ settingsPath: already, write: true });
                expect(readSettings(already).bashEditDiffEnabled).toBe(false);
            });
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it("dry run reports what it would add and writes nothing", () => {
        const path = settingsFile({ hooks: {} });
        const result = installHooks({ dist: "/dist", settingsPath: path, write: false });

        expect(result.added).toEqual(["Stop", "PreToolUse", "PostToolUse", "PostToolUseFailure", "SessionEnd"]);
        expect(result.changed).toBe(true);
        expect(readSettings(path).hooks).toEqual({});
    });
});

describe("nativeDiffState", () => {
    it("reads a broken settings file as the default, and a real value as itself", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-native-diff-"));
        const broken = join(dir, "broken.json");
        const off = join(dir, "off.json");
        const on = join(dir, "on.json");
        const diag = join(dir, "diag.jsonl");

        writeFileSync(broken, "{");
        writeFileSync(off, SafeJSON.stringify({ bashEditDiffEnabled: false }));
        writeFileSync(on, SafeJSON.stringify({ bashEditDiffEnabled: true }));
        setDiagLogPath(diag);

        try {
            expect(nativeDiffState(broken)).toBe("default");
            expect(nativeDiffState(off)).toBe("off");
            expect(nativeDiffState(on)).toBe("on");
            expect(readFileSync(diag, "utf8")).toContain("Could not read the native diff setting");
        } finally {
            setDiagLogPath(defaultLogPath());
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("the hook sections", () => {
    it("SETTABLE_KEYS lists exactly the keys the sections own, each once", () => {
        const owned = HOOK_SECTION_NAMES.flatMap((name) => HOOK_CONFIG_SECTIONS[name].settable);

        expect([...SETTABLE_KEYS].sort()).toEqual([...owned].sort());
        expect(new Set(SETTABLE_KEYS).size).toBe(SETTABLE_KEYS.length);
    });

    it("every plain settable key belongs to exactly one section", () => {
        for (const key of SETTABLE_KEYS.filter((candidate) => !candidate.includes("<"))) {
            const owners: string[] = HOOK_SECTION_NAMES.filter((name) => HOOK_CONFIG_SECTIONS[name].owns(key));
            const lister = HOOK_SECTION_NAMES.find((name) => HOOK_CONFIG_SECTIONS[name].settable.includes(key));

            expect({ key, owners }).toEqual({ key, owners: [lister ?? "none"] });
        }
    });

    it("doctor shows each section's rows in section order", () => {
        const rows = doctorRows(DEFAULT_HOOKS_CONFIG, {
            rules: { builtIn: 3, custom: 1, off: "", perHarness: "" },
            nativeDiff: "off",
            stopHookWired: false,
        });

        expect(rows.map(([label]) => label)).toEqual([
            "guard.enabled",
            "guard rules",
            "rules switched off",
            "rules allowed per harness or model",
            "longCommand",
            "corrected command",
            "contextCapPerSession",
            "quietMinutes",
            "metrics",
            "diff.enabled",
            "diff.maxFiles",
            "diff.standDownWhenNative",
            "native Bash diff",
            "diff per harness",
            "questions per harness",
            "agentsTalk.hint",
            "areaRules",
            "replaceNudge.harnesses.claude.subagentStart",
            "replaceNudge.harnesses.codex.subagentStart",
            "replaceNudge.harnesses.grok.subagentStart",
            "decisions.stopHook",
            "decisions.questionNudge",
            "decisions.chatAnswers",
            "worktreeCleanup.enabled",
            "openPrs",
            "orders",
            "Stop hook",
            "shadow",
            "log",
            "log rotates at",
        ]);
        expect(rows.find(([label]) => label === "guard rules")?.[1]).toBe("3 built-in, 1 custom");
        expect(rows.find(([label]) => label === "rules switched off")?.[1]).toBe("none");
        expect(rows.find(([label]) => label === "areaRules")?.[1]).toBe("write full, agents same");
    });

    it("the default config wires the guard, the diff and the unpushed reminder's Stop entry, and nothing else", () => {
        expect<string[]>([...wantedEntryKinds(DEFAULT_HOOKS_CONFIG, {})].sort()).toEqual(
            ["bash-pre", "diff-post", "diff-post-failure", "session-end", "stop"].sort()
        );
        expect(wantedEntryKinds(DEFAULT_HOOKS_CONFIG, { unpushed: false }).has("stop")).toBe(false);
        expect(wantedEntryKinds(DEFAULT_HOOKS_CONFIG, { questions: true }).has("questions")).toBe(true);
    });
});

describe("applySetting", () => {
    it("flips shadow and leaves everything else alone", () => {
        const next = applySetting(DEFAULT_HOOKS_CONFIG, "shadow", "false");

        expect(next.shadow).toBe(false);
        expect(next.guard.longCommand).toEqual(DEFAULT_HOOKS_CONFIG.guard.longCommand);
        expect(DEFAULT_HOOKS_CONFIG.shadow).toBe(true);
    });

    it("sets a per-rule outcome the resolver then honours", () => {
        const next = applySetting(DEFAULT_HOOKS_CONFIG, "rules.find-from-root", "allow");

        expect(next.guard.default["find-from-root"]).toBe("allow");
        expect(
            evaluateGuard(
                {
                    event: "PreToolUse",
                    tool: "Bash",
                    cwd: "/repo",
                    command: "find ~ -name x",
                    model: "",
                    harness: "claude",
                    caller: "claude",
                    nativeDiffFiles: [],
                    raw: {},
                },
                next
            )
        ).toBeNull();
    });

    it("sets a per-harness outcome", () => {
        const next = applySetting(DEFAULT_HOOKS_CONFIG, "harnesses.grok.find-from-root", "warn");

        expect(next.guard.harnesses.grok?.["find-from-root"]).toBe("warn");
        expect(next.guard.harnesses.grok?.["zsh-glob-qualifier"]).toBe("allow");
    });

    it("lets a user's shipped pattern win over a later shipped one, set now or loaded from the file", () => {
        const next = applySetting(DEFAULT_HOOKS_CONFIG, "models.claude-*.stderr-discarded-then-counted", "warn");
        const outcome = (config: typeof next) =>
            resolveOutcome({
                ruleId: "stderr-discarded-then-counted",
                ruleSeverity: "block",
                kind: "misread",
                harness: "claude",
                model: "claude-opus-5-6",
                command: "ls",
                config: config.guard,
            }).outcome;

        expect(outcome(next)).toBe("warn");
        expect(next.guard.models["claude-*"]?.["exit-code-after-pipeline"]).toBe("allow");
        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-models-")), "hooks.json");
        writeFileSync(
            path,
            SafeJSON.stringify({ guard: { models: { "claude-*": { "stderr-discarded-then-counted": "warn" } } } })
        );
        expect(outcome(loadHooksConfig(path))).toBe("warn");
        expect(outcome(DEFAULT_HOOKS_CONFIG)).toBe("allow");
    });

    it("sets an outcome for a model pattern, dots included, and keeps the shipped ones", () => {
        const next = applySetting(DEFAULT_HOOKS_CONFIG, "models.gpt-6.3*.find-from-root", "warn");
        const back = applySetting(next, "models.*opus*.stderr-discarded-then-counted", "warn");

        expect(back.guard.models["gpt-6.3*"]).toEqual({ "find-from-root": "warn" });
        expect(back.guard.models["*opus*"]).toEqual({ "stderr-discarded-then-counted": "warn" });
        expect(DEFAULT_HOOKS_CONFIG.guard.models["*opus*"]).toEqual({ "stderr-discarded-then-counted": "allow" });
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "models.*opus*.nope", "allow")).toThrow("no such rule");
    });

    it("refuses an unknown rule, an unknown harness, an unknown key and a bad value", () => {
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "rules.nope", "allow")).toThrow("no such rule");
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "harnesses.nope.find-from-root", "allow")).toThrow(
            "no such harness"
        );
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "nonsense", "1")).toThrow("unknown key");
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "shadow", "maybe")).toThrow("true or false");
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "rules.find-from-root", "loud")).toThrow("takes one of");
    });

    it("diff.commandLines and mods.diff.fullDiff are set, checked and loaded", () => {
        expect(DEFAULT_HOOKS_CONFIG.diff.commandLines).toBe(3);
        expect(DEFAULT_HOOKS_CONFIG.mods.diff.fullDiff).toBe(true);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "diff.commandLines", "0").diff.commandLines).toBe(0);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "mods.diff.fullDiff", "false").mods.diff.fullDiff).toBe(false);
        // The flat key of before 2026-10-23 is an alias.
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "mods.fullDiff", "false").mods.diff.fullDiff).toBe(false);
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "diff.commandLines", "-1")).toThrow();
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "mods.diff.fullDiff", "off")).toThrow("true or false");

        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-mods-")), "hooks.json");

        writeFileSync(path, SafeJSON.stringify({ diff: { commandLines: 5 }, mods: { diff: { fullDiff: false } } }));
        expect(loadHooksConfig(path).diff.commandLines).toBe(5);
        expect(loadHooksConfig(path).mods.diff.fullDiff).toBe(false);
    });

    it("mods.idleCompact.* are set, checked and loaded, and the flat keys of before still read", () => {
        expect(DEFAULT_HOOKS_CONFIG.mods.idleCompact.minutes).toBe(56);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "mods.idleCompact", "false").mods.idleCompact.enabled).toBe(false);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "mods.idleCompact.minutes", "50").mods.idleCompact.minutes).toBe(50);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "mods.idleCompactMinTokens", "0").mods.idleCompact.minTokens).toBe(0);
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "mods.idleCompact.minutes", "60")).toThrow("1 to 59");

        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-idle-")), "hooks.json");

        writeFileSync(
            path,
            SafeJSON.stringify({ mods: { idleCompact: false, idleCompactMinutes: 75, idleCompactMinTokens: 1000 } })
        );
        expect(loadHooksConfig(path).mods.idleCompact).toEqual({ enabled: false, minutes: 56, minTokens: 1000 });
    });

    it("the other mods keys are set and checked by the type of their default", () => {
        const set = (key: string, value: string) => applySetting(DEFAULT_HOOKS_CONFIG, key, value).mods;

        expect(set("mods.agentModel.format", "short").agentModel).toEqual({ enabled: false, format: "short" });
        expect(() => set("mods.agentModel.format", "tiny")).toThrow("label, short or version");
        expect(set("mods.agentRow.effort", "false").agentRow).toEqual({
            enabled: false,
            format: "version",
            effort: false,
        });
        expect(set("mods.git.labels", "minimal").git).toEqual({
            enabled: false,
            labels: "minimal",
            checkouts: 3,
            cwd: "touched",
            expand: "first",
            name: "repo-folder",
            earlier: "show",
        });
        expect(set("mods.git.expand", "all").git.expand).toBe("all");
        expect(set("mods.git.name", "folder").git.name).toBe("folder");
        expect(() => set("mods.git.name", "path")).toThrow("repo-folder, repo or folder");
        expect(set("mods.git.earlier", "hide").git.earlier).toBe("hide");
        expect(() => set("mods.git.earlier", "off")).toThrow("show or hide");
        expect(() => set("mods.git.expand", "some")).toThrow("first, all or none");
        expect(() => set("mods.git.labels", "short")).toThrow("full or minimal");
        expect(set("mods.decisions.chip", "waiting").decisions).toEqual({
            enabled: false,
            chip: "waiting",
            expand: "waiting",
            history: "collapsed",
            enter: "stage-then-send",
        });
        expect(set("mods.decisions.history", "shown").decisions.history).toBe("shown");
        expect(set("mods.decisions.enter", "stage").decisions.enter).toBe("stage");
        expect(() => set("mods.decisions.enter", "send")).toThrow("stage-then-send or stage");
        expect(() => set("mods.decisions.expand", "unread")).toThrow("waiting, all or none");
        expect(set("mods.inbox", "true").inbox).toEqual({ enabled: true, chip: "any", expand: "none" });
        expect(set("mods.inbox.expand", "unread").inbox.expand).toBe("unread");
        expect(() => set("mods.inbox.chip", "waiting")).toThrow("any, unread or off");
        expect(set("mods.git.checkouts", "2").git.checkouts).toBe(2);
        expect(() => set("mods.git.checkouts", "9")).toThrow("1 to 6");
        expect(set("mods.git.cwd", "always").git.cwd).toBe("always");
        expect(() => set("mods.git.cwd", "never")).toThrow("touched or always");
        expect(set("mods.sidebar.hints", "false").sidebar).toEqual({
            hints: false,
            feedback: "line",
            focus: "command",
        });
        expect(set("mods.sidebar.focus", "never").sidebar.focus).toBe("never");
        expect(set("mods.stall.action", "auto").stall).toEqual({ enabled: false, action: "auto", minutes: 5 });
        expect(() => set("mods.stall.action", "nag")).toThrow("button or auto");
        expect(set("mods.stall.minutes", "15").stall.minutes).toBe(15);
        expect(() => set("mods.stall.minutes", "500")).toThrow("1 to 120");
        expect(() => set("mods.sidebar.focus", "sometimes")).toThrow("command, always or never");
        expect(set("mods.sidebar.feedback", "both").sidebar.feedback).toBe("both");
        expect(() => set("mods.sidebar.feedback", "popup")).toThrow("line, toast or both");
        expect(set("mods.links", "true").links.enabled).toBe(true);
        expect(set("mods.cacheBand.warnMinutes", "15").cacheBand.warnMinutes).toBe(15);
        expect(() => set("mods.cacheBand.warnMinutes", "75")).toThrow("1 to 59");
        expect(set("mods.cacheBand.cautionMinutes", "30").cacheBand.cautionMinutes).toBe(30);
        expect(set("mods.hooks.dedupe", "true").hooks).toEqual({ tokens: false, dedupe: true, metrics: true });
        expect(set("mods.hooks.metrics", "false").hooks.metrics).toBe(false);
        expect(() => set("mods.nonsense.enabled", "true")).toThrow("Unknown mods key");
        expect(() => set("mods.links.colour", "red")).toThrow("Unknown mods key");
    });

    it("mods.diff.foldAfterLines: 20 by default, 0 never folds, and a value past 10,000 or below 0 is refused", () => {
        const set = (value: string) => applySetting(DEFAULT_HOOKS_CONFIG, "mods.diff.foldAfterLines", value).mods.diff;
        const problems: string[] = [];

        expect(DEFAULT_HOOKS_CONFIG.mods.diff.foldAfterLines).toBe(20);
        expect(set("40").foldAfterLines).toBe(40);
        expect(set("0").foldAfterLines).toBe(0);
        expect(() => set("-1")).toThrow("at least 0");
        expect(() => set("10001")).toThrow("0 to 10000");
        expect(() => set("many")).toThrow("whole number");
        expect(HOOK_CONFIG_SECTIONS.mods.merge({ diff: { foldAfterLines: 12.5 } }, problems).diff.foldAfterLines).toBe(
            20
        );
        expect(problems).toHaveLength(1);
    });

    it("mods.codemode.writes: full by default, set by its key or the old mods.diff.scriptWrites, anything else refused", () => {
        const set = (key: string, value: string) => applySetting(DEFAULT_HOOKS_CONFIG, key, value).mods;
        const problems: string[] = [];

        expect(DEFAULT_HOOKS_CONFIG.mods.codemode.writes).toBe("full");
        expect(set("mods.codemode.writes", "line").codemode.writes).toBe("line");
        expect(set("mods.codemode.writes", "full").codemode.writes).toBe("full");
        // The key of before 2026-12-07 still sets it, and the next write stores the new key only.
        const old = set("mods.diff.scriptWrites", "line");
        expect(old.codemode.writes).toBe("line");
        expect("scriptWrites" in old.diff).toBe(false);
        expect(() => set("mods.codemode.writes", "short")).toThrow("full or line");
        expect(HOOK_CONFIG_SECTIONS.mods.merge({ codemode: { writes: 3 } }, problems).codemode.writes).toBe("full");
        // A file written before the move keeps its value until the next write.
        expect(HOOK_CONFIG_SECTIONS.mods.merge({ diff: { scriptWrites: "line" } }, problems).codemode.writes).toBe(
            "line"
        );
        expect(
            HOOK_CONFIG_SECTIONS.mods.merge({ diff: { scriptWrites: "line" }, codemode: { writes: "full" } }, problems)
                .codemode.writes
        ).toBe("full");
        // A broken new value does not hide a valid old one.
        expect(
            HOOK_CONFIG_SECTIONS.mods.merge({ diff: { scriptWrites: "line" }, codemode: { writes: 3 } }, problems)
                .codemode.writes
        ).toBe("line");
    });

    it("mods.codemode: off by default, its choices and numbers checked", () => {
        const set = (key: string, value: string) => applySetting(DEFAULT_HOOKS_CONFIG, key, value).mods.codemode;
        const problems: string[] = [];

        expect(DEFAULT_HOOKS_CONFIG.mods.codemode).toEqual({
            enabled: false,
            side: "first",
            probes: "line",
            paths: "relative",
            fold: "auto",
            foldAt: 5,
            repeatAt: 4,
            spinner: true,
            hint: "once",
            errors: "line",
            writes: "full",
            breaks: "shown",
            results: "line",
            openResult: "click",
            resultLines: 100,
            rows: "label",
            code: "open",
            codeLines: 5,
            codeWrap: "cut",
            codeColors: "mod",
            mark: "dot",
        });
        expect(set("mods.codemode.enabled", "true").enabled).toBe(true);
        expect(set("mods.codemode.breaks", "writes").breaks).toBe("writes");
        expect(() => set("mods.codemode.breaks", "all")).toThrow("shown, writes or none");
        expect(set("mods.codemode.results", "full").results).toBe("full");
        expect(set("mods.codemode.openResult", "off").openResult).toBe("off");
        expect(() => set("mods.codemode.openResult", "hover")).toThrow("click or off");
        expect(set("mods.codemode.resultLines", "500").resultLines).toBe(500);
        expect(() => set("mods.codemode.resultLines", "0")).toThrow("at least 1");
        expect(set("mods.codemode.rows", "engine").rows).toBe("engine");
        expect(set("mods.codemode.code", "summary").code).toBe("summary");
        expect(set("mods.codemode.mark", "none").mark).toBe("none");
        expect(set("mods.codemode.codeLines", "12").codeLines).toBe(12);
        expect(set("mods.codemode.codeWrap", "wrap").codeWrap).toBe("wrap");
        expect(() => set("mods.codemode.codeWrap", "fold")).toThrow("cut or wrap");
        expect(set("mods.codemode.codeColors", "engine").codeColors).toBe("engine");
        expect(() => set("mods.codemode.codeColors", "none")).toThrow("mod or engine");
        expect(set("mods.codemode.side", "none").side).toBe("none");
        expect(set("mods.codemode.fold", "never").fold).toBe("never");
        expect(set("mods.codemode.repeatAt", "0").repeatAt).toBe(0);
        expect(() => set("mods.codemode.side", "left")).toThrow("first, all or none");
        expect(() => set("mods.codemode.foldAt", "1")).toThrow("at least 2");
        expect(
            HOOK_CONFIG_SECTIONS.mods.merge({ codemode: { fold: "sometimes", foldAt: 5000 } }, problems).codemode
        ).toMatchObject({
            fold: "auto",
            foldAt: 5,
        });
    });

    it("mods.view: the 🔧 chip on, groups folded, the head of a message, and only their named values", () => {
        const set = (key: string, value: string) => applySetting(DEFAULT_HOOKS_CONFIG, key, value).mods.view;
        const problems: string[] = [];

        expect(DEFAULT_HOOKS_CONFIG.mods.view).toEqual({
            enabled: true,
            groups: "fold",
            messages: "head",
            injected: true,
            thinking: "head",
            sendRow: "label",
        });
        expect(set("mods.view.injected", "false").injected).toBe(false);
        expect(set("mods.view.thinking", "full").thinking).toBe("full");
        expect(set("mods.view.sendRow", "engine").sendRow).toBe("engine");
        expect(() => set("mods.view.thinking", "shown")).toThrow("hidden, head or full");
        expect(set("mods.view.enabled", "false").enabled).toBe(false);
        expect(set("mods.view.groups", "unfold").groups).toBe("unfold");
        expect(set("mods.view.messages", "full").messages).toBe("full");
        expect(() => set("mods.view.groups", "open")).toThrow("fold or unfold");
        expect(() => set("mods.view.messages", "all")).toThrow("line, head or full");
        expect(HOOK_CONFIG_SECTIONS.mods.merge({ view: { groups: 1, messages: "x" } }, problems).view).toEqual(
            DEFAULT_HOOKS_CONFIG.mods.view
        );
    });

    it("mods.resumeGuard: off by default, bounded, and set by a named value or any number in range", () => {
        const set = (key: string, value: string) => applySetting(DEFAULT_HOOKS_CONFIG, key, value).mods.resumeGuard;

        expect(DEFAULT_HOOKS_CONFIG.mods.resumeGuard).toEqual({
            enabled: false,
            idleSeconds: 295,
            minTokens: 150_000,
            teammates: true,
        });
        expect(set("mods.resumeGuard", "true").enabled).toBe(true);
        expect(set("mods.resumeGuard.teammates", "false").teammates).toBe(false);
        expect(set("mods.resumeGuard.minTokens", "only-large").minTokens).toBe(300_000);
        expect(set("mods.resumeGuard.idleSeconds", "sure-miss").idleSeconds).toBe(330);
        expect(set("mods.resumeGuard.minTokens", "120000").minTokens).toBe(120_000);
        expect(() => set("mods.resumeGuard.minTokens", "huge")).toThrow(
            "recommended (150000), lean-agents (100000), fewer-refusals (200000) or only-large (300000)"
        );
        expect(() => set("mods.resumeGuard.idleSeconds", "30")).toThrow("at least 60");
        expect(() => set("mods.resumeGuard.idleSeconds", "4000")).toThrow("60 to 3600");
        expect(() => set("mods.resumeGuard.minTokens", "3000000")).toThrow("20000 to 2000000");

        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-resume-")), "hooks.json");
        const problems: string[] = [];

        writeFileSync(
            path,
            SafeJSON.stringify({ mods: { resumeGuard: { enabled: "yes", idleSeconds: 10, minTokens: 9_000_000 } } })
        );
        expect(loadHooksConfig(path).mods.resumeGuard).toEqual(DEFAULT_HOOKS_CONFIG.mods.resumeGuard);
        HOOK_CONFIG_SECTIONS.mods.merge({ resumeGuard: { idleSeconds: "300" } }, problems);
        expect(problems).toEqual([
            'mods.resumeGuard.idleSeconds is "300", not a whole number of at least 60; using 295',
        ]);
    });

    it("config describe: a key's value, default and named values; a key with none or no single value", () => {
        const config = applySetting(DEFAULT_HOOKS_CONFIG, "mods.resumeGuard.minTokens", "fewer-refusals");
        const described = describeSetting(config, "mods.resumeGuard.minTokens");

        expect(described).toMatchObject({ value: 200_000, defaultValue: 150_000, named: "fewer-refusals" });
        expect(described.presets.map((preset) => preset.name)).toEqual([
            "recommended",
            "lean-agents",
            "fewer-refusals",
            "only-large",
        ]);
        expect(describeSetting(config, "mods.resumeGuard.idleSeconds").named).toBe("recommended");
        expect(describeSetting(config, "mods.stall.minutes")).toEqual({
            key: "mods.stall.minutes",
            value: 5,
            defaultValue: 5,
            presets: [],
        });
        expect(() => describeSetting(config, "mods.resumeGuard")).toThrow("No single setting");
        expect(() => describeSetting(config, "mods.nothing.here")).toThrow("No single setting");
        // An unset per-harness key shows the shared value it takes; a set one shows its own.
        expect(describeSetting(DEFAULT_HOOKS_CONFIG, "areaRules.harnesses.codex.write")).toMatchObject({
            value: "full",
            defaultValue: "full",
        });
        const codexPointer = applySetting(DEFAULT_HOOKS_CONFIG, "areaRules.harnesses.codex.write", "pointer");
        expect(describeSetting(codexPointer, "areaRules.harnesses.codex.write").value).toBe("pointer");
    });

    it("reads the mods plugin's row from claude plugin list --json", () => {
        const listed = SafeJSON.stringify([
            { id: "other@somewhere", enabled: true },
            { id: MODS_PLUGIN, enabled: false, scope: "user", version: "1.0.0", readFromFolder: "/repo/plugins/x" },
        ]);

        expect(modsPluginState(listed)).toEqual({
            installed: true,
            enabled: false,
            scope: "user",
            version: "1.0.0",
            readFrom: "/repo/plugins/x",
        });
        expect(modsPluginState("[]")).toEqual({ installed: false, enabled: false });
        expect(modsPluginState("not json")).toEqual({ installed: false, enabled: false });
    });

    it("lets only the strongest settings file that names the mods plugin turn it off", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-mods-settings-"));
        const local = join(dir, "settings.local.json");
        const user = join(dir, "settings.json");
        const named = (on: boolean) => SafeJSON.stringify({ enabledPlugins: { [MODS_PLUGIN]: on } });

        const debug = spyOn(logger, "debug");

        // A project, local or --plugin-dir load leaves the user settings silent: the session's mark decides.
        expect(modsPluginDisabled([local, user])).toBe(false);
        // Missing settings files are the normal case in every hook process and log nothing.
        expect(debug).not.toHaveBeenCalled();
        writeFileSync(user, named(true));
        writeFileSync(local, named(false));
        expect(modsPluginDisabled([local, user])).toBe(true);
        writeFileSync(local, named(true));
        writeFileSync(user, named(false));
        expect(modsPluginDisabled([local, user])).toBe(false);
        writeFileSync(local, "not json");
        expect(modsPluginDisabled([local, user])).toBe(true);
        // The control: a file that exists but does not parse is still logged.
        expect(debug).toHaveBeenCalledTimes(1);
        debug.mockRestore();
    });

    it("mods watch adds the mods folder to CLAUDE_CODE_PLUGIN_DIRS and takes it out again, keeping the rest", () => {
        const folder = "/repo/plugins/genesis-tools-mods";
        const settings = { model: "opus", env: { OTHER: "1", CLAUDE_CODE_PLUGIN_DIRS: "/a/one" } };
        const on = withModsWatch(settings, folder, true);

        expect(pluginDirsOf(on)).toEqual(["/a/one", folder]);
        expect(modsWatched(on)).toBe(true);
        expect(withModsWatch(on, folder, true)).toEqual(on);
        expect(on.model).toBe("opus");

        const off = withModsWatch(on, folder, false);

        expect(off).toEqual(settings);
        expect(withModsWatch({ env: { CLAUDE_CODE_PLUGIN_DIRS: `${folder}/` } }, folder, false)).toEqual({});
        expect(modsWatched({})).toBe(false);

        const dir = mkdtempSync(join(tmpdir(), "gt-mods-watch-"));
        const path = join(dir, "settings.json");

        // A watched load names no enabledPlugins entry, so it never turns the mod off.
        writeFileSync(path, SafeJSON.stringify(on));
        expect(modsPluginDisabled([path])).toBe(false);
    });

    it("mods status reads hot reload as unknown, not a crash, when the settings file is not JSON", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-mods-state-"));
        const path = join(dir, "settings.json");

        expect(modsWatchState(path)).toBe(false);
        writeFileSync(
            path,
            SafeJSON.stringify({ env: { CLAUDE_CODE_PLUGIN_DIRS: "/repo/plugins/genesis-tools-mods" } })
        );
        expect(modsWatchState(path)).toBe(true);
        writeFileSync(path, "{not json");
        expect(modsWatchState(path)).toBeUndefined();
    });

    it("agentsTalk.hint is a boolean switch that ships on and survives a load", () => {
        expect(DEFAULT_HOOKS_CONFIG.agentsTalk.hint).toBe(true);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "agentsTalk.hint", "false").agentsTalk.hint).toBe(false);
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "agentsTalk.hint", "off")).toThrow("true or false");

        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-hint-")), "hooks.json");

        writeFileSync(path, SafeJSON.stringify({ agentsTalk: { hint: false } }));
        expect(loadHooksConfig(path).agentsTalk.hint).toBe(false);
        writeFileSync(path, SafeJSON.stringify({ agentsTalk: { hint: "no" } }));
        expect(loadHooksConfig(path).agentsTalk.hint).toBe(true);
    });

    it("areaRules: per-harness levels, named values, the plugin hook's own reader agrees", () => {
        expect(DEFAULT_HOOKS_CONFIG.areaRules).toEqual(AREA_RULES_DEFAULTS);
        expect(DEFAULT_HOOKS_CONFIG.areaRules.harnesses.claude).toEqual({});

        const quiet = applySetting(DEFAULT_HOOKS_CONFIG, "areaRules.harnesses.claude.write", "pointer");
        expect(quiet.areaRules.harnesses.claude).toEqual({ write: "pointer" });
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "areaRules.agents", "off").areaRules.agents).toBe("off");
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "areaRules.write", "off").areaRules.write).toBe("off");
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "areaRules.write", "same")).toThrow("full, pointer or off");
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "areaRules.agents", "full")).toThrow("same, pointer or off");
        // A read gets nothing, so there is no read level to set.
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "areaRules.read", "full")).toThrow("unknown key");
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "areaRules.harnesses.vim.write", "full")).toThrow(
            "unknown key"
        );

        const described = describeSetting(quiet, "areaRules.harnesses.claude.write");
        expect(described).toMatchObject({ value: "pointer", defaultValue: "full", named: "pointer" });
        expect(described.presets.map((preset) => preset.name)).toEqual(["full", "pointer", "off"]);
        expect(describeSetting(DEFAULT_HOOKS_CONFIG, "areaRules.agents").presets).toHaveLength(3);

        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-area-")), "hooks.json");
        const stored = {
            areaRules: {
                read: "pointer",
                write: "loud",
                agents: "pointer",
                harnesses: { codex: { write: "pointer" }, claude: 3 },
            },
        };
        writeFileSync(path, SafeJSON.stringify(stored));
        const loaded = loadHooksConfig(path).areaRules;
        expect(loaded).toEqual({
            ...AREA_RULES_DEFAULTS,
            agents: "pointer",
            harnesses: { ...AREA_RULES_DEFAULTS.harnesses, codex: { write: "pointer" } },
        });
        // The `read` key of the first version is ignored without a problem; a bad `write` is named.
        expect(lastConfigProblems()).toEqual(['areaRules.write is "loud", not full, pointer or off; ignored']);
        expect(mergeAreaRules(stored)).toEqual(loaded);
    });

    it("refuses a count outside its domain, in set and on load alike", () => {
        for (const [key, value] of [
            ["diff.maxFiles", "-1"],
            ["diff.maxFiles", "2.5"],
            ["diff.maxMessageChars", "0"],
            ["guard.longCommand.lines", ""],
            ["guard.contextCapPerSession", "-1"],
        ]) {
            expect(() => applySetting(DEFAULT_HOOKS_CONFIG, key, value)).toThrow("whole number");
        }

        // An MB cap is a size, not a count: a fraction is valid, zero or less is not.
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "maxLogMB", "0")).toThrow("greater than 0");
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "diff.maxCaptureFileMB", "-1")).toThrow("greater than 0");
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "diff.maxCaptureFileMB", "0.5").diff.maxCaptureFileMB).toBe(0.5);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "guard.contextCapPerSession", "0").guard.contextCapPerSession).toBe(
            0
        );

        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-domain-")), "hooks.json");

        writeFileSync(
            path,
            SafeJSON.stringify({ maxLogMB: -1, diff: { maxFiles: 2.5, contextLines: 0, maxCaptureFileMB: 0.5 } })
        );

        const loaded = loadHooksConfig(path);
        expect(loaded.maxLogMB).toBe(DEFAULT_HOOKS_CONFIG.maxLogMB);
        expect(loaded.diff.maxFiles).toBe(DEFAULT_HOOKS_CONFIG.diff.maxFiles);
        expect(loaded.diff.contextLines).toBe(0);
        expect(loaded.diff.maxCaptureFileMB).toBe(0.5);
    });

    it("caps a clone apart from a copy, and a file written before the clone cap existed follows its default", () => {
        // The copy caps keep their values: they bound bytes the pre phase writes on a volume that cannot clone.
        // The clone cap is new, 2 MB: the most the post phase can still diff and log whole (see config.ts).
        expect(DEFAULT_HOOKS_CONFIG.diff.clone).toEqual({ maxFileMB: 2 });
        expect(DEFAULT_HOOKS_CONFIG.diff.maxCaptureFileMB).toBe(0.256);
        expect(DEFAULT_HOOKS_CONFIG.diff.maxCaptureMB).toBe(8);
        expect(DEFAULT_HOOKS_CONFIG.diff.maxNamedPathMB).toBe(2);
        expect(DEFAULT_HOOKS_CONFIG.diff.maxNamedPaths).toBe(8);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "diff.clone.maxFileMB", "4").diff.clone).toEqual({ maxFileMB: 4 });
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "diff.clone.maxFileMB", "0")).toThrow("greater than 0");

        const dir = mkdtempSync(join(tmpdir(), "gt-cfg-clone-"));
        const older = join(dir, "older.json");
        const tuned = join(dir, "tuned.json");
        // A file the CLI wrote before 2026-11-01: every setting plus that day's shipped copy, neither with `clone`.
        const { clone: _clone, ...diffBefore } = DEFAULT_HOOKS_CONFIG.diff;

        writeFileSync(older, SafeJSON.stringify({ diff: diffBefore, [SHIPPED_DEFAULTS_KEY]: { diff: diffBefore } }));
        writeFileSync(tuned, SafeJSON.stringify({ diff: { clone: { maxFileMB: 0.5 } } }));

        expect(loadHooksConfig(older).diff.clone).toEqual({ maxFileMB: 2 });
        expect(loadHooksConfig(older).diff.maxCaptureFileMB).toBe(0.256);
        expect(loadHooksConfig(tuned).diff.clone).toEqual({ maxFileMB: 0.5 });
        rmSync(dir, { recursive: true, force: true });
    });
});

describe("collectStaleCaptures", () => {
    function tree(): string {
        const root = mkdtempSync(join(tmpdir(), "gt-hooks-gc-"));

        // The layout capturePre writes: root N's dirty files under `<call>/<n>/`.
        for (const call of ["old", "new"]) {
            const dir = join(root, "claude", "sess-a", "diff", call);

            mkdirSync(join(dir, "1"), { recursive: true });
            writeFileSync(join(dir, "1", "kept.ts"), "x".repeat(100));
        }

        const other = join(root, "claude", "sess-b", "diff", "call");

        mkdirSync(join(other, "1"), { recursive: true });
        writeFileSync(join(other, "1", "kept.ts"), "y".repeat(50));
        utimesSync(join(root, "claude", "sess-a", "diff", "old"), new Date(0), new Date(0));

        return root;
    }

    it("removes a capture past the horizon and keeps a live one", () => {
        const root = tree();
        const result = collectStaleCaptures({ now: Date.now(), horizonMs: 3_600_000, root, write: true });

        expect(result.removed.map((entry) => entry.path.split("/").at(-1))).toEqual(["old"]);
        expect(result.kept).toBe(2);
        expect(existsSync(join(root, "claude", "sess-a", "diff", "new"))).toBe(true);
        expect(existsSync(join(root, "claude", "sess-a", "diff", "old"))).toBe(false);

        rmSync(root, { recursive: true, force: true });
    });

    it("a dry run reports the same set and deletes nothing", () => {
        const root = tree();
        // A capture stores a repository's symlink as a link: it weighs its own few bytes, not its target's.
        const elsewhere = mkdtempSync(join(tmpdir(), "gt-hooks-gc-target-"));
        const target = join(elsewhere, "big.bin");

        writeFileSync(target, "z".repeat(5000));
        symlinkSync(target, join(root, "claude", "sess-a", "diff", "old", "1", "link.bin"));

        const result = collectStaleCaptures({ now: Date.now(), horizonMs: 3_600_000, root });

        expect(result.removed).toHaveLength(1);
        expect(result.bytes).toBe(100 + target.length);
        expect(existsSync(join(root, "claude", "sess-a", "diff", "old"))).toBe(true);

        rmSync(root, { recursive: true, force: true });
        rmSync(elsewhere, { recursive: true, force: true });
    });

    it("removes a capture whose post phase never ran after an hour, and keeps a background call's until the horizon", () => {
        // A foreground Bash call ends within its timeout (10 minutes in Claude Code), so a capture an hour old with
        // no `background.json` belongs to a call whose post phase never ran: an interrupted turn, a killed hook.
        // A background call's capture waits for its task, which can run for hours.
        const root = mkdtempSync(join(tmpdir(), "gt-hooks-gc-abandoned-"));
        const past = new Date(Date.now() - 2 * 3_600_000);
        const call = (name: string) => join(root, "claude", "sess", "diff", name);

        for (const name of ["abandoned", "background", "live"]) {
            mkdirSync(join(call(name), "1"), { recursive: true });
            writeFileSync(join(call(name), "1", "kept.ts"), "x");
        }

        writeFileSync(join(call("background"), "background.json"), "{}");
        utimesSync(call("abandoned"), past, past);
        utimesSync(call("background"), past, past);

        const result = collectStaleCaptures({ now: Date.now(), abandonedMs: 3_600_000, root, write: true });

        expect(result.removed.map((entry) => entry.path)).toEqual([call("abandoned")]);
        expect(existsSync(call("background"))).toBe(true);
        expect(existsSync(call("live"))).toBe(true);

        rmSync(root, { recursive: true, force: true });
    });

    it("sweeps from the post phase at most once per interval, by a stamp beside the data root", () => {
        const base = mkdtempSync(join(tmpdir(), "gt-hooks-gc-sweep-"));
        const root = join(base, "data");
        const stamp = join(base, "sweep.stamp");
        const abandoned = (name: string) => {
            const dir = join(root, "claude", "sess", "diff", name);
            const past = new Date(Date.now() - 2 * 3_600_000);

            mkdirSync(dir, { recursive: true });
            utimesSync(dir, past, past);
            return dir;
        };
        const first = abandoned("one");
        const now = Date.now();

        expect(sweepAbandonedCaptures({ now, root, stamp })?.removed.map((entry) => entry.path)).toEqual([first]);

        const second = abandoned("two");

        // Within the interval: one `stat` of the stamp, no walk.
        expect(sweepAbandonedCaptures({ now: now + 60_000, root, stamp })).toBeNull();
        expect(existsSync(second)).toBe(true);
        expect(
            sweepAbandonedCaptures({ now: now + 11 * 60_000, root, stamp })?.removed.map((entry) => entry.path)
        ).toEqual([second]);

        rmSync(base, { recursive: true, force: true });
    });

    it("keeps a background capture a post phase is diffing, though its marker is now background.taken", () => {
        // `flushDeferred` renames `background.json` to `background.taken` before it diffs. A sweep that read the
        // capture's old age and then found no `background.json` gave it the one-hour limit and removed it mid-diff.
        const root = mkdtempSync(join(tmpdir(), "gt-hooks-gc-taken-"));
        const past = new Date(Date.now() - 2 * 3_600_000);
        const taking = join(root, "claude", "sess", "diff", "taking");

        mkdirSync(join(taking, "1"), { recursive: true });
        writeFileSync(join(taking, "1", "kept.ts"), "x");
        writeFileSync(join(taking, "background.taken"), "{}");
        utimesSync(taking, past, past);

        const result = collectStaleCaptures({ now: Date.now(), abandonedMs: 3_600_000, root, write: true });

        expect(result.removed).toEqual([]);
        expect(existsSync(taking)).toBe(true);

        rmSync(root, { recursive: true, force: true });
    });

    it("sweeps a capture it cannot list instead of throwing out of the post phase", () => {
        // Stands in for a capture another sweep removed between this one's `stat` and its size walk: the walk's first
        // `readdir` threw, and the exception ended the post hook. A plain file fails that `readdir` every time.
        const root = mkdtempSync(join(tmpdir(), "gt-hooks-gc-unlisted-"));
        const past = new Date(Date.now() - 2 * 3_600_000);
        const odd = join(root, "claude", "sess", "diff", "odd");

        mkdirSync(join(root, "claude", "sess", "diff"), { recursive: true });
        writeFileSync(odd, "not a folder");
        utimesSync(odd, past, past);

        const result = collectStaleCaptures({ now: Date.now(), abandonedMs: 3_600_000, root, write: true });

        expect(result.removed.map((entry) => entry.path)).toEqual([odd]);
        expect(existsSync(odd)).toBe(false);

        rmSync(root, { recursive: true, force: true });
    });

    it("does not sweep while another post phase holds the claim, and clears a claim its holder left behind", () => {
        const base = mkdtempSync(join(tmpdir(), "gt-hooks-gc-claim-"));
        const root = join(base, "data");
        const stamp = join(base, "sweep.stamp");
        const capture = join(root, "claude", "sess", "diff", "abandoned");
        const past = new Date(Date.now() - 2 * 3_600_000);

        mkdirSync(capture, { recursive: true });
        utimesSync(capture, past, past);
        writeFileSync(`${stamp}.claim`, "");

        // Held: no walk, and the stamp stays unwritten, so the holder's sweep is the one that counts.
        expect(sweepAbandonedCaptures({ now: Date.now(), root, stamp })).toBeNull();
        expect(existsSync(capture)).toBe(true);
        expect(existsSync(stamp)).toBe(false);

        // Left behind by a post phase that died mid-sweep: cleared now, and the next post phase sweeps.
        utimesSync(`${stamp}.claim`, past, past);
        expect(sweepAbandonedCaptures({ now: Date.now(), root, stamp })).toBeNull();
        expect(existsSync(`${stamp}.claim`)).toBe(false);
        expect(sweepAbandonedCaptures({ now: Date.now(), root, stamp })?.removed.map((entry) => entry.path)).toEqual([
            capture,
        ]);
        expect(existsSync(`${stamp}.claim`)).toBe(false);

        rmSync(base, { recursive: true, force: true });
    });

    it("of the post phases of a parallel batch that all find the sweep due, exactly one sweeps", async () => {
        // Writing the stamp before the walk did not stop them: every phase that read the stamp before the first
        // write swept too, and two walks over one capture could both size it while the other removed it.
        const base = mkdtempSync(join(tmpdir(), "gt-hooks-gc-batch-"));
        const home = mkdtempSync(join(tmpdir(), "gt-hooks-gc-batch-home-"));
        const root = join(base, "data");
        const stamp = join(base, "sweep.stamp");
        const past = new Date(Date.now() - 2 * 3_600_000);

        for (let index = 0; index < 50; index++) {
            const capture = join(root, "claude", "sess", "diff", `abandoned-${index}`);

            mkdirSync(join(capture, "1"), { recursive: true });
            writeFileSync(join(capture, "1", "kept.ts"), "x");
            utimesSync(capture, past, past);
        }

        const worker = join(import.meta.dir, "gc.test-worker.ts");
        const startAt = String(Date.now() + 1000);
        const children = Array.from({ length: 4 }, () =>
            Bun.spawn([process.execPath, worker, root, stamp, startAt], {
                stdout: "pipe",
                stderr: "pipe",
                env: { ...process.env, GENESIS_TOOLS_HOME: home },
            })
        );
        const outcomes: string[] = [];

        for (const child of children) {
            const [stdout, stderr, code] = await Promise.all([
                new Response(child.stdout).text(),
                new Response(child.stderr).text(),
                child.exited,
            ]);

            expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
            outcomes.push(stdout);
        }

        expect(outcomes.filter((outcome) => outcome === "swept")).toHaveLength(1);
        expect(outcomes.filter((outcome) => outcome === "skipped")).toHaveLength(3);
        // Every capture went, and the emptied session folder with them.
        expect(existsSync(join(root, "claude", "sess", "diff"))).toBe(false);
        expect(existsSync(`${stamp}.claim`)).toBe(false);

        rmSync(base, { recursive: true, force: true });
        rmSync(home, { recursive: true, force: true });
    }, 30_000);

    it("a session sweep ignores age and touches only that session", () => {
        const root = tree();
        const result = collectStaleCaptures({ now: Date.now(), sessionId: "sess-a", root, write: true });

        expect(result.removed).toHaveLength(2);
        expect(existsSync(join(root, "claude", "sess-b", "diff", "call"))).toBe(true);

        rmSync(root, { recursive: true, force: true });
    });

    it("parses the durations the flag accepts and rejects the rest", () => {
        expect(parseHorizon("6h")).toBe(21_600_000);
        expect(parseHorizon("30m")).toBe(1_800_000);
        expect(parseHorizon("0s")).toBe(0);
        expect(parseHorizon("2d")).toBe(172_800_000);
        expect(parseHorizon("45")).toBe(45_000);
        expect(() => parseHorizon("soon")).toThrow("takes a duration");
    });
});

describe("keepsCommand", () => {
    it("records the command while shadowed, which is when the replay needs it", () => {
        expect(keepsCommand({ ...DEFAULT_HOOKS_CONFIG, shadow: true, logCommands: "shadow" })).toBe(true);
    });

    it("stops recording it once shadow is off, so the log is not a durable secret sink", () => {
        expect(keepsCommand({ ...DEFAULT_HOOKS_CONFIG, shadow: false, logCommands: "shadow" })).toBe(false);
    });

    it("honours the two explicit settings", () => {
        expect(keepsCommand({ ...DEFAULT_HOOKS_CONFIG, shadow: false, logCommands: "always" })).toBe(true);
        expect(keepsCommand({ ...DEFAULT_HOOKS_CONFIG, shadow: true, logCommands: "never" })).toBe(false);
    });

    it("is settable, and rejects a value that is not one of the three", () => {
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "logCommands", "never").logCommands).toBe("never");
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "logCommands", "sometimes")).toThrow("shadow, always or never");
    });
});

describe("the decision log", () => {
    it("creates the log directory 0700 and the file 0600", () => {
        const dir = join(mkdtempSync(join(tmpdir(), "gt-log-mode-")), "nested");
        const path = join(dir, "agents-hooks.jsonl");

        logDecision(
            { at: new Date().toISOString(), phase: "guard", harness: "claude", decision: "allow", reason: "probe" },
            path
        );

        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(path).mode & 0o777).toBe(0o600);

        rmSync(dir, { recursive: true, force: true });
    });
});

describe("the sweep leaves no empty shell behind", () => {
    it("removes the session and diff directories once their last capture is gone", () => {
        const root = mkdtempSync(join(tmpdir(), "gt-hooks-shell-"));
        const call = join(root, "claude", "sess", "diff", "one");

        mkdirSync(join(call, "1"), { recursive: true });
        writeFileSync(join(call, "1", "kept.ts"), "x");

        collectStaleCaptures({ now: Date.now(), sessionId: "sess", root, write: true });

        expect(existsSync(call)).toBe(false);
        expect(existsSync(join(root, "claude", "sess", "diff"))).toBe(false);
        expect(existsSync(join(root, "claude", "sess"))).toBe(false);

        rmSync(root, { recursive: true, force: true });
    });

    it("keeps a session directory that still holds a live capture", () => {
        const root = mkdtempSync(join(tmpdir(), "gt-hooks-shell-live-"));
        const stale = join(root, "claude", "sess", "diff", "old");
        const live = join(root, "claude", "sess", "diff", "new");

        mkdirSync(join(stale, "1"), { recursive: true });
        mkdirSync(join(live, "1"), { recursive: true });
        writeFileSync(join(stale, "1", "kept.ts"), "x");
        writeFileSync(join(live, "1", "kept.ts"), "y");
        utimesSync(stale, new Date(0), new Date(0));

        collectStaleCaptures({ now: Date.now(), horizonMs: 3_600_000, root, write: true });

        expect(existsSync(stale)).toBe(false);
        expect(existsSync(live)).toBe(true);
        expect(existsSync(join(root, "claude", "sess"))).toBe(true);

        rmSync(root, { recursive: true, force: true });
    });
});

describe("config read robustness", () => {
    it("merges the nested longCommand field by field", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-cfg-merge-"));

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(
            join(home, ".genesis-tools", "agents", "hooks.json"),
            SafeJSON.stringify({ guard: { longCommand: { lines: 12 } } })
        );

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            // A shallow spread replaced the whole object, so `chars` became undefined and
            // `chars >= undefined` is always false: the character threshold silently stopped.
            expect(loadHooksConfig().guard.longCommand).toEqual({ lines: 12, chars: 2500 });
        });

        rmSync(home, { recursive: true, force: true });
    });

    it("merges guard.harnesses per harness, keeping the shipped entries a stored one omits", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-cfg-harness-"));

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(
            join(home, ".genesis-tools", "agents", "hooks.json"),
            SafeJSON.stringify({ guard: { harnesses: { codex: { "find-from-root": "allow" } } } })
        );

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            const guard = loadHooksConfig().guard;

            // A shallow spread replaced the whole harnesses map, so an override for one
            // harness deleted the shipped Grok entry and silently re-enabled a guard that
            // was deliberately turned off there.
            expect(guard.harnesses.grok?.["zsh-glob-qualifier"]).toBe("allow");
            expect(guard.harnesses.codex?.["zsh-glob-qualifier"]).toBe("allow");
            expect(guard.harnesses.codex?.["find-from-root"]).toBe("allow");
        });

        rmSync(home, { recursive: true, force: true });
    });

    it("merges guard.default and guard.models rather than replacing them", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-cfg-default-"));

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(
            join(home, ".genesis-tools", "agents", "hooks.json"),
            SafeJSON.stringify({ guard: { default: { "find-from-root": "allow" } } })
        );

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            const guard = loadHooksConfig().guard;

            expect(guard.default["find-from-root"]).toBe("allow");
            expect(guard.contextCapPerSession).toBe(3);
            expect(guard.models).toEqual(DEFAULT_HOOKS_CONFIG.guard.models);
        });

        rmSync(home, { recursive: true, force: true });
    });

    it("reports a config file that exists but cannot be read", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-cfg-bad-"));

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(join(home, ".genesis-tools", "agents", "hooks.json"), "{ not json");

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            // The defaults still apply, and `doctor` can now say WHY rather than printing
            // "no config file" for a file that is plainly there.
            expect(loadHooksConfig().guard.longCommand).toEqual({ lines: 30, chars: 2500 });
            expect(lastConfigLoadError()).toBeDefined();
        });

        rmSync(home, { recursive: true, force: true });
    });

    it("puts a non-numeric cap back to its default and says so", async () => {
        // A hand-edited `"maxFiles": "15"` reached the hot path as a string, where
        // `blocks.length >= "15"` compares as text. Now it falls back and doctor names it.
        const home = mkdtempSync(join(tmpdir(), "gt-cfg-types-"));

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(
            join(home, ".genesis-tools", "agents", "hooks.json"),
            SafeJSON.stringify({ diff: { maxFiles: "15" }, guard: { longCommand: { lines: null } } })
        );

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            const config = loadHooksConfig();

            expect(config.diff.maxFiles).toBe(DEFAULT_HOOKS_CONFIG.diff.maxFiles);
            expect(config.guard.longCommand.lines).toBe(DEFAULT_HOOKS_CONFIG.guard.longCommand.lines);
            expect(lastConfigProblems().join("\n")).toContain('diff.maxFiles is "15"');
            expect(lastConfigProblems().join("\n")).toContain("guard.longCommand.lines is null");
        });

        rmSync(home, { recursive: true, force: true });
    });

    it("drops a non-numeric cap in a per-harness override so the shared value applies", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-cfg-harness-types-"));

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(
            join(home, ".genesis-tools", "agents", "hooks.json"),
            SafeJSON.stringify({ diff: { maxFiles: 7, harnesses: { claude: { maxFiles: "15", enabled: true } } } })
        );

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            const config = loadHooksConfig();

            expect(diffFor(config, "claude").maxFiles).toBe(7);
            expect(diffFor(config, "claude").enabled).toBe(true);
            expect(lastConfigProblems().join("\n")).toContain('diff.harnesses.claude.maxFiles is "15"');
        });

        rmSync(home, { recursive: true, force: true });
    });

    it("has no load error after reading a valid file", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-cfg-good-"));

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(join(home, ".genesis-tools", "agents", "hooks.json"), SafeJSON.stringify({ shadow: false }));

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            expect(loadHooksConfig().shadow).toBe(false);
            expect(lastConfigLoadError()).toBeUndefined();
        });

        rmSync(home, { recursive: true, force: true });
    });
});

describe("parseHookPayload tolerates a malformed native payload", () => {
    it("ignores a bashEditDiff whose files is not an array", () => {
        for (const files of [7, { a: 1 }, "x", null]) {
            const payload = parseHookPayload(
                SafeJSON.stringify({
                    hook_event_name: "PostToolUse",
                    tool_name: "Bash",
                    cwd: "/repo",
                    tool_response: { bashEditDiff: { files } },
                })
            );

            expect(payload?.nativeDiffFiles).toEqual([]);
        }
    });

    it("skips a malformed element and keeps the valid ones", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PostToolUse",
                tool_name: "Bash",
                cwd: "/repo",
                tool_response: { bashEditDiff: { files: [null, 3, "x", { filePath: "/repo/a.ts" }] } },
            })
        );

        expect(payload?.nativeDiffFiles).toEqual(["/repo/a.ts"]);
    });
});

// Characterization tests (2026-11-04): what the hook payload reader answers for each harness today, before the
// agent-context gatherers are unified. The source file of record is payload.ts (it has no test file of its own).
describe("hookCallerFacts", () => {
    it("hands the identity module the caller, the subagent, the turn and the payload's own cwd", () => {
        const claude = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PostToolUse",
                session_id: "c1",
                agent_id: "agent-7",
                tool_use_id: "t",
            })
        );
        const codex = parseHookPayload(
            SafeJSON.stringify({ hook_event_name: "Stop", session_id: "x1", model: "m", turn_id: "turn-1", cwd: "/w" })
        );

        expect(claude && hookCallerFacts(claude)).toEqual({
            caller: "claude",
            sessionId: "c1",
            toolUseId: "t",
            subagentId: "agent-7",
            turnId: undefined,
            model: undefined,
            transcriptPath: undefined,
            cwd: undefined,
        });
        expect(codex && hookCallerFacts(codex)).toMatchObject({
            caller: "codex",
            turnId: "turn-1",
            model: "m",
            cwd: "/w",
        });
    });

    it("a subagent's transcript is its own where its harness keeps one beside the session, else the payload's", () => {
        const lead = "/fixture/.claude/projects/-fixture/lead-1.jsonl";
        const claude = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PreToolUse",
                session_id: "lead-1",
                agent_id: "a1",
                transcript_path: lead,
            })
        );
        const rollout = "/fixture/.codex/sessions/2026/11/05/rollout-2026-11-05T01-00-00-t1.jsonl";
        const codex = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PreToolUse",
                session_id: "root-1",
                agent_id: "a1",
                transcript_path: rollout,
            })
        );

        expect(claude && hookCallerFacts(claude).transcriptPath).toBe(
            "/fixture/.claude/projects/-fixture/lead-1/subagents/agent-a1.jsonl"
        );
        expect(codex && hookCallerFacts(codex).transcriptPath).toBe(rollout);
        expect(HARNESS_HOOK_FACTS.grok.subagentTranscript("/fixture/updates.jsonl", "a1")).toBeNull();
    });
});

describe("characterization: parseHookPayload per harness", () => {
    it("a Claude payload: snake_case fields, the session, the tool call and the transcript", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                session_id: "claude-session-1",
                tool_use_id: "toolu_01",
                transcript_path: "/fixture/.claude/projects/-fixture/claude-session-1.jsonl",
                cwd: "/fixture/repo",
                tool_input: { command: "ls -la" },
            })
        );

        expect(payload).toMatchObject({
            harness: "claude",
            event: "PreToolUse",
            tool: "Bash",
            sessionId: "claude-session-1",
            toolUseId: "toolu_01",
            transcriptPath: "/fixture/.claude/projects/-fixture/claude-session-1.jsonl",
            cwd: "/fixture/repo",
            command: "ls -la",
            model: "",
            agentId: undefined,
        });
    });

    it("a Claude subagent payload carries agent_id beside the shared session id", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PostToolUse",
                tool_name: "Bash",
                session_id: "claude-session-1",
                agent_id: "agent-7",
                tool_use_id: "toolu_02",
                cwd: "/fixture/repo",
            })
        );

        expect(payload).toMatchObject({
            harness: "claude",
            sessionId: "claude-session-1",
            agentId: "agent-7",
            toolUseId: "toolu_02",
        });
    });

    it("a Codex payload is told apart by its model field or its rollout transcript, and keeps the snake_case fields", () => {
        const byModel = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                session_id: "codex-thread-1",
                tool_use_id: "call_01",
                model: "codex-model-1",
                cwd: "/fixture/repo",
                tool_input: { command: "pwd" },
            })
        );
        const byRollout = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: "Bash",
                session_id: "codex-thread-1",
                transcript_path:
                    "/fixture/.codex/sessions/2026/11/04/rollout-2026-11-04T09-00-00-01a0f4fc-171d-7c30-9679-ee00633dee2d.jsonl",
                cwd: "/fixture/repo",
            })
        );

        expect(byModel).toMatchObject({
            harness: "codex",
            sessionId: "codex-thread-1",
            toolUseId: "call_01",
            model: "codex-model-1",
            command: "pwd",
        });
        expect(byRollout?.harness).toBe("codex");
        expect(byRollout?.model).toBe("");
    });

    it("a Claude SessionStart that carries a model field stays Claude: Claude names its model on that event", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "SessionStart",
                session_id: "claude-session-1",
                model: "claude-model-1",
                cwd: "/fixture/repo",
            })
        );

        expect(payload?.harness).toBe("claude");
        expect(payload?.caller).toBe("claude");
        // Codex sends its model on every event, and may send a null transcript, which no other harness does.
        const codexStart = { hook_event_name: "SessionStart", session_id: "t", transcript_path: null, model: "m" };
        expect(detectHarness(codexStart)).toBe("codex");
        expect(detectHarness({ hook_event_name: "Stop", session_id: "t", model: "m" })).toBe("codex");
    });

    it("a Grok payload: camelCase fields, the session, the tool call and the transcript", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hookEventName: "PreToolUse",
                toolName: "Bash",
                sessionId: "grok-session-1",
                toolUseId: "grok-call-1",
                transcriptPath: "/fixture/.grok/sessions/grok-session-1/chat.jsonl",
                cwd: "/fixture/repo",
                toolInput: { command: "git status" },
            })
        );

        expect(payload).toMatchObject({
            harness: "grok",
            event: "PreToolUse",
            tool: "Bash",
            sessionId: "grok-session-1",
            toolUseId: "grok-call-1",
            transcriptPath: "/fixture/.grok/sessions/grok-session-1/chat.jsonl",
            command: "git status",
        });
    });

    it("a Grok payload with a model field is still Grok: hookEventName is tested first", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({ hookEventName: "SessionStart", model: "grok-model-1", cwd: "/fixture/repo" })
        );
        expect(payload?.harness).toBe("grok");
        expect(payload?.model).toBe("grok-model-1");
    });

    it("the camelCase spelling wins when a payload carries both spellings of a field", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "A",
                hookEventName: "B",
                session_id: "snake",
                sessionId: "camel",
                tool_use_id: "snake",
                toolUseId: "camel",
            })
        );

        expect(payload).toMatchObject({ event: "B", sessionId: "camel", toolUseId: "camel" });
    });

    it("a payload without a session or tool call id leaves both undefined, and the cwd falls back to ours", () => {
        const payload = parseHookPayload(SafeJSON.stringify({ hook_event_name: "Stop" }));

        expect(payload?.sessionId).toBeUndefined();
        expect(payload?.toolUseId).toBeUndefined();
        expect(payload?.cwd).toBe(process.cwd());
    });
});

describe("the stored config is merged over the shipped one, key by key", () => {
    const stored = (value: unknown): string => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-keys-")), "hooks.json");

        writeFileSync(path, SafeJSON.stringify(value));
        return path;
    };

    it("keeps the shipped codex and grok rules when only claude's are set", () => {
        const config = loadHooksConfig(stored({ guard: { harnesses: { claude: { "some-rule": "allow" } } } }));

        expect(config.guard.harnesses.claude).toEqual({ "some-rule": "allow" });
        expect(config.guard.harnesses.codex).toEqual({ "zsh-glob-qualifier": "allow" });
        expect(config.guard.harnesses.grok).toEqual({ "zsh-glob-qualifier": "allow" });
    });

    it("honours the byte caps an older hooks.json stored before they were renamed to MB", () => {
        const config = loadHooksConfig(stored({ maxLogBytes: 2_000_000, diff: { maxCaptureBytes: 3_000_000 } }));

        expect(config.maxLogMB).toBe(2);
        expect(config.diff.maxCaptureMB).toBe(3);

        const both = loadHooksConfig(
            stored({ maxLogMB: 5, maxLogBytes: 2_000_000, diff: { maxCaptureMB: 6, maxCaptureBytes: 3_000_000 } })
        );

        expect(both.maxLogMB).toBe(5);
        expect(both.diff.maxCaptureMB).toBe(6);
        expect(loadHooksConfig(stored({ shadow: false })).maxLogMB).toBe(DEFAULT_HOOKS_CONFIG.maxLogMB);
    });

    it("drops a guard number that is not a finite number", () => {
        const config = loadHooksConfig(
            stored({ guard: { contextCapPerSession: "5", longCommand: { lines: null, chars: 99 } } })
        );

        expect(config.guard.contextCapPerSession).toBe(DEFAULT_HOOKS_CONFIG.guard.contextCapPerSession);
        expect(config.guard.longCommand).toEqual({ lines: DEFAULT_HOOKS_CONFIG.guard.longCommand.lines, chars: 99 });
    });
});

describe("the config writers build on the file they write", () => {
    const stored = (value: unknown): string => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-write-")), "hooks.json");

        writeFileSync(path, typeof value === "string" ? value : SafeJSON.stringify(value));
        return path;
    };

    it("config set reads the --path it writes, so that file's other settings survive", () => {
        const path = stored({ shadow: false, diff: { maxFiles: 9 } });

        setHooksConfig("logCommands", "never", { write: true, path });

        const written = loadHooksConfig(path);
        expect(written.logCommands).toBe("never");
        expect(written.shadow).toBe(false);
        expect(written.diff.maxFiles).toBe(9);
    });

    it("config set wires agentRow, honours dry runs, and disables its engine setting through either key", () => {
        const path = stored({ shadow: false, diff: { maxFiles: 9 } });
        const settingsPath = `${path}.settings`;
        const subagentLine = { settingsPath, dist: "/dist" };
        const before = readFileSync(path, "utf8");
        const dry = setHooksConfig("mods.agentRow.enabled", "true", { write: false, path, subagentLine });
        expect(dry.subagentLine).toBe("added");
        expect(readFileSync(path, "utf8")).toBe(before);
        expect(existsSync(settingsPath)).toBe(false);

        const on = setHooksConfig("mods.agentRow.enabled", "true", { write: true, path, subagentLine });
        expect(on.subagentLine).toBe("added");
        expect(readSettings(settingsPath).subagentStatusLine).toEqual(subagentLineFor("/dist"));
        expect(loadHooksConfig(path).mods.agentRow.enabled).toBe(true);
        expect(loadHooksConfig(path).shadow).toBe(false);
        expect(loadHooksConfig(path).diff.maxFiles).toBe(9);
        const format = setHooksConfig("mods.agentRow.format", "short", { write: true, path, subagentLine });
        expect(format.subagentLine).toBeUndefined();
        expect(readSettings(settingsPath).subagentStatusLine).toEqual(subagentLineFor("/dist"));

        const off = setHooksConfig("mods.agentRow", "false", { write: true, path, subagentLine });
        expect(off.subagentLine).toBe("removed");
        expect(readSettings(settingsPath).subagentStatusLine).toBeUndefined();
    });

    it("config set leaves another agent-row command unless replacement is explicit, then restores it on disable", () => {
        const path = stored({});
        const settingsPath = `${path}.settings`;
        const theirs = { type: "command", command: "/home/alice/rows.sh" };
        const subagentLine = { settingsPath, dist: "/dist" };
        writeFileSync(settingsPath, SafeJSON.stringify({ subagentStatusLine: theirs }));
        expect(setHooksConfig("mods.agentRow", "true", { write: true, path, subagentLine }).subagentLine).toBe(
            "theirs"
        );
        expect(readSettings(settingsPath).subagentStatusLine).toEqual(theirs);

        const replaced = setHooksConfig("mods.agentRow.enabled", "true", {
            write: true,
            path,
            subagentLine: { ...subagentLine, replace: true },
        });
        expect(replaced.subagentLine).toBe("replaced");
        expect(readSettings(settingsPath).subagentStatusLine).toEqual(subagentLineFor("/dist"));
        const restored = setHooksConfig("mods.agentRow.enabled", "false", { write: true, path, subagentLine });
        expect(restored.subagentLine).toBe("restored");
        expect(readSettings(settingsPath).subagentStatusLine).toEqual(theirs);
    });

    it("refuses to overwrite a hooks.json that exists but cannot be parsed", () => {
        const path = stored("{ not json");

        expect(() => setHooksConfig("shadow", "false", { write: true, path })).toThrow("refusing to write");
        expect(readFileSync(path, "utf8")).toBe("{ not json");
    });

    it("a missing hooks.json is the normal first write and proceeds", () => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-cfg-first-")), "hooks.json");

        expect(setHooksConfig("shadow", "false", { write: true, path }).written).toBe(true);
        expect(loadHooksConfig(path).shadow).toBe(false);
    });

    it("hand-edited values of the wrong type fall back to the shipped defaults", () => {
        const config = loadHooksConfig(
            stored({
                shadow: "false",
                logCommands: "sometimes",
                maxLogMB: "big",
                diff: {
                    maxFiles: "3",
                    enabled: "no",
                    harnesses: { grok: { enabled: "true" }, codex: { maxFiles: "9", maxMessageChars: 4000 } },
                },
            })
        );

        expect(config.shadow).toBe(DEFAULT_HOOKS_CONFIG.shadow);
        expect(config.logCommands).toBe(DEFAULT_HOOKS_CONFIG.logCommands);
        expect(config.maxLogMB).toBe(DEFAULT_HOOKS_CONFIG.maxLogMB);
        expect(config.diff.maxFiles).toBe(DEFAULT_HOOKS_CONFIG.diff.maxFiles);
        expect(config.diff.enabled).toBe(DEFAULT_HOOKS_CONFIG.diff.enabled);
        // A per-harness override is checked the same way: the string "true" must not switch the
        // diff back on for Grok, and a string number must not reach Codex, while a valid one does.
        expect(diffFor(config, "grok").enabled).toBe(false);
        expect(diffFor(config, "codex").maxFiles).toBe(DEFAULT_HOOKS_CONFIG.diff.maxFiles);
        expect(diffFor(config, "codex").maxMessageChars).toBe(4000);
    });
});

describe("install moves the machine-wide dist link only once settings.json can take the change", () => {
    const inHome = async (run: (home: string) => void): Promise<void> => {
        const home = mkdtempSync(join(tmpdir(), "gt-install-order-"));

        try {
            await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => run(home));
        } finally {
            chmodSync(home, 0o755);
            rmSync(home, { recursive: true, force: true });
        }
    };

    it("leaves the link alone when settings.json cannot be parsed", async () => {
        await inHome((home) => {
            pointDist(join(home, "old-checkout"));
            const settingsPath = join(home, "settings.json");

            writeFileSync(settingsPath, "{ not json");

            expect(() => installAndPoint({ target: join(home, "new-checkout"), settingsPath, write: true })).toThrow();
            expect(readlinkSync(hooksDistPath())).toBe(join(home, "old-checkout"));
        });
    });

    it.skipIf(process.getuid?.() === 0)("puts the link back when the settings write fails", async () => {
        await inHome((home) => {
            pointDist(join(home, "old-checkout"));
            const locked = join(home, "locked");

            mkdirSync(locked);
            writeFileSync(join(locked, "settings.json"), SafeJSON.stringify({ hooks: {} }));
            chmodSync(locked, 0o555);

            try {
                expect(() =>
                    installAndPoint({
                        target: join(home, "new-checkout"),
                        settingsPath: join(locked, "settings.json"),
                        write: true,
                    })
                ).toThrow();
            } finally {
                chmodSync(locked, 0o755);
            }

            expect(readlinkSync(hooksDistPath())).toBe(join(home, "old-checkout"));
        });
    });

    it("repoints the link and wires the settings when both can be written", async () => {
        await inHome((home) => {
            pointDist(join(home, "old-checkout"));
            const settingsPath = join(home, "settings.json");

            writeFileSync(settingsPath, SafeJSON.stringify({ hooks: {} }));

            const result = installAndPoint({ target: join(home, "new-checkout"), settingsPath, write: true });

            expect(result.repointed).toBe(true);
            expect(readlinkSync(hooksDistPath())).toBe(join(home, "new-checkout"));
            expect(readSettings(settingsPath).hooks?.PreToolUse).toHaveLength(1);
        });
    });
});

describe("writeJsonFile edge cases", () => {
    it("keeps the permission bits of the file it replaces", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-json-mode-"));
        const path = join(dir, "hooks.json");

        writeFileSync(path, "{}");
        chmodSync(path, 0o600);
        writeJsonFile(path, { shadow: false });

        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(SafeJSON.parse(readFileSync(path, "utf8"))).toEqual({ shadow: false });

        rmSync(dir, { recursive: true, force: true });
    });

    it("writes through a DANGLING symlink to its target instead of replacing the link", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-json-dangling-"));
        const target = join(dir, "real", "hooks.json");
        const link = join(dir, "hooks.json");

        mkdirSync(join(dir, "real"));
        symlinkSync(target, link);
        writeJsonFile(link, { shadow: false });

        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        expect(SafeJSON.parse(readFileSync(target, "utf8"))).toEqual({ shadow: false });

        rmSync(dir, { recursive: true, force: true });
    });
});

describe("installHooks writes settings.json safely", () => {
    it("keeps a symlinked settings.json a symlink and updates its target", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-settings-link-"));
        const target = join(dir, "real-settings.json");
        const link = join(dir, "settings.json");

        writeFileSync(target, SafeJSON.stringify({ model: "keep-me" }));
        symlinkSync(target, link);
        installHooks({ dist: "/dist", settingsPath: link, write: true });

        expect(lstatSync(link).isSymbolicLink()).toBe(true);
        expect(readSettings(target).model).toBe("keep-me");
        expect(readSettings(target).hooks?.PreToolUse).toHaveLength(1);

        rmSync(dir, { recursive: true, force: true });
    });
});

describe("installHooks on a machine with no settings file", () => {
    it("writes a fresh one instead of throwing", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-no-settings-"));
        const path = join(dir, "nested", "settings.json");
        const result = installHooks({ dist: "/dist", settingsPath: path, write: true });

        expect(result.added).toEqual(["Stop", "PreToolUse", "PostToolUse", "PostToolUseFailure", "SessionEnd"]);
        expect(result.backup).toBe(`${path}.pre-agents-hooks`);
        expect(existsSync(`${path}.pre-agents-hooks`)).toBe(false);
        expect(readSettings(path).hooks?.PreToolUse).toHaveLength(1);

        rmSync(dir, { recursive: true, force: true });
    });

    it("uninstall on a missing settings file removes nothing and does not throw", () => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-no-settings2-")), "settings.json");

        expect(uninstallHooks({ settingsPath: path, write: true }).removed).toBe(0);
    });
});

describe("hook state across processes", () => {
    /**
     * A bump that waits longer than the state's lock budget (2 s) is skipped by design and logged as "Could not persist
     * the hook state" with the LockTimeoutError. A loaded machine reaches that budget here: a worker that releases the
     * lock takes it again at once while the others sleep between looks, so the last worker waits behind up to 30
     * bumps. A lost update leaves no record, so the count plus the recorded skips is exactly 45 unless one was lost.
     */
    it("concurrent hooks of one session lose no counter bump: each is counted, or skipped on record", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-hook-state-"));
        const worker = join(import.meta.dir, "state.test-worker.ts");
        const startAt = String(Date.now() + 1000);
        const children = Array.from({ length: 3 }, () =>
            Bun.spawn([process.execPath, worker, "sess-parallel", "rule-x", "15", startAt], {
                stdout: "pipe",
                stderr: "pipe",
                env: { ...process.env, GENESIS_TOOLS_HOME: home },
            })
        );

        for (const child of children) {
            const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
            expect({ code, stderr: code === 0 ? "" : stderr }).toEqual({ code: 0, stderr: "" });
        }

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            const log = defaultLogPath();
            const diag = existsSync(log)
                ? readFileSync(log, "utf8")
                      .split("\n")
                      .filter(Boolean)
                      .map((line) => SafeJSON.parse(line, { strict: true }))
                      .filter((record) => isJsonObject(record) && record.phase === "diag")
                : [];
            const skipped = diag.filter(
                (record) =>
                    record.reason === "Could not persist the hook state" &&
                    typeof record.err === "string" &&
                    record.err.startsWith("LockTimeoutError:")
            );
            const counted = readContextCounts("sess-parallel")["rule-x"] ?? 0;

            expect({ bumps: counted + skipped.length, otherDiag: diag.length - skipped.length }).toEqual({
                bumps: 45,
                otherDiag: 0,
            });
        });
    }, 30_000);

    it("a version 1 file (one flat bag of numbers) reads as the typed state and is rewritten as version 2", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-hook-state-"));
        const old = {
            "rule-x": 3,
            "decisions-stop-block": 1,
            "decisions-nudge-block": 2,
            "decisions-nudge-turn": 77,
            "decisions-chat-checked": 1000,
            "decisions-chat-offset:0123456789abcdef": 512,
            "decisions-chat-sent-back:d_3_sess-old": 1,
        };
        const expected: HookSessionState = {
            version: 2,
            guard: { contextNotes: { "rule-x": 3 }, explained: {}, seen: {} },
            decisions: {
                stopBlocks: 1,
                nudge: { blocks: 2, lastTurn: 77 },
                chat: { checkedAt: 1000, offsets: { "0123456789abcdef": 512 }, sentBack: ["d_3_sess-old"] },
            },
            worktreeCleanup: { told: {} },
            openPrs: { opened: [] },
            orders: { told: [], ends: {} },
        };

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
            const path = join(hooksStateDir(), "sess-old.json");
            mkdirSync(hooksStateDir(), { recursive: true });
            writeFileSync(path, SafeJSON.stringify(old));

            expect(readHookState("sess-old")).toEqual(expected);
            expect(readContextCounts("sess-old")).toEqual({ "rule-x": 3 });
            // A read never migrates the file; the next update does.
            expect(SafeJSON.parse(readFileSync(path, "utf8"))).toEqual(old);

            await bumpContextCounts("sess-old", ["rule-x"]);

            const written = SafeJSON.parse(readFileSync(path, "utf8"));
            expect(written).toEqual({ ...expected, guard: { contextNotes: { "rule-x": 4 }, explained: {}, seen: {} } });
            expect(migrateHookState(written)).toEqual(written);
            // A version 2 file from before `explained` existed reads as nothing explained, and keeps what it has.
            expect(migrateHookState({ ...written, guard: { contextNotes: { "rule-x": 4 } } })).toEqual(written);
            expect(
                migrateHookState({ ...written, guard: { contextNotes: {}, explained: { main: { r: 5, bad: "x" } } } })
                    .guard.explained
            ).toEqual({ main: { r: 5 } });
        });
    });

    it("a state file that does not parse is kept aside and the counter starts over", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-hook-state-"));

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, async () => {
            mkdirSync(hooksStateDir(), { recursive: true });
            writeFileSync(join(hooksStateDir(), "sess-torn.json"), '{"rule-x": 4');
            expect(readContextCounts("sess-torn")).toEqual({});

            await bumpContextCounts("sess-torn", ["rule-x"]);

            expect(readContextCounts("sess-torn")).toEqual({ "rule-x": 1 });
            const kept = readdirSync(hooksStateDir()).filter((name) => name.startsWith("sess-torn.json.corrupt-"));
            expect(kept).toHaveLength(1);
            expect(readFileSync(join(hooksStateDir(), kept[0] ?? ""), "utf8")).toBe('{"rule-x": 4');
        });
    });
});

describe("capture paths refuse an unsafe identifier", () => {
    // The post phase ends in `rmSync(dir, { recursive: true, force: true })`, so a
    // `toolUseId` of `../../..` would resolve back up the tree and the sweep would delete it.
    const unsafe = ["../../..", "..", ".", "a/b", "a\\b", "", "x\u0000y", "x\ny", " padded", "x".repeat(129)];

    it.each(unsafe)("rejects %j", (value) => {
        expect(safeSegment(value)).toBeNull();
        expect(() => callDir("claude", "sess", value)).toThrow("unsafe tool call id");
    });

    it.each(unsafe)("rejects %j as a session id too", (value) => {
        expect(() => sessionDir("claude", value)).toThrow("unsafe session id");
    });

    const ok = ["toolu_01SXXfskEYtYHLfrtKWRopWL", "a503b06c-e677-45a8-b46e-ce1757edaa9f", "bench", "t1"];

    it.each(ok)("accepts the real shape %j", (value) => {
        expect(safeSegment(value)).toBe(value);
        expect(callDir("claude", "sess", value).endsWith(`/diff/${value}`)).toBe(true);
    });

    // One session-id test guards every hook file now, and the agents bus accepted these, so a folder named by one
    // stays reachable. Neither leaves the session's own folder.
    it.each(["with space", "-leading", "_x.y"])("accepts the one-segment id %j inside the session folder", (value) => {
        expect(safeSegment(value)).toBe(value);
        expect(sessionDir("claude", value)).toBe(join(hookDataRoot(), "claude", value));
    });
});

describe("the decision log is bounded", () => {
    it("rotates to a single .1 generation once past the cap", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-log-rotate-"));
        // A path this process has never written, so the once-per-process size check runs.
        const path = join(dir, "agents-hooks.jsonl");
        const record = { at: new Date().toISOString(), phase: "guard" as const, harness: "claude", decision: "allow" };

        writeFileSync(path, `${"x".repeat(400)}\n`);
        setMaxLogBytes(200);

        try {
            logDecision({ ...record, reason: "after rotation" }, path);
        } finally {
            setMaxLogBytes(16_000_000);
        }

        // The old content moved aside; the new log holds only the record just written.
        expect(readFileSync(`${path}.1`, "utf8").startsWith("xxx")).toBe(true);
        expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(1);
        expect(readFileSync(path, "utf8")).toContain("after rotation");

        rmSync(dir, { recursive: true, force: true });
    });

    it("keeps every guard decision that is not an allow in a fired log beside it", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-log-fired-"));
        const path = join(dir, "agents-hooks.jsonl");
        const record = { at: new Date().toISOString(), harness: "claude", reason: "r" };

        logDecision({ ...record, phase: "guard", decision: "allow" }, path);
        logDecision({ ...record, phase: "guard", decision: "block", toolUseId: "t1" }, path);
        logDecision({ ...record, phase: "guard", decision: "context", toolUseId: "t2" }, path);
        logDecision({ ...record, phase: "pre", decision: "block" }, path);

        expect(firedLogPath(path)).toBe(join(dir, "agents-hooks-fired.jsonl"));
        expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(4);
        const fired = readFileSync(firedLogPath(path), "utf8")
            .trim()
            .split("\n")
            .map((line) => SafeJSON.parse(line));
        expect(fired.map((r) => r.toolUseId)).toEqual(["t1", "t2"]);

        rmSync(dir, { recursive: true, force: true });
    });

    it("hooks log reads the rotated generation before the current one, so a rotation hides no record", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-log-read-"));
        const path = join(dir, "agents-hooks.jsonl");

        writeFileSync(`${path}.1`, '{"n":1}\n{"n":2}\n');
        writeFileSync(path, '{"n":3}\n{"n":\n');

        expect(readDecisionLog(path, { missingOk: false })).toEqual({
            records: [{ n: 1 }, { n: 2 }, { n: 3 }],
            skipped: 1,
        });

        // Right after a rotation the current log is gone, and the records are all in `.1`.
        rmSync(path);
        expect(readDecisionLog(path, { missingOk: false }).records).toEqual([{ n: 1 }, { n: 2 }]);

        rmSync(`${path}.1`);
        writeFileSync(path, '{"n":4}\n');
        expect(readDecisionLog(path, { missingOk: false }).records).toEqual([{ n: 4 }]);

        rmSync(dir, { recursive: true, force: true });
    });

    it("hooks log reads both generations again when a writer rotates between the two reads", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-log-read-rotate-"));
        const path = join(dir, "agents-hooks.jsonl");
        // Reads `.1`, then rotates the way `rotate()` does (the current log over `.1`, a new current log), so the
        // second read sees only the new generation.
        const rotatingOnce = (afterRead: () => void) => {
            let rotated = false;

            return (file: string): string => {
                if (rotated || file !== `${path}.1`) {
                    return readFileSync(file, "utf8");
                }

                rotated = true;

                try {
                    return readFileSync(file, "utf8");
                } finally {
                    afterRead();
                }
            };
        };

        writeFileSync(`${path}.1`, '{"n":1}\n');
        writeFileSync(path, '{"n":2}\n');

        const read = rotatingOnce(() => {
            renameSync(path, `${path}.1`);
            writeFileSync(path, '{"n":3}\n');
        });

        // Without the retry this was n 1 and n 3: the rotated n 2 was in neither text read.
        expect(readDecisionLog(path, { missingOk: false }, read).records).toEqual([{ n: 2 }, { n: 3 }]);

        // No `.1` yet and nothing new after the rotation: the second read finds no current log, and the records
        // are all in the `.1` the rotation just made, which is no reason to throw ENOENT.
        rmSync(`${path}.1`);
        writeFileSync(path, '{"n":4}\n');
        const fresh = rotatingOnce(() => renameSync(path, `${path}.1`));

        expect(readDecisionLog(path, { missingOk: false }, fresh).records).toEqual([{ n: 4 }]);

        rmSync(dir, { recursive: true, force: true });
    });

    it("hooks log reads a missing fired log as empty, and an unreadable one as an error", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-log-read-missing-"));
        const path = join(dir, "logs", "agents-hooks-fired.jsonl");

        expect(readDecisionLog(path, { missingOk: true })).toEqual({ records: [], skipped: 0 });
        expect(() => readDecisionLog(path, { missingOk: false })).toThrow("ENOENT");

        // A folder that refuses search is no missing log. Root reads it anyway, so the check needs another user.
        if (process.getuid?.() !== 0) {
            mkdirSync(join(dir, "logs"));
            writeFileSync(path, '{"n":1}\n');
            chmodSync(join(dir, "logs"), 0o000);

            try {
                expect(() => readDecisionLog(path, { missingOk: true })).toThrow("EACCES");
            } finally {
                chmodSync(join(dir, "logs"), 0o700);
            }
        }

        rmSync(dir, { recursive: true, force: true });
    });

    describe("the rotation lock is released only by its holder", () => {
        it("does not delete a lock another process took over in the meantime", () => {
            const dir = mkdtempSync(join(tmpdir(), "gt-lock-token-"));
            const lock = join(dir, "log.rotating");
            const mine = takeRotationLock(lock);

            expect(mine).not.toBeNull();
            // Another process judged it stale and now holds a lock of its own at the same path.
            writeFileSync(lock, "999-theirs");
            releaseRotationLock(lock, mine ?? "");

            expect(readFileSync(lock, "utf8")).toBe("999-theirs");

            rmSync(dir, { recursive: true, force: true });
        });

        it("a second taker backs off while the lock is fresh", () => {
            const dir = mkdtempSync(join(tmpdir(), "gt-lock-fresh-"));
            const lock = join(dir, "log.rotating");
            const first = takeRotationLock(lock);

            expect(takeRotationLock(lock)).toBeNull();
            releaseRotationLock(lock, first ?? "");
            expect(existsSync(lock)).toBe(false);

            rmSync(dir, { recursive: true, force: true });
        });
    });

    describe("two hook processes crossing the cap together", () => {
        const record = { at: new Date().toISOString(), phase: "guard" as const, harness: "claude", decision: "allow" };

        const withCap = (bytes: number, run: () => void): void => {
            setMaxLogBytes(bytes);

            try {
                run();
            } finally {
                setMaxLogBytes(16_000_000);
            }
        };

        it("does not rotate a log another process already rotated since this one counted", () => {
            const dir = mkdtempSync(join(tmpdir(), "gt-log-race-"));
            const path = join(dir, "agents-hooks.jsonl");

            writeFileSync(path, `${"x".repeat(400)}\n`);
            // Seeds this process's cached size at about 500 bytes.
            logDecision({ ...record, reason: "seed" }, path);
            // Another process rotates: the old generation is in .1, a fresh log in place.
            writeFileSync(`${path}.1`, "OLD-GENERATION\n");
            writeFileSync(path, "fresh\n");

            withCap(520, () => logDecision({ ...record, reason: "late" }, path));

            expect(readFileSync(`${path}.1`, "utf8")).toBe("OLD-GENERATION\n");
            expect(readFileSync(path, "utf8")).toContain("late");

            rmSync(dir, { recursive: true, force: true });
        });

        it("leaves the rotation to the process holding the lock, and still writes the record", () => {
            const dir = mkdtempSync(join(tmpdir(), "gt-log-locked-"));
            const path = join(dir, "agents-hooks.jsonl");

            writeFileSync(path, `${"x".repeat(400)}\n`);
            writeFileSync(`${path}.rotating`, "");

            withCap(200, () => logDecision({ ...record, reason: "while locked" }, path));

            expect(existsSync(`${path}.1`)).toBe(false);
            expect(readFileSync(path, "utf8")).toContain("while locked");
            expect(existsSync(`${path}.rotating`)).toBe(true);

            rmSync(dir, { recursive: true, force: true });
        });

        it("clears a lock left by a crashed rotator and rotates", () => {
            const dir = mkdtempSync(join(tmpdir(), "gt-log-stale-"));
            const path = join(dir, "agents-hooks.jsonl");
            const old = new Date(Date.now() - 60_000);

            writeFileSync(path, `${"x".repeat(400)}\n`);
            writeFileSync(`${path}.rotating`, "");
            utimesSync(`${path}.rotating`, old, old);

            withCap(200, () => logDecision({ ...record, reason: "after stale lock" }, path));

            expect(readFileSync(`${path}.1`, "utf8").startsWith("xxx")).toBe(true);
            expect(existsSync(`${path}.rotating`)).toBe(false);

            rmSync(dir, { recursive: true, force: true });
        });
    });

    it("leaves a log under the cap alone", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-log-small-"));
        const path = join(dir, "agents-hooks.jsonl");

        writeFileSync(path, "small\n");
        logDecision(
            { at: new Date().toISOString(), phase: "guard", harness: "claude", decision: "allow", reason: "kept" },
            path
        );

        expect(existsSync(`${path}.1`)).toBe(false);
        expect(readFileSync(path, "utf8").split("\n")).toHaveLength(3);

        rmSync(dir, { recursive: true, force: true });
    });

    it("is settable and rejects a non-number", () => {
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "maxLogMB", "500").maxLogMB).toBe(500);
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "maxLogMB", "lots")).toThrow("takes a number");
    });

    it("ships a cap rather than growing without bound", () => {
        expect(DEFAULT_HOOKS_CONFIG.maxLogMB).toBeGreaterThan(0);
    });
});

describe("log rotation holds for a long-lived writer", () => {
    it("rotates again once the cap is crossed a second time in the same process", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-log-longlived-"));
        const path = join(dir, "agents-hooks.jsonl");
        const record = { at: new Date().toISOString(), phase: "guard" as const, harness: "claude", decision: "allow" };

        setMaxLogBytes(400);

        try {
            // Many records in ONE process. The size check used to run once per process, so a
            // long-lived writer grew without bound past the cap after that first look.
            for (let index = 0; index < 40; index++) {
                logDecision({ ...record, reason: `record ${index} ${"x".repeat(60)}` }, path);
            }
        } finally {
            setMaxLogBytes(16_000_000);
        }

        expect(statSync(path).size).toBeLessThanOrEqual(400);
        expect(existsSync(`${path}.1`)).toBe(true);

        rmSync(dir, { recursive: true, force: true });
    });
});

describe("the stored config holds overrides only", () => {
    // 🛑 `applySetting` works on the fully RESOLVED config, so writing it verbatim froze every
    // current default into the file. Observed 2026-09-22: one `diff.maxFiles` change pinned
    // ten unrelated settings, and a later default would never have reached that machine.
    it("keeps only what differs, at any depth", () => {
        const base = { a: 1, deep: { kept: "same", moved: "before" }, list: [1, 2] };
        const next = { a: 1, deep: { kept: "same", moved: "after" }, list: [1, 2] };

        expect(changedOnly(next, base)).toEqual({ deep: { moved: "after" } });
    });

    it("returns undefined when nothing differs, so the file becomes {}", () => {
        expect(changedOnly(DEFAULT_HOOKS_CONFIG, DEFAULT_HOOKS_CONFIG)).toBeUndefined();
    });

    it("compares a list whole, so clearing one is not mistaken for leaving it", () => {
        expect(changedOnly({ list: [] }, { list: [1] })).toEqual({ list: [] });
        expect(changedOnly({ list: [1] }, { list: [1] })).toBeUndefined();
    });

    it("writes ONE key when one key was set", () => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-setcfg-")), "hooks.json");

        setHooksConfig("diff.maxFiles", "7", { write: true, path });

        const stored = SafeJSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

        expect(storedOverrides(stored)).toEqual({ diff: { maxFiles: 7 } });
    });

    it("lists every setting in the file, with the shipped defaults beside them", () => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-setcfg-")), "hooks.json");

        setHooksConfig("unpushed.maxCommits", "5", { write: true, path });

        const stored = SafeJSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

        expect(stored.unpushed).toEqual({ ...DEFAULT_HOOKS_CONFIG.unpushed, maxCommits: 5 });
        expect(stored.guard).toBeDefined();
        expect(stored[SHIPPED_DEFAULTS_KEY]).toEqual(SafeJSON.parse(SafeJSON.stringify(DEFAULT_HOOKS_CONFIG)));
    });

    it("lets a later default reach a listed setting the user never changed", () => {
        // The file was written when the default was 45 and lists 45; this build ships another value.
        const shippedThen = {
            ...DEFAULT_HOOKS_CONFIG,
            unpushed: { ...DEFAULT_HOOKS_CONFIG.unpushed, maxAgeMinutes: 45 },
        };
        const file = {
            ...shippedThen,
            unpushed: { ...shippedThen.unpushed, maxCommits: 9 },
            installed: { at: "2026-10-01T00:00:00.000Z" },
            [SHIPPED_DEFAULTS_KEY]: shippedThen,
        };

        expect(storedOverrides(file)).toEqual({ unpushed: { maxCommits: 9 } });
    });

    it("reads a file without the shipped copy as overrides, as before", () => {
        expect(storedOverrides({ shadow: false })).toEqual({ shadow: false });
    });

    it("keeps the install record when a setting is written", () => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-setcfg-")), "hooks.json");
        const installed = { at: "2026-10-01T00:00:00.000Z", claude: { state: "installed" } };

        writeJsonFile(path, { shadow: false, installed });
        setHooksConfig("diff.maxFiles", "7", { write: true, path });

        const stored = SafeJSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;

        expect(stored.installed).toEqual(installed);
        expect(storedOverrides(stored)).toEqual({ shadow: false, diff: { maxFiles: 7 } });
    });
});

describe("the diff is resolved per harness", () => {
    // 🛑 Observed 2026-09-22 in Grok: the message arrives as literal escape text
    // (`[1mUpdated`) and is cut after about 200 characters with `-impo… [+7768 chars]`, so a
    // single file header already overflows it.
    it("ships OFF for grok and ON for the harnesses that can show it", () => {
        expect(diffFor(DEFAULT_HOOKS_CONFIG, "grok").enabled).toBe(false);
        expect(diffFor(DEFAULT_HOOKS_CONFIG, "claude").enabled).toBe(true);
        expect(diffFor(DEFAULT_HOOKS_CONFIG, "codex").enabled).toBe(true);
    });

    it("keeps every shared setting the override does not name", () => {
        const resolved = diffFor(DEFAULT_HOOKS_CONFIG, "grok");

        expect(resolved.maxFiles).toBe(DEFAULT_HOOKS_CONFIG.diff.maxFiles);
        expect(resolved.categories).toEqual(DEFAULT_HOOKS_CONFIG.diff.categories);
    });

    it("leaves an unlisted harness on the shared settings", () => {
        expect(diffFor(DEFAULT_HOOKS_CONFIG, undefined)).toBe(DEFAULT_HOOKS_CONFIG.diff);
    });

    it("lets a stored override for one harness keep the shipped one for another", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-cfg-harness-"));

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(
            join(home, ".genesis-tools", "agents", "hooks.json"),
            SafeJSON.stringify({ diff: { harnesses: { codex: { maxFiles: 3 } } } })
        );

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            const config = loadHooksConfig();

            expect(diffFor(config, "codex").maxFiles).toBe(3);
            expect(diffFor(config, "grok").enabled).toBe(false);
        });

        rmSync(home, { recursive: true, force: true });
    });

    it("can be turned back on from the CLI, and overrides only that key", () => {
        const path = join(mkdtempSync(join(tmpdir(), "gt-setcfg-grok-")), "hooks.json");

        setHooksConfig("diff.harnesses.grok.enabled", "true", { write: true, path });

        expect(storedOverrides(SafeJSON.parse(readFileSync(path, "utf8")))).toEqual({
            diff: { harnesses: { grok: { enabled: true } } },
        });
    });

    it("refuses a field that is not settable per harness", () => {
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "diff.harnesses.grok.contextLines", "1")).toThrow(
            /cannot set contextLines/
        );
    });

    it("does not write into the config it was handed", () => {
        applySetting(DEFAULT_HOOKS_CONFIG, "diff.harnesses.claude.enabled", "false");

        expect(DEFAULT_HOOKS_CONFIG.diff.harnesses.claude).toBeUndefined();
    });
});

describe("the unpushed reminder", () => {
    const config = DEFAULT_HOOKS_CONFIG.unpushed;
    const hour = 60 * 60_000;

    /** A clone of a bare "origin" with its branch pushed, so `@{u}` exists. */
    function pushedClone(): { work: string; run: (args: string[], extra?: Record<string, string>) => void } {
        const base = mkdtempSync(join(tmpdir(), "gt-unpushed-"));
        const origin = join(base, "origin.git");
        const work = join(base, "work");
        const run = (args: string[], extra: Record<string, string> = {}) => {
            const result = Bun.spawnSync(["git", "-C", work, ...args], { env: { ...process.env, ...extra } });

            if (result.exitCode !== 0) {
                throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
            }
        };

        Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "master", origin], { env: process.env });
        Bun.spawnSync(["git", "clone", "-q", origin, work], { env: process.env });
        run(["config", "user.email", "alice@example.com"]);
        run(["config", "user.name", "alice"]);
        run(["commit", "-q", "--allow-empty", "-m", "seed"]);
        run(["push", "-q", "-u", "origin", "HEAD"]);

        return { work: realpathSync(work), run };
    }

    function commit(run: (args: string[], extra?: Record<string, string>) => void, count: number, at?: Date): void {
        for (let index = 0; index < count; index += 1) {
            const stamp: Record<string, string> = at
                ? { GIT_COMMITTER_DATE: at.toISOString(), GIT_AUTHOR_DATE: at.toISOString() }
                : {};

            run(["commit", "-q", "--allow-empty", "-m", `work ${index}`], stamp);
        }
    }

    it("stays quiet at or under the thresholds, and fires past 3 commits", () => {
        const { work, run } = pushedClone();

        commit(run, 3);
        expect(unpushedReminders([work], config)).toEqual([]);

        commit(run, 1);
        const [line] = unpushedReminders([work], config);

        expect(line).toMatch(/^⬆ work \S+: 4 commits not pushed, oldest 0m, last push \d\d:\d\d\. Push when ready/);
    });

    it("fires for ONE commit older than an hour", () => {
        const { work, run } = pushedClone();

        commit(run, 1, new Date(Date.now() - 2 * hour));

        expect(unpushedReminders([work], config)[0]).toContain("1 commit not pushed, oldest 2h");
    });

    it("reminds once per repository per 30 minutes, across sessions", () => {
        const { work, run } = pushedClone();
        const now = Date.now();

        commit(run, 5);

        expect(unpushedReminders([work], config, now)).toHaveLength(1);
        expect(unpushedReminders([work], config, now + 10 * 60_000)).toEqual([]);
        expect(unpushedReminders([work], config, now + 29 * 60_000)).toEqual([]);
        expect(unpushedReminders([work], config, now + 61 * 60_000)).toHaveLength(1);
    });

    it("stays quiet on a branch with no upstream, and when turned off", () => {
        const { work, run } = pushedClone();

        commit(run, 6);
        expect(unpushedReminders([work], { ...config, enabled: false })).toEqual([]);

        run(["checkout", "-q", "-b", "local-only"]);
        expect(unpushedReminders([work], config)).toEqual([]);
    });

    function mergeRemote(run: (args: string[], extra?: Record<string, string>) => void): void {
        run(["branch", "topic"]);
        commit(run, 7, new Date(Date.now() - 2 * hour));
        run(["push", "-q", "origin", "HEAD:refs/heads/shared"]);
        run(["checkout", "-q", "topic"]);
        run(["branch", "--set-upstream-to=origin/master"]);
        run(["merge", "-q", "--no-ff", "-m", "Integrate shared changes", "origin/shared"]);
    }

    it("counts a merge once and names the remote work it brings", () => {
        const { work, run } = pushedClone();
        mergeRemote(run);
        const state = unpushedState(work);
        expect(state?.count).toBe(1);
        expect(state?.oldestMs).toBeGreaterThan(Date.now() - 60_000);
        expect(unpushedReminders([work], config)).toEqual([]);
        expect(reminderLine(state!, Date.now())).toMatch(
            /merge [a-f0-9]{7}.*Integrate shared changes.*brings.*origin\/shared/
        );
        commit(run, 3);
        expect(unpushedState(work)?.count).toBe(4);
    });

    it("invalidates the cache when only another remote ref moves", async () => {
        const { work, run } = pushedClone();
        commit(run, 2);
        expect(unpushedState(work)?.count).toBe(2);
        run(["update-ref", "refs/remotes/other/published", "HEAD"]);
        const refreshed = await withSpawnCounter(async () => unpushedState(work));
        expect(refreshed.result?.count).toBe(0);
        expect(refreshed.count).toBe(2);
        expect((await withSpawnCounter(async () => unpushedState(work))).count).toBe(1);
    });

    it("distinguishes a recorded rebase from ordinary divergence", () => {
        const { work, run } = pushedClone();
        commit(run, 1);
        run(["push", "-q"]);
        run(["branch", "old-topic"]);
        run(["checkout", "-q", "-b", "new-base", "HEAD~1"]);
        run(["commit", "-q", "--allow-empty", "-m", "new base one"]);
        run(["commit", "-q", "--allow-empty", "-m", "new base two"]);
        run(["update-ref", "refs/remotes/origin/shared", "HEAD"]);
        run(["checkout", "-q", "master"]);
        run(["rebase", "--reapply-cherry-picks", "--empty=keep", "--onto", "new-base", "HEAD~1"]);
        const rebased = unpushedState(work);
        expect(rebased?.count).toBe(1);
        expect(reminderLine(rebased!, Date.now())).toContain("rebased, push with --force-with-lease");

        const divergent = pushedClone();
        divergent.run(["checkout", "-q", "-b", "remote-work"]);
        divergent.run(["commit", "-q", "--allow-empty", "-m", "remote-only"]);
        divergent.run(["push", "-q", "origin", "HEAD:master"]);
        divergent.run(["checkout", "-q", "master"]);
        commit(divergent.run, 1);
        const state = unpushedState(divergent.work);
        expect(state?.count).toBe(1);
        expect(reminderLine(state!, Date.now())).toContain("diverged");
        expect(reminderLine(state!, Date.now())).not.toContain("rebased");
    });

    it("recognizes a rebase after unpublished commits without guessing when the reflog is absent", () => {
        const { work, run } = pushedClone();
        run(["commit", "-q", "--allow-empty", "-m", "published change"]);
        run(["push", "-q"]);
        run(["commit", "-q", "--allow-empty", "-m", "local change"]);
        run(["checkout", "-q", "-b", "new-base", "HEAD~2"]);
        run(["commit", "-q", "--allow-empty", "-m", "shared change"]);
        run(["update-ref", "refs/remotes/origin/shared", "HEAD"]);
        run(["checkout", "-q", "master"]);
        run(["rebase", "--reapply-cherry-picks", "--empty=keep", "--onto", "new-base", "HEAD~2"]);
        expect(reminderLine(unpushedState(work)!, Date.now())).toContain("rebased, push with --force-with-lease");
        const reflog = join(work, ".git", "logs", "refs", "heads", "master");
        renameSync(reflog, `${reflog}.saved`);
        // A new HEAD invalidates the cached evidence while keeping the branch divergent.
        run(["commit", "-q", "--allow-empty", "-m", "after expired reflog"]);
        const state = unpushedState(work);
        expect(state?.count).toBe(3);
        expect(reminderLine(state!, Date.now())).toContain("diverged");
        expect(reminderLine(state!, Date.now())).not.toContain("--force-with-lease");
    });

    it.each(["amend", "repeated rebase"])("keeps rebase evidence after %s", (change) => {
        const { work, run } = pushedClone();
        run(["commit", "-q", "--allow-empty", "-m", "published change"]);
        run(["push", "-q"]);
        run(["commit", "-q", "--allow-empty", "-m", "local change"]);
        if (change === "amend") {
            run(["commit", "-q", "--amend", "--allow-empty", "-m", "amended local change"]);
        }

        run(["checkout", "-q", "-b", "first-base", "HEAD~2"]);
        run(["commit", "-q", "--allow-empty", "-m", "first shared change"]);
        run(["update-ref", "refs/remotes/origin/shared", "HEAD"]);
        run(["checkout", "-q", "master"]);
        run(["rebase", "--reapply-cherry-picks", "--empty=keep", "--onto", "first-base", "HEAD~2"]);
        if (change === "repeated rebase") {
            run(["checkout", "-q", "-b", "second-base", "first-base"]);
            run(["commit", "-q", "--allow-empty", "-m", "second shared change"]);
            run(["update-ref", "refs/remotes/origin/shared", "HEAD"]);
            run(["checkout", "-q", "master"]);
            run(["rebase", "--reapply-cherry-picks", "--empty=keep", "--onto", "second-base", "first-base"]);
        }

        const state = unpushedState(work);
        expect(state?.count).toBe(2);
        expect(reminderLine(state!, Date.now())).toContain("rebased, push with --force-with-lease");
    });

    it("keeps synced, behind, detached and missing-upstream checkouts quiet", () => {
        const { work, run } = pushedClone();
        expect(unpushedState(work)?.count).toBe(0);
        run(["checkout", "-q", "-b", "remote-work"]);
        commit(run, 1);
        run(["push", "-q", "origin", "HEAD:master"]);
        run(["checkout", "-q", "master"]);
        expect(unpushedReminders([work], config)).toEqual([]);
        run(["checkout", "-q", "--detach"]);
        expect(unpushedState(work)).toBeNull();
        run(["checkout", "-q", "-b", "local-only"]);
        commit(run, 5);
        expect(unpushedState(work)).toBeNull();
    });

    it("a branch tracking a local branch counts only what is past that branch", () => {
        const { work, run } = pushedClone();
        // master holds a commit no remote has; the local-tracking branch starts in sync with it.
        commit(run, 1, new Date(Date.now() - 2 * hour));
        run(["checkout", "-q", "-b", "local-tracking"]);
        run(["branch", "--set-upstream-to=master"]);

        expect(unpushedState(work)?.count).toBe(0);

        commit(run, 2);
        expect(unpushedState(work)?.count).toBe(2);
    });

    it("a new upstream set without moving a ref drops the cache, so the next turn recovers", () => {
        const { work, run } = pushedClone();
        commit(run, 2);
        expect(unpushedState(work)?.count).toBe(2);

        run(["push", "-q", "origin", "HEAD:refs/heads/other"]);
        run(["branch", "--set-upstream-to=origin/other"]);

        // The turn that sees the new upstream refuses to guess from the old ancestry; the next one walks it again.
        expect(unpushedState(work)).toBeNull();
        expect(unpushedState(work)?.count).toBe(0);
    });

    it("recomputes old cache records and persists the new count on disk", async () => {
        const { work, run } = pushedClone();
        mergeRemote(run);
        unpushedState(work);
        const file = join(unpushedRoot(), `${Bun.hash(work).toString(36)}.json`);
        const head = readFileSync(join(work, ".git", "refs", "heads", "topic"), "utf8").trim();
        const upstream = readFileSync(join(work, ".git", "refs", "remotes", "origin", "master"), "utf8").trim();
        writeFileSync(file, SafeJSON.stringify({ key: `${head}:${upstream}`, count: 8, oldestMs: 1 }));
        const fresh = await withSpawnCounter(async () => unpushedState(work));
        expect(fresh.result?.count).toBe(1);
        expect(fresh.count).toBe(2);
        const saved = SafeJSON.parse(readFileSync(file, "utf8"));
        expect(saved).toMatchObject({ count: 1, history: { diverged: false, rebased: false } });
        expect((await withSpawnCounter(async () => unpushedState(work))).count).toBe(1);
    });

    it.each(["history", "count", "revisions"])("recomputes an incomplete cache missing %s", async (field) => {
        const { work, run } = pushedClone();
        commit(run, 1);
        unpushedState(work);
        const file = join(unpushedRoot(), `${Bun.hash(work).toString(36)}.json`);
        const partial: unknown = SafeJSON.parse(readFileSync(file, "utf8"));
        if (!isJsonObject(partial)) {
            throw new Error("The fixture cache must be an object");
        }

        delete partial[field];
        writeFileSync(file, SafeJSON.stringify(partial));
        const refreshed = await withSpawnCounter(async () => unpushedState(work));
        expect(refreshed.result?.count).toBe(1);
        expect(refreshed.count).toBe(2);
        const persisted = SafeJSON.parse(readFileSync(file, "utf8"));
        expect(persisted).toMatchObject({ count: 1, history: { diverged: false, rebased: false } });
        expect((await withSpawnCounter(async () => unpushedState(work))).count).toBe(1);
    });

    it("uses packed refs for the cheap ancestry preflight and notices a new HEAD", async () => {
        const { work, run } = pushedClone();
        commit(run, 1);
        unpushedState(work);
        run(["pack-refs", "--all"]);
        const packed = await withSpawnCounter(async () => unpushedState(work));
        expect(packed.result?.count).toBe(1);
        expect(packed.count).toBe(1);
        expect(packed.spawns[0].cmd).not.toContain("HEAD...@{u}");
        commit(run, 1);
        const changed = await withSpawnCounter(async () => unpushedState(work));
        expect(changed.result?.count).toBe(2);
        expect(changed.count).toBe(2);
        expect(changed.spawns[0].cmd).toContain("HEAD...@{u}");
    });

    it("fails quiet if HEAD races the ancestry preflight, then recomputes next turn", () => {
        const { work, run } = pushedClone();
        commit(run, 1);
        unpushedState(work);
        const ref = join(work, ".git", "refs", "heads", "master");
        const oldOid = readFileSync(ref, "utf8");
        commit(run, 1);
        const newOid = readFileSync(ref, "utf8");
        writeFileSync(ref, oldOid);
        const original = Bun.spawnSync;
        const spy = spyOn(Bun, "spawnSync").mockImplementationOnce((...args) => {
            writeFileSync(ref, newOid);
            return Reflect.apply(original, Bun, args);
        });

        try {
            expect(unpushedState(work)).toBeNull();
        } finally {
            spy.mockRestore();
        }

        expect(unpushedState(work)?.count).toBe(2);
    });

    it("spends two git processes on a new HEAD and one once it is cached", async () => {
        const { work, run } = pushedClone();

        commit(run, 2);

        const first = await withSpawnCounter(async () => unpushedState(work));
        const again = await withSpawnCounter(async () => unpushedState(work));

        expect(first.result?.count).toBe(2);
        expect(first.count).toBe(2);
        expect(again.count).toBe(1);
        expect(again.result?.count).toBe(2);
    });

    it("the installer wires Stop for it alone, and not UserPromptSubmit", () => {
        const kinds = (overrides: { decisions: boolean; unpushed: boolean }) =>
            wantedEntryKinds(DEFAULT_HOOKS_CONFIG, overrides);
        const events = entriesFor("/dist", kinds({ decisions: false, unpushed: true })).map((item) => item.event);

        expect(events).toContain("Stop");
        expect(events).not.toContain("UserPromptSubmit");
        expect(
            entriesFor("/dist", kinds({ decisions: false, unpushed: false })).map((item) => item.event)
        ).not.toContain("Stop");
    });

    it("its thresholds are settable and validated", () => {
        const next = applySetting(DEFAULT_HOOKS_CONFIG, "unpushed.maxCommits", "5");

        expect(next.unpushed.maxCommits).toBe(5);
        expect(applySetting(next, "unpushed.enabled", "false").unpushed.enabled).toBe(false);
        expect(() => applySetting(next, "unpushed.maxAgeMinutes", "0")).toThrow(/at least 1/);
        expect(() => applySetting(next, "unpushed.often", "1")).toThrow(/unknown key/);
    });
});

describe("Codex wiring", () => {
    const timing = {
        hooks: [{ type: "command", command: "/home/alice/.claude/hooks/timing.sh", timeout: 5 }],
        matcher: "Bash",
    };

    function codexFile(value: unknown): string {
        const path = join(mkdtempSync(join(tmpdir(), "gt-codex-")), "hooks.json");

        writeFileSync(path, SafeJSON.stringify(value));
        return path;
    }

    it("appends after every existing entry, so the entries Codex already trusts keep their index", () => {
        const path = codexFile({ hooks: { PreToolUse: [timing], PostToolUse: [timing] } });
        const result = installCodexHooks({ dist: "/dist", path, write: true, diff: true });
        const written = readSettings(path);

        expect(result.added).toEqual(["PreToolUse", "PostToolUse"]);
        expect(written.hooks?.PreToolUse?.[0]).toEqual(timing);
        expect(written.hooks?.PreToolUse?.[1]?.hooks[0]?.command).toBe("bun '/dist/src/agents/bin/hook-pre.ts'");
        expect(written.hooks?.PostToolUse?.[1]?.hooks[0]?.command).toBe("bun '/dist/src/agents/bin/hook-diff-post.ts'");
        expect(existsSync(`${path}.pre-agents-hooks`)).toBe(true);
    });

    it("a second run changes nothing; a new dist replaces our entry IN PLACE", () => {
        const path = codexFile({ hooks: { PreToolUse: [timing] } });

        installCodexHooks({ dist: "/dist", path, write: true, diff: false });
        expect(installCodexHooks({ dist: "/dist", path, write: true, diff: false }).changed).toBe(false);

        writeFileSync(
            path,
            SafeJSON.stringify({
                hooks: { PreToolUse: [codexEntriesFor("/old", { diff: false })[0]?.entry, timing] },
            })
        );

        const result = installCodexHooks({ dist: "/dist", path, write: true, diff: false });
        const list = readSettings(path).hooks?.PreToolUse ?? [];

        expect(result.updated).toEqual(["PreToolUse"]);
        expect(list[0]?.hooks[0]?.command).toBe("bun '/dist/src/agents/bin/hook-pre.ts'");
        expect(list[1]).toEqual(timing);
    });

    it("the diff off removes our post entry; uninstall removes only ours", () => {
        const path = codexFile({ hooks: { PreToolUse: [timing], PostToolUse: [timing] } });

        installCodexHooks({ dist: "/dist", path, write: true, diff: true });
        expect(installCodexHooks({ dist: "/dist", path, write: true, diff: false }).removed).toEqual(["PostToolUse"]);
        expect(uninstallCodexHooks({ path, write: true }).removed).toBe(1);
        expect(readSettings(path).hooks).toEqual({ PreToolUse: [timing], PostToolUse: [timing] });
    });

    it("reports which of our positions config.toml holds a trust entry for, and survives a broken file", () => {
        const path = codexFile({ hooks: { PreToolUse: [timing] } });
        const configPath = join(path, "..", "config.toml");

        expect(codexWiring({ dist: "/dist", path, configPath, diff: false }).state).toBe("missing");

        installCodexHooks({ dist: "/dist", path, write: true, diff: false });
        writeFileSync(configPath, `[hooks.state."${path}:pre_tool_use:1:0"]\ntrusted_hash = "sha256:x"\n`);

        expect(codexWiring({ dist: "/dist", path, configPath, diff: false })).toMatchObject({
            state: "installed",
            trust: [{ event: "PreToolUse", key: `${path}:pre_tool_use:1:0`, recorded: true }],
        });
        expect(codexWiring({ dist: "/dist", path, configPath, diff: true }).state).toBe("stale");

        writeFileSync(path, "{ not json");
        expect(codexWiring({ dist: "/dist", path, configPath }).error).toBeDefined();
    });
});

describe("the pool's folder on the PATH of a session", () => {
    const call = (mode: string, command = "swift build") => ({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        permission_mode: mode,
        session_id: "s-pool",
        tool_input: { command, timeout: 5 },
    });
    const home = realpathSync(mkdtempSync(join(tmpdir(), "gt-pool-path-")));
    const pool = join(home, ".genesis-tools", "pool");
    const install = (): void => {
        mkdirSync(join(pool, "bin"), { recursive: true });
        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(join(home, ".genesis-tools", "agents", "hooks.json"), SafeJSON.stringify({ shadow: false }));
        writeFileSync(join(pool, "bin", "bun"), "");
        writeFileSync(join(pool, "front.js"), "");
        writeFileSync(join(pool, "installed"), "");
    };
    const run = async (script: string, payload: Record<string, unknown>, variables = {}): Promise<string> => {
        const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "bin", script)], {
            env: { ...process.env, GENESIS_TOOLS_HOME: home, AGENTS_HOOKS_DISABLE: "", ...variables },
            stdin: new Blob([SafeJSON.stringify({ cwd: home, ...payload })]),
            stdout: "pipe",
        });
        const printed = await new Response(proc.stdout).text();
        expect(await proc.exited).toBe(0);
        return printed;
    };

    it("a session that runs already gets it with its next command, only while the pool is on and nobody is asked", async () => {
        const changed = async (mode: string): Promise<unknown> => {
            const printed = await run("hook-pre.ts", call(mode));
            return printed ? SafeJSON.parse(printed, { strict: true }).hookSpecificOutput.updatedInput : null;
        };

        expect(await changed("bypassPermissions")).toBeNull();
        install();
        expect(await changed("bypassPermissions")).toEqual({
            command: `PATH=${join(pool, "bin")}:"$PATH"\nswift build`,
            timeout: 5,
        });
        // Claude Code checks its permission rules against the changed command, so the user would be asked.
        expect(await changed("default")).toBeNull();
        writeFileSync(join(pool, "off"), "");
        expect(await changed("bypassPermissions")).toBeNull();
        mkdirSync(join(pool, "trial"));
        writeFileSync(join(pool, "trial", "s-pool"), "{}");
        expect(await changed("bypassPermissions")).not.toBeNull();
    });

    it("the other hooks read the command as the agent wrote it", () => {
        install();
        env.testing.set("GENESIS_TOOLS_HOME", home);

        try {
            const command = `PATH=${join(pool, "bin")}:"$PATH"\nswift build`;
            expect(parseHookPayload(SafeJSON.stringify(call("default", command)))?.command).toBe("swift build");
        } finally {
            env.testing.unset("GENESIS_TOOLS_HOME");
        }
    });

    it("a new session gets it once, from the file that Claude Code runs before each command", async () => {
        install();
        const file = join(home, "env.sh");
        const start = { hook_event_name: "SessionStart", source: "startup", session_id: "s-pool" };
        writeFileSync(file, "export OTHER=1\n");
        // A trial of another session wrote the shims, and nobody installed the pool.
        rmSync(join(pool, "installed"));
        await run("hook-session-start.ts", { ...start, session_id: "s-other" }, { CLAUDE_ENV_FILE: file });
        expect(readFileSync(file, "utf8")).toBe("export OTHER=1\n");
        writeFileSync(join(pool, "installed"), "");
        await run("hook-session-start.ts", start, { CLAUDE_ENV_FILE: file });
        await run("hook-session-start.ts", start, { CLAUDE_ENV_FILE: file });
        const shell = Bun.spawnSync(["/bin/sh", "-c", `PATH=/usr/bin:/bin; . '${file}'; . '${file}'; echo "$PATH"`], {
            env: process.env,
        });
        expect(shell.stdout.toString().trim()).toBe(`${join(pool, "bin")}:/usr/bin:/bin`);
        expect(readFileSync(file, "utf8").split("\n")).toHaveLength(3);
    });
});

describe("lastSeenPerHarness", () => {
    it("takes the newest record per harness, and reads the rotated generation for a harness the current one lacks", () => {
        const dir = mkdtempSync(join(tmpdir(), "gt-seen-"));
        const log = join(dir, "agents-hooks.jsonl");
        const record = (harness: string, at: string): string => SafeJSON.stringify({ at, harness, phase: "guard" });

        writeFileSync(
            log,
            ["{cut in half", record("claude", "2026-10-12T10:00:00Z"), record("claude", "2026-10-12T11:00:00Z")].join(
                "\n"
            )
        );
        writeFileSync(`${log}.1`, record("grok", "2026-10-11T09:00:00Z"));

        expect(lastSeenPerHarness(log)).toEqual({ claude: "2026-10-12T11:00:00Z", grok: "2026-10-11T09:00:00Z" });
    });
});

describe("HARNESS_HOOK_FACTS", () => {
    it("each harness names what its hooks may assume", () => {
        expect(HARNESS_HOOK_FACTS.claude).toEqual({
            diffLogFromTranscript: true,
            readToolCalls: claudeToolCalls,
            activeSince: claudeActiveSince,
            modsDrawDiffs: true,
            scriptCalls: expect.objectContaining({ prefix: "repl_", rowPrefix: "toolu_" }),
            settingsModel: true,
            currentModel: claudeCurrentModel,
            subagentTranscript: expect.any(Function),
            pathFromSnapshot: true,
            honoursBareGlobQualifier: false,
            shellMarkers: ["CLAUDECODE"],
            rendersAnsiDiffs: true,
            turnIsPromptId: true,
            runsClaudeSettingsHooks: true,
            subagentStart: { readOnlyTypes: expect.arrayContaining(["Explore", "Plan"]) },
            agentsTalkHint: expect.any(Function),
            promisesFileTracking: true,
            compactBoundaryRows: true,
            compactedSince: claudeCompactedSince,
            homeBindsAccount: false,
            launchAuthFromAncestor: true,
            journalOmitsProvider: true,
            payload: expect.objectContaining({ spelling: "snake_case", subagentIdField: "agent_id" }),
        });
        expect(HARNESS_HOOK_FACTS.grok).toEqual({
            diffLogFromTranscript: true,
            readToolCalls: grokToolCalls,
            activeSince: grokActiveSince,
            modsDrawDiffs: false,
            scriptCalls: null,
            settingsModel: false,
            currentModel: grokCurrentModel,
            subagentTranscript: expect.any(Function),
            pathFromSnapshot: false,
            honoursBareGlobQualifier: true,
            shellMarkers: [],
            rendersAnsiDiffs: false,
            turnIsPromptId: false,
            runsClaudeSettingsHooks: true,
            subagentStart: null,
            agentsTalkHint: expect.any(Function),
            promisesFileTracking: false,
            compactBoundaryRows: false,
            compactedSince: grokCompactedSince,
            homeBindsAccount: true,
            launchAuthFromAncestor: false,
            journalOmitsProvider: false,
            payload: expect.objectContaining({ spelling: "camelCase", turnIdField: "promptId" }),
        });
        expect(HARNESS_HOOK_FACTS.codex).toEqual({
            diffLogFromTranscript: false,
            readToolCalls: codexToolCalls,
            activeSince: codexActiveSince,
            modsDrawDiffs: false,
            scriptCalls: null,
            settingsModel: false,
            currentModel: codexCurrentModel,
            subagentTranscript: expect.any(Function),
            pathFromSnapshot: false,
            honoursBareGlobQualifier: true,
            shellMarkers: ["CODEX_SHELL", "CODEX_CI"],
            rendersAnsiDiffs: true,
            turnIsPromptId: false,
            runsClaudeSettingsHooks: false,
            subagentStart: null,
            agentsTalkHint: expect.any(Function),
            promisesFileTracking: false,
            compactBoundaryRows: false,
            compactedSince: codexCompactedSince,
            homeBindsAccount: true,
            launchAuthFromAncestor: false,
            journalOmitsProvider: false,
            payload: expect.objectContaining({ spelling: "snake_case", turnIdField: "turn_id", nullTranscript: true }),
        });
        expect(harnessHookFacts("cursor")).toBeUndefined();
        expect(harnessHookFacts("constructor")).toBeUndefined();
    });

    it("a Claude code-mode script's shell call has no row of its own; a Bash tool call has one", () => {
        expect(callHasOwnRow(HARNESS_HOOK_FACTS.claude, "repl_da72304f-7185-4763-a0b9-5381f7e062c0")).toBe(false);
        expect(callHasOwnRow(HARNESS_HOOK_FACTS.claude, "toolu_01JMBRPQRSipAuSW9VpEegK7")).toBe(true);
        expect(callHasOwnRow(HARNESS_HOOK_FACTS.claude, undefined)).toBe(true);
        expect(callHasOwnRow(HARNESS_HOOK_FACTS.codex, "repl_x")).toBe(true);
        expect(callHasOwnRow(HARNESS_HOOK_FACTS.grok, "repl_x")).toBe(true);
        expect(HARNESS_HOOK_FACTS.claude.scriptCalls?.codeModeOn({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" })).toBe(
            true
        );
        expect(HARNESS_HOOK_FACTS.claude.scriptCalls?.codeModeOn({ CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "0" })).toBe(
            false
        );
        expect(HARNESS_HOOK_FACTS.claude.scriptCalls?.codeModeOn({})).toBe(false);
    });
});

describe("scriptCallIdNotice", () => {
    const claude = HARNESS_HOOK_FACTS.claude;
    const codeMode = { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" };
    const hour = 60 * 60 * 1000;
    const start = Date.parse("2026-11-25T08:00:00Z");
    const fresh = () => join(mkdtempSync(join(tmpdir(), "gt-script-calls-")), "stamp.json");
    const notice = (
        stampPath: string,
        toolUseId: string | undefined,
        now: number,
        vars: Record<string, string> = codeMode
    ) => scriptCallIdNotice({ harness: "claude", facts: claude, toolUseId, vars, now, stampPath });

    it("stays quiet while a script's calls keep their prefix, and a first tool call only starts the clock", async () => {
        const stamp = fresh();

        expect(await notice(stamp, "toolu_01JMBRPQRSipAuSW9VpEegK7", start)).toBeNull();
        expect(await notice(stamp, "repl_da72304f-7185-4763-a0b9-5381f7e062c0", start + hour)).toBeNull();
        expect(await notice(stamp, "toolu_01JMBRPQRSipAuSW9VpEegK7", start + 20 * hour)).toBeNull();
        expect(await notice(stamp, undefined, start + 90 * hour)).toBeNull();
        expect(
            await scriptCallIdNotice({
                harness: "codex",
                facts: HARNESS_HOOK_FACTS.codex,
                toolUseId: "call_x",
                vars: codeMode,
                now: start,
                stampPath: stamp,
            })
        ).toBeNull();
    });

    it("concurrent hooks claim one warning interval", async () => {
        const stamp = fresh();
        const script = [
            `import { scriptCallIdNotice } from ${SafeJSON.stringify(join(import.meta.dir, "diff/script-calls.ts"))};`,
            `import { HARNESS_HOOK_FACTS } from ${SafeJSON.stringify(join(import.meta.dir, "payload.ts"))};`,
            `const message = await scriptCallIdNotice({harness:"claude",facts:HARNESS_HOOK_FACTS.claude,toolUseId:"changed_1234",vars:{},now:${start},stampPath:${SafeJSON.stringify(stamp)}});`,
            'process.stdout.write(message ? "warn" : "quiet");',
        ].join("\n");
        const outputs = await Promise.all(
            Array.from({ length: 3 }, async () => {
                const child = await boundedCommand({ command: [process.execPath, "-e", script], timeoutMs: 5_000 });
                expect(child.status).toBe(0);
                return child.stdout;
            })
        );
        expect(outputs.filter((output) => output === "warn")).toHaveLength(1);
    });

    it("speaks once a day when code mode is on and no script call ran for a day", async () => {
        const stamp = fresh();

        expect(await notice(stamp, "repl_da72304f-7185-4763-a0b9-5381f7e062c0", start)).toBeNull();
        // Code mode off: a tool call is no sign.
        expect(await notice(stamp, "toolu_01JMBRPQRSipAuSW9VpEegK7", start + 30 * hour, {})).toBeNull();

        const first = await notice(stamp, "toolu_01JMBRPQRSipAuSW9VpEegK7", start + 30 * hour);

        expect(first).toContain("no shell call with the `repl_` prefix of a script's call ran for 30 hours");
        expect(await notice(stamp, "toolu_01JMBRPQRSipAuSW9VpEegK7", start + 31 * hour)).toBeNull();
        expect(await notice(stamp, "toolu_01JMBRPQRSipAuSW9VpEegK7", start + 55 * hour)).toContain("ran for 55 hours");
    });

    it("speaks at once about an id with neither prefix, then not again that day", async () => {
        const stamp = fresh();
        const renamed = await notice(stamp, "script_8c1f0e2a-77aa-4f3e-9d11-0b5e3f2a9c41", start);

        expect(renamed).toContain("(`script_8c1f0…`) has neither the `toolu_` prefix");
        expect(await notice(stamp, "script_8c1f0e2a-77aa-4f3e-9d11-0b5e3f2a9c41", start + hour)).toBeNull();
        expect(readFileSync(stamp, "utf8")).toContain(String(start));
    });
});

describe("rm request notice", () => {
    const sessionId = "aaaaaaaa-1111-4111-8111-111111111111";
    const now = new Date("2026-11-01T14:00:00.000Z");
    const request = (id: string, minutesAgo: number, session = sessionId): RmRequest => ({
        id,
        kind: "delete",
        createdAt: new Date(now.getTime() - minutesAgo * 60_000).toISOString(),
        caller: { agent: "claude-code", sessionId: session, isInAgent: true },
        cwd: "/work/shop",
        reason: null,
        targets: [{ path: "/work/shop/.smoke.tmp.ts", kind: "file", rule: "default", reason: "no rule allows it" }],
        status: "pending",
    });
    const deps = {
        now: () => now,
        requests: () => [request("k7m2qd", 1), request("old111", 90), request("othr22", 1, "bbbb")],
    };
    const payloadOf = (command: string, stdout = "") =>
        parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PostToolUse",
                session_id: sessionId,
                tool_name: "Bash",
                tool_input: { command },
                tool_response: { stdout, stderr: "" },
            })
        );

    it("repeats a request the call opened when its output was cut", async () => {
        const payload = payloadOf("tools rm ./.smoke.tmp.ts > /dev/null 2>&1");
        const notice = payload ? await rmRequestNotice(payload, deps) : null;

        expect(notice).toContain("rm request k7m2qd: 1 path waits for the user. Do not run approve yourself.");
        expect(notice).not.toContain("old111");
        expect(notice).not.toContain("othr22");
    });

    it("stays quiet when the output already named the request, and for any other command", async () => {
        const shown = payloadOf("tools rm ./.smoke.tmp.ts", "rm request k7m2qd: 1 path waits for the user.");
        const other = payloadOf("ls -la");

        expect(shown ? await rmRequestNotice(shown, deps) : "missing").toBeNull();
        expect(other ? await rmRequestNotice(other, deps) : "missing").toBeNull();
    });
});

it("classifies Copilot hook spellings as Copilot callers and leaves turn and parent agent ids in raw", () => {
    const cases = [
        {
            raw: {
                hookEventName: "subagentStop",
                sessionId: "s",
                agentId: "child",
                parentAgentId: "parent",
                turnId: "turn",
            },
            harness: "grok",
        },
        {
            raw: {
                hook_event_name: "SubagentStop",
                session_id: "s",
                agent_id: "child",
                parent_agent_id: "parent",
                turn_id: "turn",
            },
            harness: "claude",
        },
    ] as const;
    for (const { raw, harness } of cases) {
        const parsed = parseHookPayload(SafeJSON.stringify(raw));
        // The dialect stays the harness of its spelling; who sent it is Copilot, by its parent agent id.
        expect(detectHarness(raw)).toBe(harness);
        expect(detectHookCaller(raw)).toBe("copilot");
        expect(parsed).toMatchObject({ harness, caller: "copilot", sessionId: "s", agentId: "child", raw });
        expect(parsed).not.toHaveProperty("turnId");
        expect(parsed).not.toHaveProperty("parentAgentId");
    }
});

describe("what a hook process imports", () => {
    // Regression test: the payload parser was wrapped by the profiler, whose import (its config, so `Storage`) was
    // 27 ms of CPU in each hook process, before and after every Bash call (measured 2026-11-10).
    it("keeps the profiler and its config out of the hooks that run on every tool call", async () => {
        const bin = join(import.meta.dir, "..", "..", "bin");
        const built = await Bun.build({
            entrypoints: ["hook-pre.ts", "hook-diff-post.ts", "hook-guard.ts"].map((name) => join(bin, name)),
            target: "bun",
            metafile: true,
            throw: false,
        });
        const files = Object.keys(built.metafile?.inputs ?? {});

        expect(files.some((file) => file.endsWith("lib/hooks/payload.ts"))).toBe(true);
        expect(files.filter((file) => /utils\/(?:profile|GenesisTools)\//.test(file))).toEqual([]);
    });
});

describe("the genesis_replace MCP tool reaches the diff hooks as a fable-replace call", () => {
    it("is diffed under any server prefix, and the read-only find tool is not", () => {
        expect(isReplaceTool("mcp__genesis-tools__genesis_replace")).toBe(true);
        expect(isDiffedTool("mcp__genesis-tools__genesis_replace")).toBe(true);
        expect(isReplaceTool("mcp__genesis-tools__genesis_replace_find")).toBe(false);
        expect(isDiffedTool("mcp__other__read_file")).toBe(false);
    });

    it("its command is fable-replace in the edits' cwd, with each file the edits name", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: "mcp__genesis-tools__genesis_replace",
                session_id: "s1",
                tool_use_id: "t1",
                cwd: "/work/session",
                tool_input: {
                    cwd: "/work/repo",
                    edits: [
                        { file: "src/a.ts", ops: [] },
                        { file: "src/b.ts", renameTo: "src/c.ts" },
                        { move: { from: "src/d.ts", symbol: "d" }, to: "src/e.ts" },
                    ],
                    renameModule: { file: "src/Foo.ts", symbol: "Foo", to: "Bar", roots: ["src"] },
                },
            })
        );

        expect(payload?.command).toBe(
            "'fable-replace' '--cwd' '/work/repo' 'src/a.ts' 'src/b.ts' 'src/c.ts' 'src/d.ts' 'src/e.ts' 'src/Foo.ts'"
        );
    });

    it("names the file of a flat item", () => {
        const payload = parseHookPayload(
            SafeJSON.stringify({
                hook_event_name: "PreToolUse",
                tool_name: "mcp__genesis-tools__genesis_replace",
                tool_input: { cwd: "/work/repo", file: "src/a.ts", find: "x", replace: "y", renameTo: "src/b.ts" },
            })
        );

        expect(payload?.command).toBe("'fable-replace' '--cwd' '/work/repo' 'src/a.ts' 'src/b.ts'");
    });
});

describe("the subagent edit nudge", () => {
    const OFF = { subagentStart: false };
    const ON = { harnesses: { claude: { subagentStart: true }, codex: OFF, grok: OFF } };
    const speaking: ReplaceNudgeFacts = {
        caller: "claude",
        settings: ON,
        agentType: "general-purpose",
        agentTools: null,
        server: "configured",
    };

    it("is off by default, turns on per harness, and drops a broken value", () => {
        const key = "replaceNudge.harnesses.claude.subagentStart";

        expect(DEFAULT_HOOKS_CONFIG.replaceNudge.harnesses.claude.subagentStart).toBe(false);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, key, "on").replaceNudge).toEqual(ON);
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "replaceNudge.harnesses.codex.subagentStart", "on")).toThrow(
            "not supported"
        );

        const problems: string[] = [];
        const merged = REPLACE_NUDGE_HOOK_SECTION.merge(
            { harnesses: { claude: { subagentStart: "yes" }, grok: { subagentStart: true } } },
            problems
        );

        expect(merged.harnesses.claude.subagentStart).toBe(false);
        expect(problems).toHaveLength(2);
    });

    it("a switch that is stored as anything but true or false is named, in each section", () => {
        const problems: string[] = [];

        HOOK_CONFIG_SECTIONS.orders.merge({ deliver: "on", detect: 1 }, problems);
        HOOK_CONFIG_SECTIONS.worktreeCleanup.merge({ enabled: "true" }, problems);
        HOOK_CONFIG_SECTIONS.openPrs.merge({ enabled: "true" }, problems);

        expect(problems.map((problem) => problem.split(" ")[0])).toEqual([
            "orders.deliver",
            "orders.detect",
            "worktreeCleanup.enabled",
            "openPrs.enabled",
        ]);
    });

    it("wires SubagentStart only while on", () => {
        const events = (config: typeof DEFAULT_HOOKS_CONFIG) =>
            entriesFor("/dist", wantedEntryKinds(config, {})).map((item) => item.event);

        expect(events(DEFAULT_HOOKS_CONFIG)).not.toContain("SubagentStart");
        expect(events({ ...DEFAULT_HOOKS_CONFIG, replaceNudge: ON })).toContain("SubagentStart");
    });

    it("speaks with one marked line that names the tool and asks for no checks", () => {
        const verdict = decideReplaceNudge(speaking);

        expect(verdict).toEqual({ speak: true, text: REPLACE_NUDGE_TEXT });
        expect(REPLACE_NUDGE_TEXT.startsWith("[genesis_replace] ")).toBe(true);
        expect(REPLACE_NUDGE_TEXT).toContain("mcp__genesis-tools__genesis_replace");
        expect(REPLACE_NUDGE_TEXT).not.toMatch(/\n|check|test/i);
    });

    it.each<[string, Partial<ReplaceNudgeFacts>]>([
        ["another harness", { caller: "grok" }],
        ["the setting off", { settings: DEFAULT_HOOKS_CONFIG.replaceNudge }],
        ["a read-only built-in type", { agentType: "Explore" }],
        ["a tool list without the tool", { agentTools: ["Read", "Edit", "Bash"] }],
        ["the tool of another server", { agentTools: ["Read", "mcp__other__genesis_replace"] }],
        ["no server", { server: "absent" }],
        ["an unreadable MCP config", { server: "unreadable" }],
    ])("stays silent for %s", (_name, facts) => {
        expect(decideReplaceNudge({ ...speaking, ...facts }).speak).toBe(false);
    });

    it("reads a tool list inline or as a block, and none when the definition names none", () => {
        expect(toolsOfDefinition("---\nname: a\ntools: Read, Edit\n---\nbody")).toEqual(["Read", "Edit"]);
        expect(toolsOfDefinition('---\ntools:\n  - Read\n  - "Grep"\nmodel: sonnet\n---')).toEqual(["Read", "Grep"]);
        expect(toolsOfDefinition("---\nname: a\n---\ntools: Read")).toBeNull();
    });

    it("the hook script reads the config and the MCP registration, and prints the line only then", async () => {
        const home = mkdtempSync(join(tmpdir(), "gt-nudge-"));
        const claude = join(home, "claude");
        const project = join(home, "shop");

        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        mkdirSync(claude, { recursive: true });
        mkdirSync(join(project, ".claude", "agents"), { recursive: true });
        writeFileSync(
            join(home, ".genesis-tools", "agents", "hooks.json"),
            SafeJSON.stringify({ shadow: false, replaceNudge: ON })
        );
        writeFileSync(join(project, ".claude", "agents", "reader.md"), "---\ntools: Read, Grep\n---\n");

        const run = async (registration: unknown, agentType: string): Promise<string> => {
            writeFileSync(join(claude, ".claude.json"), SafeJSON.stringify(registration));
            const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "bin", "hook-subagent-start.ts")], {
                env: { ...process.env, GENESIS_TOOLS_HOME: home, CLAUDE_CONFIG_DIR: claude, AGENTS_HOOKS_DISABLE: "" },
                stdin: new Blob([
                    SafeJSON.stringify({
                        hook_event_name: "SubagentStart",
                        session_id: "s1",
                        agent_id: "a1",
                        agent_type: agentType,
                        cwd: project,
                    }),
                ]),
                stdout: "pipe",
            });

            const printed = await new Response(proc.stdout).text();
            expect(await proc.exited).toBe(0);
            return printed;
        };
        const registered = { mcpServers: { "genesis-tools": { command: "tools" } } };

        expect(SafeJSON.parse(await run(registered, "general-purpose"))).toEqual({
            hookSpecificOutput: { hookEventName: "SubagentStart", additionalContext: REPLACE_NUDGE_TEXT },
        });
        expect(await run(registered, "reader")).toBe("");

        // A definition that cannot be read costs the nudge, never the orders.
        const hooksJson = join(home, ".genesis-tools", "agents", "hooks.json");
        const order = {
            id: "o_1",
            text: "Use staging.",
            scope: { kind: "everywhere" },
            state: "active",
            createdAt: new Date().toISOString(),
            until: new Date(Date.now() + 86_400_000).toISOString(),
        };

        mkdirSync(join(project, ".claude", "agents", "broken.md"));
        writeFileSync(
            join(home, ".genesis-tools", "agents", "orders.json"),
            SafeJSON.stringify({ version: 1, orders: [order] })
        );
        writeFileSync(hooksJson, SafeJSON.stringify({ shadow: false, replaceNudge: ON, orders: { deliver: true } }));
        expect(await run(registered, "broken")).toContain(order.text);
        writeFileSync(hooksJson, SafeJSON.stringify({ shadow: false, replaceNudge: ON }));
        expect(
            await run(
                { ...registered, projects: { [home]: { disabledMcpServers: ["genesis-tools"] } } },
                "general-purpose"
            )
        ).toBe("");
        expect(await run({ mcpServers: {} }, "general-purpose")).toBe("");
    });
});

describe("the pull request opener", () => {
    const url = "https://github.com/acme/shop/pull/12";
    const call = { command: "gh pr create --fill", toolResponse: { stdout: `${url}\n` }, sessionId: "s1" };

    it("is off by default and wires the PostToolUse entry while on", () => {
        const on = applySetting(DEFAULT_HOOKS_CONFIG, "openPrs.enabled", "on");

        expect(DEFAULT_HOOKS_CONFIG.openPrs).toEqual({ enabled: false, app: "" });
        expect(applySetting(on, "openPrs.app", "Brave Browser").openPrs).toEqual({
            enabled: true,
            app: "Brave Browser",
        });
        expect(HOOK_CONFIG_SECTIONS.openPrs.entries(on.openPrs, {})).toEqual(["diff-post"]);
        expect(HOOK_CONFIG_SECTIONS.openPrs.entries(DEFAULT_HOOKS_CONFIG.openPrs, {})).toEqual([]);
    });

    it.each([
        ["gh pr create --fill", `Creating pull request\n${url}\n`, [url]],
        [
            "git push && glab mr create -y",
            "https://git.acme.test/a/b/-/merge_requests/7",
            ["https://git.acme.test/a/b/-/merge_requests/7"],
        ],
        ["gh pr create", `a pull request for branch "x" already exists:\n${url}`, []],
        ["gh pr view 12", url, []],
        ["gh pr create --help", "see https://cli.github.com/manual", []],
        ["gh pr create", `${url}/files`, []],
        [`echo gh pr create ${url}`, url, []],
        ['rg "gh pr create" docs', url, []],
        ["cat <<'EOF'\ngh pr create\nEOF", url, []],
        ["ls # then gh pr create", url, []],
        ["(cd shop && GH_PAGER= gh pr create)", url, [url]],
        ['url=$(gh pr create --fill); echo "$url"', url, [url]],
        [
            "gh pr create -H a; gh pr create -H b",
            `a pull request for branch "a" already exists:\n${url}\nhttps://github.com/acme/shop/pull/13\n`,
            ["https://github.com/acme/shop/pull/13"],
        ],
    ])("%s creates what its output names", (command, output, urls) => {
        expect(createdRequestUrls(command, output)).toEqual(urls);
    });

    it("opens a new request once, without focus, and nothing while off or on another system", async () => {
        const opened = new Set<string>();
        const ran: string[][] = [];
        const deps = {
            platform: "darwin" as NodeJS.Platform,
            claim: async (_session: string, urls: string[]) => {
                const fresh = urls.filter((one) => !opened.has(one));
                for (const one of fresh) {
                    opened.add(one);
                }

                return fresh;
            },
            run: (args: string[]) => {
                ran.push(args);
            },
        };

        expect(await openCreatedRequests(call, { enabled: false, app: "" }, deps)).toEqual([]);
        expect(await openCreatedRequests(call, { enabled: true, app: "" }, { ...deps, platform: "linux" })).toEqual([]);
        expect(await openCreatedRequests(call, { enabled: true, app: "Brave Browser" }, deps)).toEqual([url]);
        expect(await openCreatedRequests(call, { enabled: true, app: "Brave Browser" }, deps)).toEqual([]);
        expect(ran).toEqual([["open", "-g", "-a", "Brave Browser", url]]);
        expect(openArgs(url, "")).toEqual(["open", "-g", url]);
    });
});

describe("the worktree clean-up note", () => {
    const git = (cwd: string, ...args: string[]): string => {
        const run = Bun.spawnSync(["git", "-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], {
            env: process.env,
        });
        expect({ args, code: run.exitCode, stderr: run.exitCode === 0 ? "" : run.stderr.toString() }).toEqual({
            args,
            code: 0,
            stderr: "",
        });
        return run.stdout.toString().trim();
    };
    const commit = (cwd: string, name: string): void => {
        writeFileSync(join(cwd, name), name);
        git(cwd, "add", name);
        git(cwd, "commit", "-qm", name);
    };

    it("is off by default and wires the Stop entry while on", () => {
        const on = applySetting(DEFAULT_HOOKS_CONFIG, "worktreeCleanup.enabled", "on");

        expect(DEFAULT_HOOKS_CONFIG.worktreeCleanup).toEqual({ enabled: false });
        expect(HOOK_CONFIG_SECTIONS.worktreeCleanup.entries(on.worktreeCleanup, {})).toEqual(["stop"]);
        expect(HOOK_CONFIG_SECTIONS.worktreeCleanup.entries(DEFAULT_HOOKS_CONFIG.worktreeCleanup, {})).toEqual([]);
    });

    it("names a worktree that is clean and landed, and not a dirty, unlanded, told or foreign one", () => {
        const home = realpathSync(mkdtempSync(join(tmpdir(), "gt-cleanup-")));
        const main = join(home, "shop");
        const scratch = join(home, "sess-1");
        const wt = (name: string): string => join(scratch, name);

        mkdirSync(main);
        git(main, "init", "-qb", "main");
        commit(main, "a");
        for (const name of ["picked", "ahead", "dirty", "pushed"]) {
            git(main, "worktree", "add", "-qb", name, wt(name));
        }
        git(main, "worktree", "add", "-qb", "foreign", join(home, "foreign"));

        commit(wt("picked"), "b");
        git(main, "cherry-pick", "picked");
        commit(wt("ahead"), "c");
        writeFileSync(join(wt("dirty"), "new"), "x");
        commit(wt("pushed"), "d");
        git(main, "update-ref", "refs/remotes/origin/pushed", "pushed");

        const recorded = [...["picked", "ahead", "dirty", "pushed"].map(wt), join(home, "foreign"), main];
        const done = doneWorktrees({ sessionId: "sess-1", recorded, workedIn: [main], told: {} });

        expect(done.map(({ branch, landedOn }) => [branch, landedOn])).toEqual([
            ["picked", "main of shop"],
            ["pushed", "origin/pushed"],
        ]);

        // Told at this commit: silent, until a new commit lands.
        const told = Object.fromEntries(done.map(({ root, head }) => [root, head]));
        expect(doneWorktrees({ sessionId: "sess-1", recorded, workedIn: [], told })).toEqual([]);
        commit(wt("pushed"), "e");
        expect(doneWorktrees({ sessionId: "sess-1", recorded, workedIn: [], told })).toEqual([]);
        git(main, "update-ref", "refs/remotes/origin/pushed", "pushed");
        expect(doneWorktrees({ sessionId: "sess-1", recorded, workedIn: [], told }).map((one) => one.branch)).toEqual([
            "pushed",
        ]);

        // A worktree outside the session's folder counts once its calls worked in it.
        const foreign = join(home, "foreign");
        expect(
            doneWorktrees({ sessionId: "sess-1", recorded: [foreign], workedIn: [foreign], told: {} }).map(
                (one) => one.branch
            )
        ).toEqual(["foreign"]);
    }, 30_000);

    it("a git that gives no answer never reads as landed or clean", () => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), "gt-cleanup-")));
        const silent = {
            head: () => ({ branch: "x", oid: "1" }),
            clean: () => true,
            remoteWith: () => null,
            landedIn: () => false,
        };
        const base = { sessionId: "s", recorded: [root], workedIn: [root], told: {}, mainOf: () => "/main" };

        expect(doneWorktrees({ ...base, git: silent })).toEqual([]);
        expect(
            doneWorktrees({ ...base, git: { ...silent, remoteWith: () => "origin/x", clean: () => false } })
        ).toEqual([]);
        expect(doneWorktrees({ ...base, git: { ...silent, remoteWith: () => "origin/x" } })).toHaveLength(1);
        // The real one, on a folder that is no repository.
        expect(doneWorktrees(base)).toEqual([]);
    });

    it("the note gives the command, leaves the choice to the agent and asks for no review", () => {
        const note = cleanupNote([{ root: "/tmp/w x", branch: "feat/a", head: "1", landedOn: "origin/feat/a" }], {
            release: "/gt/worktree-lock.ts",
            sessionId: "s1",
        });

        expect(note).toStartWith("[worktree-cleanup] ");
        expect(note).toContain("'bun' '/gt/worktree-lock.ts' 'release' '/tmp/w x' '--session' 's1'");
        expect(note).toContain("keeps its worktree until the review fixes are in");
        expect(note).toContain("asks for no review");
    });

    it("the Stop hook sends the agent back once per commit, and never twice in one turn", async () => {
        const home = realpathSync(mkdtempSync(join(tmpdir(), "gt-cleanup-")));
        const main = join(home, "shop");
        const root = join(home, "sess-2", "w");
        const records = join(home, ".genesis-tools", "claude-code", "worktree-locks", "sess-2.json.d");

        mkdirSync(main);
        git(main, "init", "-qb", "main");
        commit(main, "a");
        git(main, "worktree", "add", "-qb", "w", root);
        mkdirSync(records, { recursive: true });
        writeFileSync(join(records, "1.json"), SafeJSON.stringify({ locks: [{ root }] }));
        mkdirSync(join(home, ".genesis-tools", "agents"), { recursive: true });
        writeFileSync(
            join(home, ".genesis-tools", "agents", "hooks.json"),
            SafeJSON.stringify({
                shadow: false,
                worktreeCleanup: { enabled: true },
                unpushed: { enabled: false },
                decisions: { stopHook: "off", questionNudge: "off", chatAnswers: "off" },
            })
        );

        const stop = async (active: boolean): Promise<string> => {
            const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "bin", "hook-stop.ts")], {
                env: { ...process.env, GENESIS_TOOLS_HOME: home, AGENTS_HOOKS_DISABLE: "" },
                stdin: new Blob([
                    SafeJSON.stringify({
                        hook_event_name: "Stop",
                        session_id: "sess-2",
                        cwd: main,
                        stop_hook_active: active,
                    }),
                ]),
                stdout: "pipe",
            });
            const printed = await new Response(proc.stdout).text();
            expect(await proc.exited).toBe(0);
            return printed;
        };

        const hooksJson = join(home, ".genesis-tools", "agents", "hooks.json");
        const live = readFileSync(hooksJson, "utf8");

        expect(await stop(true)).toBe("");
        // A shadowed turn end sends nothing, so the note is still owed afterwards.
        writeFileSync(hooksJson, live.replace('"shadow":false', '"shadow":true'));
        expect(await stop(false)).toBe("");
        writeFileSync(hooksJson, live);
        expect(SafeJSON.parse(await stop(false))).toMatchObject({
            decision: "block",
            reason: expect.stringContaining(root),
        });
        expect(await stop(false)).toBe("");
    }, 30_000);
});

describe("the standing orders in the hooks", () => {
    const now = new Date("2030-01-10T12:00:00Z");
    const order = {
        id: "o_1",
        text: "Use the staging database only.",
        scope: { kind: "everywhere" as const },
        state: "active" as const,
        createdAt: "2030-01-09T12:00:00Z",
        until: "2030-01-12T12:00:00Z",
        words: { quote: "all agents use staging only", sessionId: "origin" },
    };
    const nothing: SeenOrders = { told: [], ends: {} };
    const held: SeenOrders = { told: ["o_1"], ends: { o_1: order.until } };
    const reader = { sessionId: "s1", cwd: "/", now, orders: [order], seen: nothing, prompt: "go on" };

    it("are off by default; deliver wires three entries, detect the prompt alone", () => {
        const section = HOOK_CONFIG_SECTIONS.orders;

        expect(DEFAULT_HOOKS_CONFIG.orders).toEqual({ deliver: false, detect: false });
        expect(section.entries({ deliver: false, detect: false }, {})).toEqual([]);
        expect(section.entries({ deliver: false, detect: true }, {})).toEqual(["prompt"]);
        expect(
            entriesFor("/dist", new Set(section.entries({ deliver: true, detect: false }, {}))).map((one) => one.event)
        ).toEqual(["UserPromptSubmit", "SubagentStart", "SessionStart"]);
        expect(applySetting(DEFAULT_HOOKS_CONFIG, "orders.detect", "on").orders).toEqual({
            deliver: false,
            detect: true,
        });
        expect(() => applySetting(DEFAULT_HOOKS_CONFIG, "orders.shout", "on")).toThrow("Settable");
    });

    it("a prompt brings an order once, and never to the session it came from", () => {
        const config = { deliver: true, detect: false };
        const first = promptOrders(config, reader);

        expect(first.text).toContain("Use the staging database only.");
        expect(first.seen).toEqual(held);
        expect(promptOrders(config, { ...reader, seen: held })).toEqual({ text: null, seen: null });
        expect(promptOrders(config, { ...reader, sessionId: "origin" })).toEqual({ text: null, seen: held });
        expect(promptOrders({ deliver: false, detect: false }, reader)).toEqual({ text: null, seen: null });
    });

    it("a session hears a changed end of an order that it holds, and that an order is over", () => {
        const config = { deliver: true, detect: false };
        const renewed = { ...order, until: "2030-01-20T12:00:00Z" };
        const changed = promptOrders(config, { ...reader, orders: [renewed], seen: held });

        expect(changed.text).toContain("changed the end of these orders");
        expect(changed.seen).toEqual({ told: ["o_1"], ends: { o_1: renewed.until } });

        for (const orders of [[{ ...order, state: "ended" as const }], []]) {
            const over = promptOrders(config, { ...reader, orders, seen: held });

            expect(over.text).toContain("no longer in force");
            expect(over.seen).toEqual(nothing);
        }

        // An order of another project is still held while the session works elsewhere.
        const elsewhere = { ...order, scope: { kind: "project" as const, root: "/code/shop" } };

        expect(promptOrders(config, { ...reader, orders: [elsewhere], seen: held })).toEqual({
            text: null,
            seen: null,
        });
        expect(allOrders({ ...reader, orders: [], seen: held }).text).toContain("no longer in force");
    });

    it("the hint quotes the sentence, leaves the judgement to the agent and forbids a broadcast", () => {
        const { text } = promptOrders(
            { deliver: false, detect: true },
            { ...reader, prompt: "fix the header. from now on use the shared client for all calls" }
        );

        expect(text).toContain('- "from now on use the shared client for all calls"');
        expect(text).toContain("Then do nothing with this note");
        expect(text).toContain("Do not message other agents about it");
        expect(hintText([])).toBeNull();
    });

    it("the start, prompt and subagent scripts each print one JSON object with the orders", async () => {
        const home = realpathSync(mkdtempSync(join(tmpdir(), "gt-orders-")));
        const agents = join(home, ".genesis-tools", "agents");
        const live = { ...order, until: new Date(Date.now() + 86_400_000).toISOString() };

        mkdirSync(agents, { recursive: true });
        writeFileSync(join(agents, "orders.json"), SafeJSON.stringify({ version: 1, orders: [live] }));
        writeFileSync(
            join(agents, "hooks.json"),
            SafeJSON.stringify({ shadow: false, orders: { deliver: true, detect: true } })
        );

        const run = async (script: string, payload: Record<string, unknown>): Promise<string> => {
            const proc = Bun.spawn(["bun", join(import.meta.dir, "..", "..", "bin", script)], {
                env: { ...process.env, GENESIS_TOOLS_HOME: home, AGENTS_HOOKS_DISABLE: "" },
                stdin: new Blob([SafeJSON.stringify({ session_id: "s9", cwd: home, ...payload })]),
                stdout: "pipe",
            });
            const printed = await new Response(proc.stdout).text();
            expect(await proc.exited).toBe(0);
            return printed;
        };
        const context = (printed: string): string =>
            SafeJSON.parse(printed, { strict: true }).hookSpecificOutput.additionalContext;
        const prompt = { hook_event_name: "UserPromptSubmit", prompt: "go on" };

        expect(context(await run("hook-prompt.ts", prompt))).toContain(order.text);
        // Told once, so the next prompt is silent, and a compaction brings it back.
        expect(await run("hook-prompt.ts", prompt)).toBe("");
        expect(
            context(await run("hook-session-start.ts", { hook_event_name: "SessionStart", source: "compact" }))
        ).toContain("The user's orders in force");
        expect(
            context(
                await run("hook-subagent-start.ts", {
                    hook_event_name: "SubagentStart",
                    agent_id: "a1",
                    agent_type: "general-purpose",
                })
            )
        ).toContain(order.text);

        // Shadowed: nothing is printed and nothing counts as delivered, so the first prompt after it still brings them.
        const config = (shadow: boolean) =>
            writeFileSync(join(agents, "hooks.json"), SafeJSON.stringify({ shadow, orders: { deliver: true } }));
        const other = { session_id: "s10" };

        config(true);
        expect(await run("hook-session-start.ts", { ...other, hook_event_name: "SessionStart" })).toBe("");
        expect(await run("hook-prompt.ts", { ...other, ...prompt })).toBe("");
        expect(
            await run("hook-subagent-start.ts", { ...other, hook_event_name: "SubagentStart", agent_id: "a2" })
        ).toBe("");
        config(false);
        expect(context(await run("hook-prompt.ts", { ...other, ...prompt }))).toContain(order.text);
    }, 30_000);
});
