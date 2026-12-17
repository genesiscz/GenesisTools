import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { agentRows, duration, finishedAt, rowInput } from "../../../../plugins/genesis-tools-mods/hooks/agent-row";
import {
    compactionEndsIdleWait,
    IDLE_COMPACT_DEFAULTS,
    IDLE_NOTICE,
    idleCompactSettings,
    idleCompactSkip,
    idleNotice,
} from "../../../../plugins/genesis-tools-mods/hooks/idle";
import { bareDescription, modelLabel } from "../../../../plugins/genesis-tools-mods/hooks/model-label";
import {
    collapseGitSyncEnabled,
    fullDiffEnabled,
    gitSyncOf,
    isDeletion,
    OPEN_FILE_LINES,
    openByDefault,
    sectionsOf,
    sectionsOfCalls,
} from "../../../../plugins/genesis-tools-mods/hooks/sections";
import { MODS_DEFAULTS, modsSettings } from "../../../../plugins/genesis-tools-mods/hooks/settings";
import { overflowPart } from "./diff/full";
import { MODS_SCRIPT_ROWS_VAR, MODS_SESSION_VAR } from "./diff/run";
import { MOD_SWITCHES, modSwitchKeys } from "./mods";
import { HARNESS_HOOK_FACTS } from "./payload";

const NOTE = [
    "# Diff of toolu_x",
    "",
    "```sh",
    "sed -i s/a/b/ src/a.ts src/b.ts",
    "```",
    "",
    "## /repo/src/a.ts (+1 -1)",
    "",
    "```diff",
    "diff --git a/a.ts b/a.ts",
    "index 111..222 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,2 +1,2 @@",
    "-a",
    "+b",
    " same",
    "```",
    "",
    "## /repo/src/b.ts (+0 -1)",
    "",
    "```diff",
    "@@ -1,1 +0,0 @@",
    "-gone",
    "```",
    "",
    "## Changed, past the file cap",
    "- /repo/src/c.ts",
].join("\n");

describe("the mod's session mark", () => {
    it("is the variable the diff hook reads", () => {
        const source = readFileSync(
            join(import.meta.dir, "../../../../plugins/genesis-tools-mods/hooks/register.tsx"),
            "utf8"
        );
        expect(source).toContain(`$.env.set("${MODS_SESSION_VAR}", id)`);
    });

    it("sets the script-rows mark in the session announce, so it exists from the session's first hook on", () => {
        const source = readFileSync(
            join(import.meta.dir, "../../../../plugins/genesis-tools-mods/hooks/register.tsx"),
            "utf8"
        );
        const announce = source.match(/async function announceSession\([\s\S]*?\n}\n/)?.[0] ?? "";
        expect(announce).toContain(`$.env.set("${MODS_SESSION_VAR}", id)`);
        expect(announce).toContain(`$.env.set("${MODS_SCRIPT_ROWS_VAR}", id)`);
    });

    it("marks script-call rows under the hook's variable and the Claude script-call prefix", () => {
        const source = readFileSync(
            join(import.meta.dir, "../../../../plugins/genesis-tools-mods/hooks/register.tsx"),
            "utf8"
        );
        expect(source).toContain(`$.env.set("${MODS_SCRIPT_ROWS_VAR}", id)`);
        expect(source).toContain(`const SCRIPT_CALL_PREFIX = "${HARNESS_HOOK_FACTS.claude.scriptCalls?.prefix}";`);
    });
});

