import { expect, it, spyOn } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CHUNK_BYTES } from "@genesiscz/utils/agent-sessions/readers/changes-window-cache";
import * as claudeChanges from "@genesiscz/utils/agent-sessions/readers/claude-changes";
import { CLAUDE_FACTS_VERSION } from "@genesiscz/utils/agent-sessions/readers/claude-changes-facts-store";
import { claudeChangesWindow } from "@genesiscz/utils/agent-sessions/readers/claude-changes-window";
import { codexSessionChanges } from "@genesiscz/utils/agent-sessions/readers/codex-changes";
import { codexChangesWindow } from "@genesiscz/utils/agent-sessions/readers/codex-changes-window";
import {
    at,
    claudeFixture,
    claudeFixtureNames,
    createFile,
    type Fixture,
    jsonl,
    type Line,
    prompt,
    REPO,
    result,
    row,
    use,
} from "@genesiscz/utils/agent-sessions/readers/fixtures/changes/claude-sessions";
import { codexFixture } from "@genesiscz/utils/agent-sessions/readers/fixtures/changes/codex-sessions";
import { logOnlyFixture } from "@genesiscz/utils/agent-sessions/readers/fixtures/changes/log-only";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { releaseMemory } from "@genesiscz/utils/process/release-memory";
import {
    type ChangesRound,
    lastChangedTurns,
    loadRecentSessionChanges,
    loadSessionChanges,
    mergeTurnFiles,
} from "@genesiscz/utils/session-changes";
import { toolDataDir } from "@genesiscz/utils/storage/root";
import { excludedOf, sessionTurnChanges, turnChangesJson } from "./tool-changes";

const fixtures = [
    ...claudeFixtureNames.map((name) => ({ name, build: () => claudeFixture(name) })),
    { name: "codex", build: codexFixture },
    { name: "grok", build: logOnlyFixture },
];

function inFixture(f: Fixture, run: () => Promise<void>) {
    return env.testing.withOverrides(
        { GENESIS_TOOLS_HOME: f.home, CLAUDE_CONFIG_DIR: f.home, CODEX_HOME: f.home },
        run
    );
}

async function answer(f: Fixture, count: number) {
    const result = await sessionTurnChanges({ session: f.session, file: f.log, rows: f.rows, options: {}, count });
    if ("error" in result) {
        throw new Error(result.error);
    }
    return SafeJSON.stringify(turnChangesJson(f.session, f.log, {}, result), { strict: true }).replaceAll(
        f.home,
        "<home>"
    );
}

for (const { name, build } of fixtures) {
    it(`pins the last changed turns of ${name}`, async () => {
        const f = build();
        const path = new URL(
            `../../../utils/agent-sessions/readers/fixtures/changes/golden/${name}.json`,
            import.meta.url
        );
        const expected: Record<string, unknown> = SafeJSON.parse(readFileSync(path, "utf8"), { strict: true });
        await inFixture(f, async () => {
            for (const [count, golden] of Object.entries(expected)) {
                expect(SafeJSON.parse(await answer(f, Number(count)))).toEqual(golden);
            }
        });
    });
}

function fullAnswer(f: Fixture, count: number, changes: ReturnType<typeof loadSessionChanges>) {
    const selected = lastChangedTurns(changes, count);
    const files = mergeTurnFiles(selected);
    const excluded = excludedOf(selected, files);
    return SafeJSON.stringify(
        turnChangesJson(f.session, f.log, {}, { changes, selected, files, excluded, diffs: null }),
        { strict: true }
    );
}