describe("the full-diff mod's note reader", () => {
    it("reads a file past the hook's file cap, headed with its counts by overflowPart", () => {
        const part = overflowPart("/repo/src/d.ts", "@@ -1,1 +1,2 @@\n-old\n+new\n+more");
        const note = ["# Diff of toolu_z", "", `## ${part.label}`, "", "```diff", part.patch, "```", ""].join("\n");

        expect(sectionsOf(note).map((section) => [section.path, section.added, section.removed])).toEqual([
            ["/repo/src/d.ts", 2, 1],
        ]);
    });

    it("counts an added or removed source line that itself starts with ++ or --", () => {
        const patch = ["--- a/src/c.c", "+++ b/src/c.c", "@@ -1,2 +1,2 @@", "---i;", "+++i;", " x"].join("\n");

        expect(overflowPart("/repo/src/c.c", patch).label).toBe("/repo/src/c.c (+1 -1)");
    });

    it("reads each file of a note from its first hunk, and nothing else", () => {
        const sections = sectionsOf(NOTE);

        expect(sections.map((section) => section.path)).toEqual(["/repo/src/a.ts", "/repo/src/b.ts"]);
        expect(sections[0]?.patch).toBe("@@ -1,2 +1,2 @@\n-a\n+b\n same");
        expect(sections[1]?.patch).toBe("@@ -1,1 +0,0 @@\n-gone");
        expect(sections.map((section) => [section.added, section.removed])).toEqual([
            [1, 1],
            [0, 1],
        ]);
        expect(sectionsOf("# Diff of toolu_y\n\n```sh\nls\n```\n")).toEqual([]);
    });

    it("reads a group's notes in call order, skips a call with no note, and stops at the budget", async () => {
        const notes: Record<string, string> = { first: NOTE, third: NOTE };
        const read = async (id: string) => {
            const note = notes[id];

            if (note === undefined) {
                throw new Error(`no note for ${id}`);
            }

            return note;
        };

        const all = await sectionsOfCalls({ ids: ["first", "second", "third"], read, maxChars: 1_000 });

        expect(all.sections.map((section) => `${section.call} ${section.path}`)).toEqual([
            "first /repo/src/a.ts",
            "first /repo/src/b.ts",
            "third /repo/src/a.ts",
            "third /repo/src/b.ts",
        ]);
        expect(all.omitted).toEqual([]);

        const cut = await sectionsOfCalls({ ids: ["first", "third"], read, maxChars: 40 });

        expect(cut.sections.map((section) => section.path)).toEqual(["/repo/src/a.ts"]);
    });

    it("names every call of a group whose files went past the shared budget", async () => {
        // Each call fits alone; together the second one was not drawn at all.
        const read = async () => NOTE;
        const one = (await sectionsOfCalls({ ids: ["first"], read, maxChars: 1_000 })).sections;
        const each = one.reduce((total, section) => total + section.patch.length, 0);
        const group = await sectionsOfCalls({ ids: ["first", "second", "third"], read, maxChars: each + 10 });

        expect(group.sections.map((section) => section.call)).toEqual(["first", "first"]);
        expect(group.omitted.map((omitted) => omitted.call)).toEqual(["second", "third"]);
        // Each names its files with the counts its note heads them with.
        expect(group.omitted[0]?.pastBudget).toEqual([
            { path: "/repo/src/a.ts", added: 1, removed: 1 },
            { path: "/repo/src/b.ts", added: 0, removed: 1 },
        ]);
    });

    it("draws a file the note holds twice once", () => {
        const twice = [NOTE.split("## /repo/src/b.ts")[0], NOTE.split("## /repo/src/b.ts")[0]].join("");

        expect(sectionsOf(twice).map((section) => section.path)).toEqual(["/repo/src/a.ts"]);
    });

    it("folds a whole deletion, a long file and what is past the row's budget by default", () => {
        const file = (path: string, added: number, removed: number, patch = "@@ -1,2 +1,2 @@\n-a\n+b") => ({
            path,
            added,
            removed,
            patch,
        });
        const gone = file("gone.ts", 0, 782, "@@ -1,782 +0,0 @@\n-x");

        expect(isDeletion(gone)).toBe(true);
        expect(isDeletion(file("edit.ts", 0, 1, "@@ -3,2 +3,1 @@\n-x\n y"))).toBe(false);
        expect(
            openByDefault([
                file("small.ts", 1, 1),
                gone,
                file("long.ts", OPEN_FILE_LINES, 1),
                file("mid1.ts", 100, 0),
                file("mid2.ts", 100, 0),
                file("mid3.ts", 100, 0),
            ])
        ).toEqual([true, false, false, true, true, false]);
    });

    it("is on unless the hooks file sets mods.fullDiff to false", () => {
        expect(fullDiffEnabled(undefined)).toBe(true);
        expect(fullDiffEnabled("not json")).toBe(true);
        expect(fullDiffEnabled('{"mods":{"fullDiff":"no"}}')).toBe(true);
        expect(fullDiffEnabled('{"mods":{"fullDiff":false}}')).toBe(false);
        expect(fullDiffEnabled('{"diff":{}}')).toBe(true);
        expect(collapseGitSyncEnabled('{"mods":{"fullDiff":false}}')).toBe(true);
        expect(collapseGitSyncEnabled('{"mods":{"collapseGitSync":false}}')).toBe(false);
    });

    it("names the git sync a command runs, and not one it only mentions", () => {
        expect(gitSyncOf("cd /r && git pull -q --ff-only 2>&1 | tail -2; git log -5")).toBe("git pull");
        expect(gitSyncOf("git -C /r stash pop")).toBe("git stash pop");
        expect(gitSyncOf("git rebase origin/master")).toBe("git rebase");
        expect(gitSyncOf("git log --oneline; git diff")).toBeUndefined();
        expect(gitSyncOf('git commit -m "after git pull"')).toBeUndefined();
        expect(gitSyncOf("git commit -F - <<'EOF'\ngit merge was clean\nEOF")).toBeUndefined();
        expect(gitSyncOf("tools git pullout")).toBeUndefined();
    });

    it("reads a quoted git folder as one argument, and no git sync a command only prints", () => {
        expect(gitSyncOf('git -C "/repo/a b" pull')).toBe("git pull");
        expect(gitSyncOf("git -c core.pager=cat --no-pager merge topic")).toBe("git merge");
        expect(gitSyncOf("echo git pull; perl -pi -e s/a/b/ a.ts")).toBeUndefined();
        expect(gitSyncOf("printf '%s' x && git status")).toBeUndefined();
    });
});

describe("idle compaction", () => {
    it("reads its settings from the mods section and keeps the default for a bad value", () => {
        expect(idleCompactSettings(undefined)).toEqual(IDLE_COMPACT_DEFAULTS);
        expect(idleCompactSettings("not json")).toEqual(IDLE_COMPACT_DEFAULTS);
        expect(
            idleCompactSettings(
                SafeJSON.stringify({ mods: { idleCompact: false, idleCompactMinutes: 50, idleCompactMinTokens: 0 } })
            )
        ).toEqual({ enabled: false, minutes: 50, minTokens: 0 });
        // 60 minutes or more would fire after the cache expired.
        expect(
            idleCompactSettings(SafeJSON.stringify({ mods: { idleCompactMinutes: 60, idleCompact: "no" } }))
        ).toEqual(IDLE_COMPACT_DEFAULTS);
    });

    it("compacts only when on, drawn and over the floor", () => {
        const settings = { enabled: true, minutes: 56, minTokens: 200_000 };

        expect(idleCompactSkip({ settings, surfaces: 1, tokens: 300_000 })).toBeUndefined();
        expect(idleCompactSkip({ settings: { ...settings, enabled: false }, surfaces: 1, tokens: 300_000 })).toBe(
            "mods.idleCompact.enabled is off"
        );
        expect(idleCompactSkip({ settings, surfaces: 0, tokens: 300_000 })).toContain("no surface");
        expect(idleCompactSkip({ settings, surfaces: 1, tokens: 199_999 })).toContain("under the floor");
        expect(idleCompactSkip({ settings, surfaces: 1, tokens: undefined })).toContain("unknown");
    });

    it("a precompute, a skipped and a subagent compaction leave the armed timer alone", () => {
        expect(compactionEndsIdleWait({ agentId: undefined, trigger: "auto", skipped: false })).toBe(true);
        expect(compactionEndsIdleWait({ agentId: undefined, trigger: "manual", skipped: false })).toBe(true);
        expect(compactionEndsIdleWait({ agentId: undefined, trigger: "precompute", skipped: false })).toBe(false);
        expect(compactionEndsIdleWait({ agentId: undefined, trigger: "auto", skipped: true })).toBe(false);
        expect(compactionEndsIdleWait({ agentId: "a1", trigger: "auto", skipped: false })).toBe(false);
    });

    it("writes a notice that starts with the text the session scan counts", () => {
        const text = idleNotice({ minutes: 56, tokensBefore: 550_000, tokensAfter: 40_000 });

        expect(text.startsWith(IDLE_NOTICE)).toBe(true);
        expect(text).toContain("550,000 to 40,000 tokens");
        expect(idleNotice({ minutes: 56, tokensBefore: undefined, tokensAfter: 1 })).not.toContain("tokens)");
    });
});