for (const { name, build } of fixtures) {
    it(`matches the full JSON for every count and first round of ${name}`, async () => {
        const f = build();
        if (f.transcript) {
            appendFileSync(f.transcript, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
        }
        await inFixture(f, async () => {
            const input = { sessionId: f.session, log: f.rows };
            const full = loadSessionChanges(input);
            for (let count = 1; count <= f.turns + 2; count++) {
                for (const initialTurns of [1, undefined]) {
                    const rounds: ChangesRound[] = [];
                    const recent = loadRecentSessionChanges({
                        ...input,
                        count,
                        initialTurns,
                        onRound: (r) => rounds.push(r),
                    });
                    expect(rounds.some((r) => r.fallback?.startsWith("F3"))).toBe(false);
                    if (name !== "grok" && count > lastChangedTurns(full, f.turns + 2).length) {
                        expect(rounds.at(-1)?.fallback).toBe("F1");
                    }
                    expect(fullAnswer(f, count, recent)).toBe(fullAnswer(f, count, full));
                }
            }
        });
    });
}

it("keeps the prompts of a bounded Codex window's turns", async () => {
    const f = codexFixture();
    if (!f.transcript) {
        throw new Error("missing Codex fixture");
    }
    appendFileSync(f.transcript, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
    await inFixture(f, async () => {
        const read = codexChangesWindow(f.session, { turns: 2 });
        if (!read?.supported || read.window.complete) {
            throw new Error("expected a bounded Codex window");
        }
        const { earlierTurns, transcript } = read.window;
        const full = codexSessionChanges(f.session)?.transcript.turns ?? [];
        const expected = full
            .filter((turn) => !earlierTurns.has(turn.turnId))
            .map((turn) => [turn.turnId, turn.prompt]);
        expect(expected).toEqual([
            ["p6", "ask 6"],
            ["p7", "ask 7"],
        ]);
        expect(transcript.turns.map((turn) => [turn.turnId, turn.prompt])).toEqual(expected);
    });
});

it("rereads a warm Codex answer after a file its update states came from changes", async () => {
    const f = codexFixture();
    if (!f.transcript) {
        throw new Error("missing Codex fixture");
    }
    appendFileSync(f.transcript, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
    await inFixture(f, async () => {
        const rounds: ChangesRound[] = [];
        const input = { sessionId: f.session, log: f.rows, count: 1, onRound: (r: ChangesRound) => rounds.push(r) };
        const first = fullAnswer(f, 1, loadRecentSessionChanges(input));
        const asked = rounds.length;
        expect(fullAnswer(f, 1, loadRecentSessionChanges(input))).toBe(first);
        expect(rounds.length).toBe(asked);
        writeFileSync(join(f.home, "live"), "edited after the session\n");
        const after = fullAnswer(f, 1, loadRecentSessionChanges(input));
        expect(rounds.length).toBeGreaterThan(asked);
        expect(after).not.toBe(first);
        expect(after).toBe(fullAnswer(f, 1, loadSessionChanges({ sessionId: f.session, log: f.rows })));
    });
});

for (const name of ["basic", "subagents"] as const) {
    it(`advances a warm ${name} window after the transcript grows`, async () => {
        const f = claudeFixture(name);
        const path = f.transcript;
        if (!path) {
            throw new Error("missing fixture");
        }
        appendFileSync(path, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
        await inFixture(f, async () => {
            const input = { sessionId: f.session, log: f.rows, count: 1, initialTurns: 1 };
            loadRecentSessionChanges(input);
            const lines = [prompt("p9", "append", 90), ...createFile("p9", "new", "/work/acme/new", 91)];
            appendFileSync(path, `${jsonl(lines)}\n`);
            if (name === "subagents") {
                const agent = join(dirname(path), f.session, "subagents", "agent-a.jsonl");
                appendFileSync(
                    agent,
                    `${jsonl([prompt("p9", "", 93), ...createFile("p9", "grown", "/work/acme/grown", 94)])}\n`
                );
            }
            const count = name === "subagents" ? 2 : 1;
            const recent = loadRecentSessionChanges({ ...input, count });
            expect(fullAnswer(f, count, recent)).toBe(fullAnswer(f, count, loadSessionChanges(input)));
        });
    });
}

it.each([
    ["rows", 3, "late"],
    ["rows", 5, "rows"],
    ["heredoc", 2, "writers"],
] as const)("expands %s from %i turns for %s", async (name, initialTurns, trigger) => {
    const f = claudeFixture(name);
    if (!f.transcript) {
        throw new Error("missing fixture");
    }
    appendFileSync(f.transcript, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
    await inFixture(f, async () => {
        const rounds: ChangesRound[] = [];
        const result = loadRecentSessionChanges({
            sessionId: f.session,
            log: f.rows,
            count: 1,
            initialTurns,
            onRound: (round) => rounds.push(round),
        });
        expect(rounds.some((round) => round[trigger] > 0)).toBe(true);
        expect(fullAnswer(f, 1, result)).toBe(
            fullAnswer(f, 1, loadSessionChanges({ sessionId: f.session, log: f.rows }))
        );
    });
});

it("bounds chained writer covers logarithmically across 64 changed turns", async () => {
    const f = claudeFixture("basic");
    if (!f.transcript) {
        throw new Error("missing fixture");
    }
    const turns = 64;
    const lines = Array.from({ length: turns }, (_, i) => [
        prompt(`turn-${i}`, "", 10 * i),
        use(`run-${i}`, "Bash", { command: `bash script-${i - 1}.sh` }, 10 * i + 1),
        ...createFile(`turn-${i}`, `write-${i}`, `${REPO}/script-${i}.sh`, 10 * i + 2, "pwd"),
    ]);
    writeFileSync(f.transcript, `${jsonl([{ padding: "x".repeat(CHUNK_BYTES) }, ...lines.flat()])}\n`);
    await inFixture(f, async () => {
        const input = { sessionId: f.session, log: [], count: 1, initialTurns: 1 };
        const rounds: ChangesRound[] = [];
        const recent = loadRecentSessionChanges({ ...input, onRound: (round) => rounds.push(round) });
        expect(rounds.length).toBeLessThanOrEqual(1 + Math.ceil(Math.log2(turns)));
        expect(fullAnswer(f, 1, recent)).toBe(fullAnswer(f, 1, loadSessionChanges(input)));
    });
});

it("reuses the last answer until its log, transcript or checkpoint changes", async () => {
    const f = claudeFixture("backups");
    const path = f.transcript;
    if (!path) {
        throw new Error("missing Claude fixture");
    }
    appendFileSync(path, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
    await inFixture(f, async () => {
        const input = { sessionId: f.session, log: f.rows, count: 2, initialTurns: 2 };
        const rounds: ChangesRound[] = [];
        const read = () => loadRecentSessionChanges({ ...input, onRound: (r) => rounds.push(r) });
        const cold = read();
        const expected = fullAnswer(f, 2, cold);
        cold.turns.length = 0;
        rounds.length = 0;
        expect(fullAnswer(f, 2, read())).toBe(expected);
        expect(rounds).toHaveLength(0);
        writeFileSync(join(f.home, "file-history", f.session, "seed"), "old changed");
        expect(fullAnswer(f, 2, read())).toBe(fullAnswer(f, 2, loadSessionChanges(input)));
        expect(rounds.length).toBeGreaterThan(0);
        rounds.length = 0;
        f.rows.push(row(f, "log-only", `${REPO}/added`, 99));
        expect(fullAnswer(f, 2, read())).toBe(fullAnswer(f, 2, loadSessionChanges(input)));
        expect(rounds.length).toBeGreaterThan(0);
        rounds.length = 0;
        appendFileSync(path, `${jsonl([prompt("p9", "", 100), ...createFile("p9", "new", `${REPO}/new`, 101)])}\n`);
        expect(fullAnswer(f, 2, read())).toBe(fullAnswer(f, 2, loadSessionChanges(input)));
        expect(rounds.length).toBeGreaterThan(0);
    });
});

it("keeps an old named log-only row out of the window and preserves a true orphan", async () => {
    const f = claudeFixture("rows");
    if (!f.transcript) {
        throw new Error("missing Claude fixture");
    }
    f.rows.push(row(f, "named", `${REPO}/old`, 92, "named"));
    appendFileSync(f.transcript, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
    await inFixture(f, async () => {
        const input = { sessionId: f.session, log: f.rows, count: 1, initialTurns: 1 };
        const rounds: ChangesRound[] = [];
        const recent = loadRecentSessionChanges({ ...input, onRound: (round) => rounds.push(round) });
        expect(rounds).toHaveLength(1);
        expect(rounds[0].rows).toBe(0);
        expect(lastChangedTurns(recent, 1)[0].turnId).toBe("unmatched");
        expect(fullAnswer(f, 1, recent)).toBe(fullAnswer(f, 1, loadSessionChanges(input)));
    });
});

it("reopens the current facts, resumes an append and rebuilds a wrong prefix or version", async () => {
    const f = claudeFixture("basic");
    const path = f.transcript;
    if (!path) {
        throw new Error("missing Claude fixture");
    }
    appendFileSync(path, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
    await inFixture(f, async () => {
        const input = { sessionId: f.session, log: f.rows, count: 1, initialTurns: 1 };
        const disk = toolDataDir("agents", "changes-facts", "claude", `${f.session}.json`);
        const read = () => {
            releaseMemory();
            expect(fullAnswer(f, 1, loadRecentSessionChanges(input))).toBe(fullAnswer(f, 1, loadSessionChanges(input)));
        };
        const saved = () => SafeJSON.parse(readFileSync(disk, "utf8"), { strict: true });
        read();
        expect(saved().version).toBe(CLAUDE_FACTS_VERSION);
        const prefix = saved().files[path].mark;
        read();
        expect(saved().files[path].mark).toBe(prefix);
        appendFileSync(path, `${jsonl([prompt("p9", "", 90), ...createFile("p9", "new", `${REPO}/new`, 91)])}\n`);
        read();
        const after = saved();
        expect(after.files[path].mark).not.toBe(prefix);
        expect(after.files[path].facts.ledger.at(-1).id).toBe("p9");
        const correct = saved();
        after.files[path].mark = prefix;
        after.files[path].facts.ledger = [];
        writeFileSync(disk, SafeJSON.stringify(after, { strict: true }));
        read();
        expect(saved()).toEqual(correct);
        after.version = CLAUDE_FACTS_VERSION + 1;
        writeFileSync(disk, SafeJSON.stringify(after, { strict: true }));
        read();
        expect(saved()).toEqual(correct);
    });
});

it("uses the full reader when a foreign turn needs a launcher outside the cut", async () => {
    const f = claudeFixture("subagents");
    const path = f.transcript;
    if (!path) {
        throw new Error("missing fixture");
    }
    const meta = join(dirname(path), f.session, "subagents", "agent-d.meta.json");
    writeFileSync(meta, SafeJSON.stringify({ toolUseId: "launch" }));
    appendFileSync(path, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
    await inFixture(f, async () => {
        const input = { sessionId: f.session, log: f.rows, count: 1, initialTurns: 1 };
        const rounds: ChangesRound[] = [];
        const recent = loadRecentSessionChanges({ ...input, onRound: (r) => rounds.push(r) });
        expect(rounds.at(-1)?.fallback?.startsWith("F3")).toBe(true);
        expect(fullAnswer(f, 1, recent)).toBe(fullAnswer(f, 1, loadSessionChanges(input)));
    });
});

/**
 * Forty turns ten seconds apart; the period is t30 and t31. t25 writes gen.sh with a heredoc, t30 runs it (the log
 * saw out.txt change), and a command of t31 gets its result in t34, so the full read moves that call to t34.
 */
function periodFixture() {
    const f = claudeFixture("basic");
    if (!f.transcript) {
        throw new Error("missing Claude fixture");
    }
    const turns: Line[][] = Array.from({ length: 40 }, (_, i) => [prompt(`t${i}`, `ask ${i}`, i * 10)]);
    turns[25].push(
        use("gen", "Bash", { command: "cat > gen.sh <<'OUT'\ncat > out.txt <<'IN'\nx\nIN\nOUT" }, 251),
        result("t25", "gen", 252)
    );
    turns[30].push(use("run", "Bash", { command: "bash gen.sh" }, 301), result("t30", "run", 302));
    turns[31].push(use("late", "Bash", { command: "echo late > late.txt" }, 311));
    turns[34].push(result("t34", "late", 342));
    writeFileSync(f.transcript, `${jsonl([{ padding: "x".repeat(CHUNK_BYTES) }, ...turns.flat()])}\n`);
    f.rows.length = 0;
    f.rows.push(row(f, "t30", `${REPO}/out.txt`, 303, "run"));
    return { f, since: Date.parse(at(300)), until: Date.parse(at(315)) };
}

function periodView(changes: ReturnType<typeof loadSessionChanges>, since: number, until: number) {
    const turns = changes.turns.filter((turn) => {
        const ms = turn.at ? Date.parse(turn.at) : Number.NaN;
        return ms >= since && ms <= until;
    });
    return SafeJSON.stringify(
        turns.map((turn) => [turn.turnId, turn.files, turn.excluded]),
        { strict: true }
    );
}

it("bounds a period's window at both ends: the turn before it, one turn after it and the turns of late results", async () => {
    const { f, since, until } = periodFixture();
    await inFixture(f, async () => {
        const read = claudeChangesWindow(f.session, { turns: 1, since, until });
        if (!read?.supported) {
            throw new Error("expected a Claude window");
        }
        // t29 is the last turn before the period; t32 is past it, t33 the one-turn margin, and t34 holds t31's late
        // result (plus its margin, t35).
        expect(read.window.transcript.turns.map((turn) => turn.turnId)).toEqual([
            "t29",
            "t30",
            "t31",
            "t32",
            "t33",
            "t34",
            "t35",
        ]);
        expect([...read.window.laterTurns]).toEqual(["t36", "t37", "t38", "t39"]);
        expect(read.window.transcript.calls.find((call) => call.id === "late")?.turnId).toBe("t34");
    });
});

it("computes a period from its bounded window exactly as the full read, with the earlier script it runs", async () => {
    const { f, since, until } = periodFixture();
    await inFixture(f, async () => {
        const rounds: ChangesRound[] = [];
        const recent = loadRecentSessionChanges({
            sessionId: f.session,
            log: f.rows,
            count: 0,
            since,
            until,
            onRound: (round) => rounds.push(round),
        });
        const full = loadSessionChanges({ sessionId: f.session, log: f.rows, onlySince: since });
        expect(rounds.some((round) => round.fallback !== undefined)).toBe(false);
        // t30 reads gen.sh, which t25 wrote: the window covers t25's call.
        expect(rounds.some((round) => round.writers > 0)).toBe(true);
        expect(periodView(full, since, until)).toContain("out.txt");
        expect(periodView(recent, since, until)).toBe(periodView(full, since, until));
    });
});

it("ends a period's window at the turn a file tool's late result lands in, not at the end of the transcript", async () => {
    const f = claudeFixture("basic");
    if (!f.transcript) {
        throw new Error("missing Claude fixture");
    }
    const turns: Line[][] = Array.from({ length: 40 }, (_, i) => [prompt(`t${i}`, `ask ${i}`, i * 10)]);
    // The result comes after t34's prompt and names t34, so the facts skip its line without parsing it.
    turns[31].push(use("late-write", "Write", { file_path: `${REPO}/late.txt`, content: "x" }, 311));
    turns[34].push(result("t34", "late-write", 342, { toolUseResult: { type: "create" } }));
    writeFileSync(f.transcript, `${jsonl([{ padding: "x".repeat(CHUNK_BYTES) }, ...turns.flat()])}\n`);
    f.rows.length = 0;
    const since = Date.parse(at(300));
    const until = Date.parse(at(315));
    await inFixture(f, async () => {
        const read = claudeChangesWindow(f.session, { turns: 1, since, until });
        if (!read?.supported) {
            throw new Error("expected a Claude window");
        }
        expect([...read.window.laterTurns]).toEqual(["t36", "t37", "t38", "t39"]);
        expect(read.window.transcript.calls.find((call) => call.id === "late-write")?.turnId).toBe("t34");
        const recent = loadRecentSessionChanges({ sessionId: f.session, log: f.rows, count: 0, since, until });
        const full = loadSessionChanges({ sessionId: f.session, log: f.rows, onlySince: since });
        expect(periodView(recent, since, until)).toBe(periodView(full, since, until));
    });
});

it("skips a sub-agent file of earlier turns by its newest line time, even when its mtime is after the cut", async () => {
    const f = claudeFixture("basic");
    if (!f.transcript) {
        throw new Error("missing Claude fixture");
    }
    const turns: Line[][] = Array.from({ length: 40 }, (_, i) => [prompt(`t${i}`, `ask ${i}`, i * 10)]);
    turns[5].push(use("launch", "Agent", {}, 51));
    writeFileSync(f.transcript, `${jsonl([{ padding: "x".repeat(CHUNK_BYTES) }, ...turns.flat()])}\n`);
    const folder = join(dirname(f.transcript), f.session, "subagents");
    mkdirSync(folder, { recursive: true });
    // A sync or a copy gave this file of t5 a new mtime; its lines still end at t5.
    writeFileSync(
        join(folder, "agent-old.jsonl"),
        `${jsonl([prompt("t5", "", 52), ...createFile("t5", "old-write", `${REPO}/old`, 53)])}\n`
    );
    writeFileSync(join(folder, "agent-old.meta.json"), SafeJSON.stringify({ toolUseId: "launch" }));
    f.rows.length = 0;
    const since = Date.parse(at(300));
    const until = Date.parse(at(315));
    await inFixture(f, async () => {
        const read = claudeChangesWindow(f.session, { turns: 1, since, until });
        if (!read?.supported) {
            throw new Error("expected a Claude window");
        }
        expect(read.window.transcript.calls.map((call) => call.id)).not.toContain("old-write");
        const recent = loadRecentSessionChanges({ sessionId: f.session, log: f.rows, count: 0, since, until });
        const full = loadSessionChanges({ sessionId: f.session, log: f.rows, onlySince: since });
        expect(periodView(recent, since, until)).toBe(periodView(full, since, until));
    });
});

it("covers a period's script writer in one round when an edited script runs between it and the period", async () => {
    const { f, since, until } = periodFixture();
    if (!f.transcript) {
        throw new Error("missing Claude fixture");
    }
    // t5 writes gen.sh, and t27 edits and runs a hook before t30 runs gen.sh. With the Edit's text the hook's run
    // writes only made.txt, so it is no writer of gen.sh that the window must reach before it reaches t5.
    const lines = readFileSync(f.transcript, "utf8")
        .trimEnd()
        .split("\n")
        .filter((line) => !line.includes('"gen"'));
    const gen = [
        use("gen", "Bash", { command: "cat > gen.sh <<'OUT'\ncat > out.txt <<'IN'\nx\nIN\nOUT" }, 51),
        result("t5", "gen", 52),
    ];
    lines.splice(
        lines.findIndex((line) => line.includes('"t6"')),
        0,
        jsonl(gen)
    );
    const at27 = lines.findIndex((line) => line.includes('"t28"'));
    const hook = [
        use(
            "edit-hook",
            "Edit",
            { file_path: `${REPO}/hook`, old_string: "true", new_string: "echo made > made.txt" },
            271
        ),
        result("t27", "edit-hook", 272, { toolUseResult: { originalFile: "#!/bin/sh\ntrue\n" } }),
        use("run-hook", "Bash", { command: "bash hook" }, 273),
        result("t27", "run-hook", 274),
    ];
    lines.splice(at27, 0, jsonl(hook));
    writeFileSync(f.transcript, `${lines.join("\n")}\n`);
    await inFixture(f, async () => {
        const rounds: ChangesRound[] = [];
        const recent = loadRecentSessionChanges({
            sessionId: f.session,
            log: f.rows,
            count: 0,
            since,
            until,
            onRound: (round) => rounds.push(round),
        });
        const full = loadSessionChanges({ sessionId: f.session, log: f.rows, onlySince: since });
        expect(rounds.map((round) => [round.writers, round.fallback])).toEqual([
            [1, undefined],
            [0, undefined],
        ]);
        expect(periodView(recent, since, until)).toContain("out.txt");
        expect(periodView(recent, since, until)).toBe(periodView(full, since, until));
    });
});

it("leaves out a row logged under its call's own id when that call finished past the window's end", async () => {
    const { f, since, until } = periodFixture();
    if (!f.transcript) {
        throw new Error("missing Claude fixture");
    }
    appendFileSync(
        f.transcript,
        `${jsonl([use("after-run", "Bash", { command: "echo x > x.txt" }, 381), result("t38", "after-run", 382)])}\n`
    );
    // The hook logged this row without the prompt, under the call's id: no turn of the ledger, so no later turn.
    f.rows.push(row(f, "after-run", `${REPO}/x.txt`, 383, "after-run"));
    await inFixture(f, async () => {
        const rounds: ChangesRound[] = [];
        const recent = loadRecentSessionChanges({
            sessionId: f.session,
            log: f.rows,
            count: 0,
            since,
            until,
            onRound: (round) => rounds.push(round),
        });
        const full = loadSessionChanges({ sessionId: f.session, log: f.rows, onlySince: since });
        expect(rounds.map((round) => [round.rows, round.fallback])).toEqual([
            [0, undefined],
            [0, undefined],
        ]);
        expect(periodView(recent, since, until)).toBe(periodView(full, since, until));
    });
});

it("verifies a period's window against the full read of the same period, not the turns after it", async () => {
    const { f, since, until } = periodFixture();
    if (!f.transcript) {
        throw new Error("missing Claude fixture");
    }
    // t38 changes a file: past the window's end, so the window leaves it out and the check must too.
    appendFileSync(f.transcript, `${jsonl(createFile("t38", "after", `${REPO}/after`, 385))}\n`);
    await inFixture(f, async () => {
        await env.testing.withOverrides({ GENESIS_TOOLS_CHANGES_VERIFY: "1" }, async () => {
            const rounds: ChangesRound[] = [];
            loadRecentSessionChanges({
                sessionId: f.session,
                log: f.rows,
                count: 0,
                since,
                until,
                onRound: (round) => rounds.push(round),
            });
            expect(rounds.map((round) => round.fallback)).toEqual([undefined]);
        });
    });
});

it("reads a window again while the live transcript changes under it, and uses the full read after 3 tries", async () => {
    const f = claudeFixture("basic");
    if (!f.transcript) {
        throw new Error("missing Claude fixture");
    }
    appendFileSync(f.transcript, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
    const real = claudeChanges.advanceFrom;
    await inFixture(f, async () => {
        let races = 2;
        // A null fold is what advanceFrom answers when the file changed between the facts and the parse.
        const fold = spyOn(claudeChanges, "advanceFrom").mockImplementation((...args) =>
            races-- > 0 ? null : real(...args)
        );
        try {
            releaseMemory();
            expect(claudeChangesWindow(f.session, { turns: 1 })?.supported).toBe(true);
            races = Number.POSITIVE_INFINITY;
            releaseMemory();
            fold.mockClear();
            expect(claudeChangesWindow(f.session, { turns: 1 })).toEqual({
                supported: false,
                reason: "F6: unstable or unreadable Claude transcript",
            });
            expect(fold).toHaveBeenCalledTimes(3);
        } finally {
            fold.mockRestore();
        }
    });
});

it("holds a covered call that starts after a period's end, with its turn", async () => {
    const { f, since, until } = periodFixture();
    if (!f.transcript) {
        throw new Error("missing Claude fixture");
    }
    appendFileSync(
        f.transcript,
        `${jsonl([
            prompt("t40", "ask 40", 400),
            use("cover-write", "Write", { file_path: `${REPO}/covered.txt`, content: "x" }, 401),
            result("t40", "cover-write", 402, { toolUseResult: { type: "create" } }),
            prompt("t41", "ask 41", 410),
            prompt("t42", "ask 42", 420),
        ])}\n`
    );
    await inFixture(f, async () => {
        const read = claudeChangesWindow(f.session, { turns: 1, since, until, cover: ["cover-write"] });
        if (!read?.supported) {
            throw new Error("expected a Claude window");
        }
        // t40 holds the covered call and t41 is its margin; only t42 is left out.
        expect([...read.window.laterTurns]).toEqual(["t42"]);
        expect(read.window.transcript.calls.find((call) => call.id === "cover-write")?.turnId).toBe("t40");
    });
});

it("bounds a Codex period's window by its turn times at both ends", async () => {
    const f = codexFixture();
    if (!f.transcript) {
        throw new Error("missing Codex fixture");
    }
    appendFileSync(f.transcript, `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n`);
    // p3 and p4 are the period: p2 is the turn before it, p5 the margin after it.
    const since = Date.parse(at(30));
    const until = Date.parse(at(41));
    await inFixture(f, async () => {
        const read = codexChangesWindow(f.session, { turns: 1, since, until });
        if (!read?.supported) {
            throw new Error("expected a Codex window");
        }
        expect([...read.window.earlierTurns]).toEqual(["p1"]);
        expect([...read.window.laterTurns]).toEqual(["p6", "p7"]);
        expect(read.window.transcript.turns.map((turn) => turn.turnId)).toEqual(["p2", "p3", "p4", "p5"]);
        // p2's edit is recorded during p4, after its own turn: the window still holds it.
        expect([...new Set(read.window.transcript.calls.map((call) => `${call.id}@${call.turnId}`))]).toEqual([
            "edit@p2",
            "move@p5",
        ]);
        const covered = codexChangesWindow(f.session, { turns: 1, since, until, cover: ["delete"] });
        expect(covered?.supported && [...covered.window.laterTurns]).toEqual([]);
        const recent = loadRecentSessionChanges({ sessionId: f.session, log: f.rows, count: 0, since, until });
        const full = loadSessionChanges({ sessionId: f.session, log: f.rows, onlySince: since });
        expect(periodView(recent, since, until)).toBe(periodView(full, since, until));
    });
});

it("keeps the turns without a start time that may belong to a period, in both windows", async () => {
    const claude = claudeFixture("basic");
    const codex = codexFixture();
    if (!claude.transcript || !codex.transcript) {
        throw new Error("missing fixture");
    }
    // u1 is the last turn known to be before the period; u2 and u3 have no start time; u4 is inside it.
    const times = [700, 800, null, null, 1000];
    const since = Date.parse(at(900));
    const claudeTurns = times.map((time, i) => ({
        ...prompt(`u${i}`, `ask ${i}`, time ?? 0),
        ...(time === null ? { timestamp: undefined } : {}),
    }));
    writeFileSync(claude.transcript, `${jsonl([{ padding: "x".repeat(CHUNK_BYTES) }, ...claudeTurns])}\n`);
    const codexTurns = times.map((time, i) => ({
        type: "event_msg",
        ...(time === null ? {} : { timestamp: at(time) }),
        payload: { type: "task_started", turn_id: `u${i}` },
    }));
    appendFileSync(codex.transcript, `${jsonl([{ padding: "x".repeat(CHUNK_BYTES) }, ...codexTurns])}\n`);
    for (const [f, window] of [
        [claude, claudeChangesWindow],
        [codex, codexChangesWindow],
    ] as const) {
        await inFixture(f, async () => {
            const read = window(f.session, { turns: 1, since });
            if (!read?.supported || read.window.complete) {
                throw new Error("expected a bounded window");
            }
            expect(read.window.transcript.turns.map((turn) => turn.turnId)).toEqual(["u1", "u2", "u3", "u4"]);
        });
    }
});

it("ends an old Codex period's read once the states of its changes are settled", async () => {
    const f = codexFixture();
    if (!f.transcript) {
        throw new Error("missing Codex fixture");
    }
    const [a, b, c] = ["a", "b", "c"].map((name) => join(f.home, name));
    const started = (turn: string, time: number) => ({
        type: "event_msg",
        timestamp: at(time),
        payload: { type: "task_started", turn_id: turn },
    });
    const changed = (turn: string, time: number, id: string, path: string, change: Line) => ({
        type: "event_msg",
        timestamp: at(time),
        payload: {
            type: "item_completed",
            turn_id: turn,
            item: { type: "FileChange", id, changes: { [path]: change } },
        },
    });
    const update = (from: string, to: string) => ({ type: "update", unified_diff: `@@ -1 +1 @@\n-${from}\n+${to}\n` });
    appendFileSync(
        f.transcript,
        `${jsonl([
            started("p8", 80),
            changed("p8", 81, "a-8", a, { type: "add", content: "a1\n" }),
            started("p9", 90),
            changed("p9", 91, "a-9", a, update("a1", "a2")),
            started("p10", 100),
            // p9's change of b is recorded after p9 ended.
            changed("p9", 101, "b-9", b, update("b0", "b1")),
            changed("p10", 102, "a-10", a, update("a2", "a3")),
            started("p11", 110),
            // Past the period, but a's states before it walk back through it.
            changed("p11", 111, "a-11", a, update("a3", "a4")),
        ])}\n`
    );
    const settled = statSync(f.transcript).size;
    appendFileSync(
        f.transcript,
        `${SafeJSON.stringify({ padding: "x".repeat(CHUNK_BYTES) })}\n${jsonl([
            started("p12", 120),
            changed("p12", 121, "c-12", c, { type: "add", content: "c1\n" }),
            started("p13", 130),
            changed("p13", 131, "c-13", c, update("c1", "c2")),
        ])}\n`
    );
    writeFileSync(a, "a4\n");
    writeFileSync(b, "b1\n");
    writeFileSync(c, "c2\n");
    const debug = spyOn(logger, "debug");
    try {
        await inFixture(f, async () => {
            const read = codexChangesWindow(f.session, {
                turns: 1,
                since: Date.parse(at(90)),
                until: Date.parse(at(91)),
            });
            if (!read?.supported || read.window.complete) {
                throw new Error("expected a bounded Codex window");
            }
            expect(read.window.transcript.turns.map((turn) => turn.turnId)).toEqual(["p8", "p9", "p10"]);
            expect([...read.window.laterTurns]).toEqual(["p11", "p12", "p13"]);
            const states = read.window.transcript.calls.map((call) => [call.id, call.before, call.after]);
            expect(states).toEqual([
                ["a-8", null, "a1\n"],
                ["a-9", "a1\n", "a2\n"],
                ["b-9", "b0\n", "b1\n"],
                ["a-10", "a2\n", "a3\n"],
            ]);
            const full = codexSessionChanges(f.session)?.transcript.calls ?? [];
            const kept = new Set(states.map(([id]) => id));
            expect(full.filter((call) => kept.has(call.id)).map((call) => [call.id, call.before, call.after])).toEqual(
                states
            );
        });
        const logged = debug.mock.calls.find((call) => call[1] === "rollout changes window")?.[0];
        const end = logged && typeof logged === "object" && "readEnd" in logged ? logged.readEnd : undefined;
        // The read stops after a-11, before the padding and the later turns that change other files.
        expect(end).toBe(settled);
    } finally {
        debug.mockRestore();
    }
});