describe("the mods section", () => {
    it("starts every mod off but the full diff and the idle compaction, and each one has a switch by name", () => {
        const valueAt = (key: string): unknown =>
            key
                .split(".")
                .slice(1)
                .reduce<unknown>(
                    (at, part) => (typeof at === "object" && at !== null ? Reflect.get(at, part) : undefined),
                    MODS_DEFAULTS
                );
        const on = Object.entries(MOD_SWITCHES).filter(([, keys]) => keys.every((key) => valueAt(key) === true));
        expect(on.map(([name]) => name)).toEqual(["diff", "idleCompact", "view"]);
        expect(modSwitchKeys(["git", "hooks", "git"]).keys).toEqual(["mods.git.enabled", "mods.hooks.tokens"]);
        expect(modSwitchKeys(["all"]).keys).toHaveLength(Object.keys(MOD_SWITCHES).length);
        expect(modSwitchKeys(["gti"]).unknown).toEqual(["gti"]);
        // Each mod with an `enabled` switch is named, code mode too: `all` alone would not catch a missing one.
        expect(modSwitchKeys(["codemode"])).toEqual({ keys: ["mods.codemode.enabled"], unknown: [] });
        expect(modSwitchKeys(["all"]).keys).toContain("mods.codemode.enabled");
    });

    it("the plugin reads the nested keys, and the flat keys of before where the object leaves a field out", () => {
        const read = modsSettings(
            SafeJSON.stringify({
                mods: {
                    fullDiff: false,
                    idleCompact: false,
                    idleCompactMinutes: 40,
                    diff: { collapseGitSync: false },
                    agentModel: { format: "short" },
                    cacheBand: { warnMinutes: 99 },
                    hooks: { dedupe: false },
                    codemode: { enabled: true, side: "all", foldAt: 1 },
                },
            })
        );
        // Out of range keeps the default; the old `mods.diff.scriptWrites` key is read too.
        expect(read.codemode).toMatchObject({ enabled: true, side: "all", foldAt: 5, writes: "full" });
        expect(modsSettings('{"mods":{"diff":{"scriptWrites":"line"}}}').codemode.writes).toBe("line");
        expect(modsSettings('{"mods":{"diff":{"scriptWrites":"line"},"codemode":{"writes":3}}}').codemode.writes).toBe(
            "line"
        );

        expect(read.diff).toEqual({
            fullDiff: false,
            collapseGitSync: false,
            bottomRow: true,
            filesOnly: false,
            foldAfterLines: 20,
        });
        expect(read.idleCompact).toEqual({ enabled: false, minutes: 40, minTokens: 200_000 });
        expect(read.agentModel).toEqual({ enabled: false, format: "short" });
        // Out of range keeps the default, as the CLI does.
        expect(read.cacheBand.warnMinutes).toBe(10);
        expect(read.hooks).toEqual({ tokens: false, dedupe: false, metrics: true });
        expect(modsSettings("{ not json")).toEqual(MODS_DEFAULTS);
    });

    it("the plugin reads mods.resumeGuard with the CLI's bounds", () => {
        const read = (resumeGuard: Record<string, unknown>) =>
            modsSettings(SafeJSON.stringify({ mods: { resumeGuard } })).resumeGuard;

        expect(MODS_DEFAULTS.resumeGuard).toEqual({
            enabled: false,
            idleSeconds: 295,
            minTokens: 150_000,
            teammates: true,
        });
        expect(read({ enabled: true, idleSeconds: 330, minTokens: 300_000, teammates: false })).toEqual({
            enabled: true,
            idleSeconds: 330,
            minTokens: 300_000,
            teammates: false,
        });
        expect(read({ idleSeconds: 59, minTokens: 2_000_001 })).toEqual(MODS_DEFAULTS.resumeGuard);
        expect(read({ idleSeconds: "300", enabled: 1 })).toEqual(MODS_DEFAULTS.resumeGuard);
    });
});

describe("the agents panel rows (mods.agentRow)", () => {
    const now = 1_000_000;
    // The shape Claude Code 2.1.296 sends its subagentStatusLine command, captured live on 2026-10-25.
    const payload = {
        session_id: "s-1",
        columns: 80,
        tasks: [
            {
                id: "a1",
                type: "local_agent",
                agentType: "general-purpose",
                status: "running",
                description: "(H) Probe one",
                label: "Reading foo.ts",
                startTime: now - 65_000,
                model: "claude-haiku-5-5",
                tokenCount: 58_500,
            },
            {
                id: "a2",
                type: "local_agent",
                agentType: "Explore",
                status: "completed",
                description: "sonnet-5-5 · Probe two",
                label: "sonnet-5-5 · Probe two",
                startTime: now - 30_000,
                model: "claude-sonnet-5-5",
                tokenCount: 0,
            },
        ],
    };
    const options = {
        format: "label" as const,
        effort: false,
        now,
        ends: { a2: now - 10_000 },
        width: Bun.stringWidth,
    };

    it("puts the model beside the type, drops the description's model, and right-aligns time and tokens", () => {
        const input = rowInput(payload);

        expect(input?.columns).toBe(80);

        const rows = agentRows(input ?? { columns: 0, tasks: [] }, options);

        expect(rows.map((row) => row.id)).toEqual(["a1", "a2"]);
        expect(rows[0]?.content.startsWith("general-purpose · haiku-5-5  Reading foo.ts ")).toBe(true);
        expect(rows[0]?.content.endsWith(" 1m 5s · ↓ 58.5k tokens")).toBe(true);
        // A finished agent's time stops at its end; no tokens print nothing.
        expect(rows[1]?.content.startsWith("Explore · sonnet-5-5         Probe two ")).toBe(true);
        expect(rows[1]?.content.endsWith("20s")).toBe(true);

        for (const row of rows) {
            expect(Bun.stringWidth(row.content)).toBeLessThanOrEqual(79);
        }
    });

    it("cuts a long activity with an ellipsis and keeps the status whole on a narrow row", () => {
        const input = rowInput({
            columns: 40,
            tasks: [{ id: "a", agentType: "general-purpose", model: "claude-opus-5-5", label: "x".repeat(80) }],
        });
        const [row] = agentRows(input ?? { columns: 0, tasks: [] }, { ...options, format: "short" });

        expect(row?.content).toBe(`general-purpose · O  ${"x".repeat(17)}…`);
    });

    it("names the version and the effort compactly (`O5.5(xhigh)`), and the effort only when the engine sends one", () => {
        const input = rowInput({
            columns: 80,
            tasks: [
                { id: "a", agentType: "general-purpose", model: "claude-opus-5-5", effort: "xhigh", label: "Reading" },
                { id: "b", agentType: "Explore", model: "claude-haiku-4-5-20251001", label: "Searching" },
                { id: "c", agentType: "Plan", model: "sonnet", effort: "high", label: "Planning" },
            ],
        });
        const rows = agentRows(input ?? { columns: 0, tasks: [] }, { ...options, format: "version", effort: true });

        expect(rows.map((row) => row.content.split("  ")[0])).toEqual([
            "general-purpose · O5.5(xhigh)",
            "Explore · H4.5",
            "Plan · S(high)",
        ]);

        const labelled = agentRows(input ?? { columns: 0, tasks: [] }, { ...options, effort: true });

        expect(labelled[0]?.content.startsWith("general-purpose · opus-5-5 (xhigh)")).toBe(true);
        expect(modelLabel("gpt-6-astra", "version")).toBe("gpt-6-astra");
        expect(bareDescription("(O5.5) Probe")).toBe("Probe");
    });

    it("keeps an end once seen and forgets agents the panel no longer lists", () => {
        const input = rowInput(payload) ?? { columns: 0, tasks: [] };

        expect(finishedAt(input, { gone: 5, a2: 7 }, now)).toEqual({ a2: 7 });
        expect(finishedAt(input, {}, now)).toEqual({ a2: now });
    });

    it("writes time as the engine does and refuses a payload without tasks", () => {
        expect(duration(4_900)).toBe("4s");
        expect(duration(65_000)).toBe("1m 5s");
        expect(duration(3_723_000)).toBe("1h 2m 3s");
        expect(rowInput({ columns: 80 })).toBeUndefined();
        expect(rowInput("nope")).toBeUndefined();
    });
});
