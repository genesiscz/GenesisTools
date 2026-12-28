import { describe, expect, test } from "bun:test";
import {
    appendFileSync,
    copyFileSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    activeAgent,
    advise,
    anchorStarts,
    cacheBreaks,
    calledByLoop,
    codeBlocks,
    latestStart,
    mainUsage,
    pendingPeers,
    readCalls,
    readTrack,
    readTranscript,
    seatUsage,
    signOff,
    waitRecord,
    waitSeconds,
    waitStep,
} from "./arena";

const SCRIPT = join(import.meta.dir, "arena.ts");

const row = (id: string, ts: string, read: number, write: number, output = 100, model?: string) =>
    JSON.stringify({
        type: "assistant",
        timestamp: ts,
        message: {
            id,
            model,
            usage: {
                input_tokens: 2,
                cache_read_input_tokens: read,
                cache_creation_input_tokens: write,
                output_tokens: output,
            },
        },
    });

const prompt = (ts: string, content: unknown, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ type: "user", timestamp: ts, message: { role: "user", content }, ...extra });

const call = (ts: string, cacheRead: number, cacheWrite: number, model?: string) => ({
    t: Date.parse(ts),
    input: 2,
    cacheRead,
    cacheWrite,
    output: 10,
    context: 2 + cacheRead + cacheWrite,
    model,
});

function scratch(): string {
    return mkdtempSync(join(tmpdir(), "arena-"));
}

function cli(...args: string[]): { code: number; out: string; err: string } {
    const run = Bun.spawnSync(["bun", SCRIPT, ...args], { stderr: "pipe", env: process.env });
    return { code: run.exitCode, out: run.stdout.toString(), err: run.stderr.toString() };
}

describe("readTranscript", () => {
    test("counts a write recorded only in the nested cache_creation split and carries its 1-hour lifetime", () => {
        const file = join(scratch(), "agent-n.jsonl");
        const nested = (id: string, ts: string, hour: number) =>
            JSON.stringify({
                type: "assistant",
                timestamp: ts,
                message: {
                    id,
                    usage: {
                        input_tokens: 2,
                        cache_read_input_tokens: 0,
                        cache_creation: { ephemeral_1h_input_tokens: hour },
                        output_tokens: 10,
                    },
                },
            });
        writeFileSync(
            file,
            // The second call writes the prefix again: a break is a call that rewrites what the cache lost.
            [nested("n1", "2026-12-01T10:00:00Z", 100_000), nested("n2", "2026-12-01T10:10:00Z", 100_000)].join("\n")
        );

        const { calls } = readTranscript(file);

        expect(calls[0]).toMatchObject({ cacheWrite: 100_000, context: 100_002, cacheTtlSeconds: 3600 });
        expect(cacheBreaks(calls)[0].cause).toBe("other");
    });

    test("an empty cache split next to the aggregate keeps the aggregate's write total", () => {
        const file = join(scratch(), "agent-p.jsonl");
        writeFileSync(
            file,
            JSON.stringify({
                type: "assistant",
                timestamp: "2026-12-01T10:00:00Z",
                message: {
                    id: "p1",
                    usage: {
                        input_tokens: 2,
                        cache_read_input_tokens: 0,
                        cache_creation_input_tokens: 500,
                        cache_creation: {},
                        output_tokens: 7,
                    },
                },
            })
        );

        expect(readTranscript(file).calls[0]).toMatchObject({ cacheWrite: 500, context: 502 });
    });

    test("a miss 10 minutes after a mixed write that kept most tokens for an hour is no expiry", () => {
        const call = (t: number, write: number, hour: number, read = 0) => ({
            t,
            input: 2,
            cacheRead: read,
            cacheWrite: write,
            cacheWriteHour: hour,
            output: 10,
            context: 2 + read + write,
        });
        const mostlyHour = [call(0, 100_000, 99_000), call(600_000, 100_000, 99_000)];
        const mostlyShort = [call(0, 100_000, 1_000), call(600_000, 100_000, 1_000)];

        expect(cacheBreaks(mostlyHour)[0]?.cause).toBe("other");
        expect(cacheBreaks(mostlyShort)[0]?.cause).toBe("ttl");
    });

    test("counts a response split over several rows once, with the output of its last row", () => {
        const file = join(scratch(), "agent-x.jsonl");
        writeFileSync(
            file,
            [
                row("m1", "2026-12-01T10:00:00Z", 0, 60_000, 5),
                row("m1", "2026-12-01T10:00:09Z", 0, 60_000, 900),
                row("m2", "2026-12-01T10:01:00Z", 60_000, 2000),
            ].join("\n")
        );

        const calls = readCalls(file);

        expect(calls).toHaveLength(2);
        expect(calls[0].output).toBe(900);
        expect(calls[0].t).toBe(Date.parse("2026-12-01T10:00:00Z"));
        expect(calls[1].context).toBe(62_002);
    });

    test("decodes an assistant row whose message is a JSON string", () => {
        const file = join(scratch(), "agent-s.jsonl");
        const message = JSON.stringify({
            id: "s1",
            usage: { input_tokens: 2, cache_read_input_tokens: 0, cache_creation_input_tokens: 500, output_tokens: 7 },
        });
        writeFileSync(file, JSON.stringify({ type: "assistant", timestamp: "2026-12-01T10:00:00Z", message }));

        const { calls } = readTranscript(file);

        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ cacheWrite: 500, output: 7 });
    });

    test("a window keeps a call that started inside it whole, and drops one that started before it", () => {
        const file = join(scratch(), "agent-w.jsonl");
        writeFileSync(
            file,
            [
                row("m0", "2026-12-01T09:59:50Z", 0, 1000, 5),
                row("m0", "2026-12-01T10:00:05Z", 0, 1000, 50),
                row("m1", "2026-12-01T10:59:55Z", 0, 2000, 5),
                row("m1", "2026-12-01T11:00:20Z", 0, 2000, 700),
            ].join("\n")
        );

        const { calls } = readTranscript(file, {
            from: Date.parse("2026-12-01T10:00:00Z"),
            to: Date.parse("2026-12-01T11:00:00Z"),
        });

        expect(calls).toHaveLength(1);
        expect(calls[0].output).toBe(700);
    });

    test("prompt rows are prompts and orchestrator messages, never tool results or loaded skills", () => {
        const file = join(scratch(), "agent-p.jsonl");
        writeFileSync(
            file,
            [
                prompt("2026-12-01T10:00:00Z", "You are seat 1"),
                prompt("2026-12-01T10:00:10Z", [{ type: "tool_result", tool_use_id: "t1", content: "ok" }]),
                prompt("2026-12-01T10:00:20Z", [{ type: "text", text: "Base directory for this skill" }], {
                    isMeta: true,
                    sourceToolUseID: "t2",
                }),
                prompt("2026-12-01T10:05:00Z", "The coordinator sent a message", { isMeta: true, origin: {} }),
                prompt("2026-12-01T10:09:00Z", [{ type: "text", text: "Round 1" }]),
            ].join("\n")
        );

        expect(readTranscript(file).prompts.map((t) => new Date(t).toISOString())).toEqual([
            "2026-12-01T10:00:00.000Z",
            "2026-12-01T10:05:00.000Z",
            "2026-12-01T10:09:00.000Z",
        ]);
    });

    test("the main session keeps only its own rows inside the window", () => {
        const file = join(scratch(), "main.jsonl");
        const sidechain = JSON.stringify({
            ...JSON.parse(row("s1", "2026-12-01T10:30:00Z", 0, 5000)),
            isSidechain: true,
        });
        writeFileSync(
            file,
            [
                row("before", "2026-12-01T09:00:00Z", 0, 5000),
                row("in", "2026-12-01T10:30:00Z", 0, 7000),
                sidechain,
                row("after", "2026-12-01T12:00:00Z", 0, 5000),
            ].join("\n")
        );

        const { calls } = readTranscript(file, {
            mainOnly: true,
            from: Date.parse("2026-12-01T10:00:00Z"),
            to: Date.parse("2026-12-01T11:00:00Z"),
        });

        expect(calls.map((c) => c.cacheWrite)).toEqual([7000]);
    });
});

describe("cacheBreaks", () => {
    test("a break after the cache lifetime is ttl", () => {
        const calls = [call("2026-12-01T10:00:00Z", 100_000, 1000), call("2026-12-01T10:06:40Z", 0, 101_500)];

        expect(cacheBreaks(calls)).toEqual([
            {
                at: "2026-12-01T10:06:40.000Z",
                gapSeconds: 400,
                contextBefore: 101_002,
                rewritten: 101_500,
                cause: "ttl",
            },
        ]);
    });

    test("a break inside the 5-minute lifetime is not expiry, a 1-hour cache write lasts longer", () => {
        const calls = [call("2026-12-01T10:00:00Z", 100_000, 1000), call("2026-12-01T10:04:05Z", 0, 101_500)];
        const hour = [{ ...calls[0], cacheTtlSeconds: 3600 }, call("2026-12-01T10:10:00Z", 0, 101_500)];

        expect(cacheBreaks(calls)[0].cause).toBe("other");
        expect(cacheBreaks(hour)[0].cause).toBe("other");

        const carried = [hour[0], call("2026-12-01T10:01:00Z", 101_000, 0), call("2026-12-01T10:11:00Z", 0, 101_500)];
        expect(cacheBreaks(carried)[0].cause).toBe("other");
    });

    test("a break after 69 s is not the cache expiring", () => {
        const calls = [call("2026-12-01T10:00:00Z", 100_000, 1000), call("2026-12-01T10:01:09Z", 0, 101_500)];

        expect(cacheBreaks(calls)[0].cause).toBe("other");
    });

    test("a small call that read and wrote nothing is not a break", () => {
        const calls = [call("2026-12-01T10:00:00Z", 100_000, 1000), call("2026-12-01T10:06:40Z", 0, 0)];

        expect(cacheBreaks(calls)).toEqual([]);
    });

    test("ignores a warm call", () => {
        const calls = [call("2026-12-01T10:00:00Z", 100_000, 1000), call("2026-12-01T10:01:00Z", 101_000, 500)];

        expect(cacheBreaks(calls)).toEqual([]);
    });
});

describe("activeAgent", () => {
    const at = (event: "spawn" | "resume" | "fresh" | "done" | "note", agent?: string) => ({
        ts: "2026-12-01T10:00:00Z",
        event,
        seat: 1,
        phase: "round-1",
        agent,
    });

    test("the latest start that names an agent wins, even when it resumes an earlier one", () => {
        expect(activeAgent([at("spawn", "a1"), at("fresh", "b2"), at("resume", "a1")], 1)).toBe("a1");
    });

    test("a resume without an id, a done and a note that carries an id keep the current agent", () => {
        const events = [at("spawn", "a1"), at("resume"), at("note", "z9"), at("done")];

        expect(activeAgent(events, 1)).toBe("a1");
    });
});

describe("advise", () => {
    const base = { seat: 1, contextTokens: 300_000, stateTokens: 20_000, warmSeconds: 240, freshStart: 66_000 };
    const done = { ts: "2026-12-01T10:00:00Z", event: "done" as const, seat: 1, phase: "round-1" };

    test("resumes while the cache is warm", () => {
        const result = advise({
            ...base,
            lastCallAt: Date.parse("2026-12-01T10:00:00Z"),
            now: Date.parse("2026-12-01T10:03:00Z"),
        });

        expect(result.advice).toBe("resume");
        expect(result.idleFrom).toBe("transcript");
    });

    test("measures idle from the last API call when no done was logged", () => {
        const result = advise({
            ...base,
            lastCallAt: Date.parse("2026-11-10T10:00:00Z"),
            now: Date.parse("2026-12-01T10:00:00Z"),
        });

        expect(result.idleSeconds).toBe(21 * 24 * 3600);
        expect(result.advice).toBe("fresh");
    });

    test("a late done does not hide the idle time since the last call", () => {
        const result = advise({
            ...base,
            lastCallAt: Date.parse("2026-12-01T09:50:00Z"),
            lastDone: done,
            now: Date.parse("2026-12-01T10:01:00Z"),
        });

        expect(result.idleSeconds).toBe(660);
        expect(result.advice).toBe("fresh");
    });

    test("falls back to the done event without a transcript, and says when idle is unknown", () => {
        expect(advise({ ...base, lastDone: done, now: Date.parse("2026-12-01T10:10:00Z") }).idleFrom).toBe("done");
        expect(advise({ ...base, now: Date.parse("2026-12-01T10:10:00Z") }).idleSeconds).toBeNull();
    });

    test("resumes a cold seat whose context is close to a fresh start", () => {
        const result = advise({
            ...base,
            contextTokens: 90_000,
            lastCallAt: Date.parse("2026-12-01T10:00:00Z"),
            now: Date.parse("2026-12-01T10:10:00Z"),
        });

        expect(result.advice).toBe("resume");
    });
});

describe("seatUsage", () => {
    test("splits tokens by phase and marks a cold resume that broke the cache", () => {
        const events = [
            { ts: "2026-12-01T10:00:00Z", event: "seat" as const, seat: 1, model: "opus" },
            { ts: "2026-12-01T10:00:00Z", event: "spawn" as const, seat: 1, phase: "blind", agent: "a1" },
            { ts: "2026-12-01T10:05:00Z", event: "done" as const, seat: 1, phase: "blind" },
            { ts: "2026-12-01T10:12:00Z", event: "resume" as const, seat: 1, phase: "round-1" },
        ];
        const calls = [
            call("2026-12-01T10:01:00Z", 0, 70_000, "claude-opus-5-5"),
            call("2026-12-01T10:04:00Z", 70_000, 30_000, "claude-opus-5-5"),
            call("2026-12-01T10:12:05Z", 0, 101_000, "claude-opus-5-5"),
        ];

        const usage = seatUsage(events, 1, () => ({ calls, priced: { costUsd: 1.5, output: 30 } }));

        expect(usage.phases.blind.calls).toBe(2);
        expect(usage.phases["round-1"].cacheWrite).toBe(101_000);
        expect(usage.resumes).toEqual([
            { phase: "round-1", idleSeconds: 480, warm: false, brokeCache: true, anchored: false },
        ]);
        expect(usage.costUsd).toBe(1.5);
        expect(usage.costNote).toBeUndefined();
        expect(usage.modelMismatch).toBe(false);
    });

    test("anchors late spawn and resume events to the transcript's prompt rows", () => {
        const events = [
            { ts: "2026-12-01T10:00:00Z", event: "seat" as const, seat: 1, model: "opus" },
            { ts: "2026-12-01T10:00:12Z", event: "spawn" as const, seat: 1, phase: "blind", agent: "a1" },
            { ts: "2026-12-01T10:06:00Z", event: "done" as const, seat: 1, phase: "blind" },
            { ts: "2026-12-01T10:12:08Z", event: "resume" as const, seat: 1, phase: "round-1" },
        ];
        const calls = [
            call("2026-12-01T10:00:03Z", 0, 70_000),
            call("2026-12-01T10:04:00Z", 70_000, 770_000),
            call("2026-12-01T10:12:03Z", 0, 840_000),
        ];
        const prompts = [Date.parse("2026-12-01T10:00:00Z"), Date.parse("2026-12-01T10:12:00Z")];

        const usage = seatUsage(events, 1, () => ({ calls, prompts, priced: {} }));

        expect(usage.phases.unknown).toBeUndefined();
        expect(usage.phases.blind.calls).toBe(2);
        expect(usage.phases["round-1"].cacheWrite).toBe(840_000);
        expect(usage.resumes).toEqual([
            { phase: "round-1", idleSeconds: 480, warm: false, brokeCache: true, anchored: true },
        ]);
    });

    test("a late spawn does not take the next start's prompt, so phases stay in order", () => {
        const events = [
            { ts: "2026-12-01T10:01:45Z", event: "spawn" as const, seat: 1, phase: "blind", agent: "a1" },
            { ts: "2026-12-01T10:02:20Z", event: "resume" as const, seat: 1, phase: "grounding" },
        ];
        const prompts = [Date.parse("2026-12-01T10:00:30Z"), Date.parse("2026-12-01T10:02:30Z")];

        const starts = anchorStarts(events, 1, () => prompts);

        expect(starts.map((s) => [s.phase, s.t])).toEqual([
            ["blind", prompts[0]],
            ["grounding", prompts[1]],
        ]);
    });

    test("a phase named like an Object member gets its own bucket", () => {
        const events = [
            { ts: "2026-12-01T10:00:00Z", event: "spawn" as const, seat: 1, phase: "constructor", agent: "a" },
        ];

        const usage = seatUsage(events, 1, () => ({ calls: [call("2026-12-01T10:01:00Z", 0, 1000)], priced: {} }));

        expect(usage.phases.constructor).toMatchObject({ calls: 1 });
        expect(JSON.parse(JSON.stringify(usage.phases))).toHaveProperty("constructor");
    });

    test("a resume with no call and no done before it is unknown, not cold", () => {
        const events = [
            { ts: "2026-12-01T10:00:00Z", event: "spawn" as const, seat: 1, phase: "blind", agent: "a" },
            { ts: "2026-12-01T10:00:00Z", event: "resume" as const, seat: 1, phase: "round-1" },
        ];

        const usage = seatUsage(events, 1, () => ({ calls: [], priced: {} }));

        expect(usage.resumes[0]).toMatchObject({ idleSeconds: null, warm: false });
    });

    test("a prompt row more than 120 s away is not an anchor", () => {
        const events = [{ ts: "2026-12-01T10:05:00Z", event: "spawn" as const, seat: 2, phase: "blind", agent: "b" }];

        const starts = anchorStarts(events, 2, () => [Date.parse("2026-12-01T10:00:00Z")]);

        expect(starts[0]).toMatchObject({ anchored: false, t: Date.parse("2026-12-01T10:05:00Z") });
    });

    test("shows the transcript's model and flags a mismatch with the declared one", () => {
        const events = [
            { ts: "2026-12-01T10:00:00Z", event: "seat" as const, seat: 2, model: "fable" },
            { ts: "2026-12-01T10:00:00Z", event: "spawn" as const, seat: 2, phase: "blind", agent: "b" },
        ];

        const usage = seatUsage(events, 2, () => ({
            calls: [call("2026-12-01T10:01:00Z", 0, 1000, "claude-opus-5-5")],
            priced: {},
        }));

        expect(usage.models).toEqual(["claude-opus-5-5"]);
        expect(usage.modelMismatch).toBe(true);
    });

    test("a seat that changes to another model mid-run is a mismatch, though one call matches", () => {
        const events = [
            { ts: "2026-12-01T10:00:00Z", event: "seat" as const, seat: 2, model: "fable" },
            { ts: "2026-12-01T10:00:00Z", event: "spawn" as const, seat: 2, phase: "blind", agent: "b" },
        ];

        const usage = seatUsage(events, 2, () => ({
            calls: [
                call("2026-12-01T10:01:00Z", 0, 1000, "claude-fable-5-2"),
                call("2026-12-01T10:02:00Z", 1000, 10, "claude-opus-5-5"),
            ],
            priced: {},
        }));

        expect(usage.modelMismatch).toBe(true);
    });

    test("flags a report whose output tokens disagree with the transcript", () => {
        const events = [{ ts: "2026-12-01T10:00:00Z", event: "spawn" as const, seat: 1, phase: "blind", agent: "a" }];
        const calls = [{ ...call("2026-12-01T10:01:00Z", 0, 1000), output: 392_848 }];

        const usage = seatUsage(events, 1, () => ({ calls, priced: { costUsd: 9, output: 76_863 } }));

        expect(usage.costNote).toContain("76863");
    });

    test("a judge role and the orchestrator window count in the totals", () => {
        const events = [
            { ts: "2026-12-01T11:00:00Z", event: "spawn" as const, seat: "judge", phase: "judge", agent: "j1" },
        ];
        const judge = seatUsage(events, "judge", () => ({
            calls: [call("2026-12-01T11:01:00Z", 0, 9000)],
            priced: { costUsd: 0.5 },
        }));
        const main = mainUsage(
            "s-main",
            { from: Date.parse("2026-12-01T10:00:00Z"), to: Date.parse("2026-12-01T12:00:00Z") },
            () => ({ calls: [call("2026-12-01T10:30:00Z", 0, 4000)], priced: { costUsd: 0.25 } })
        );

        expect(judge).toMatchObject({ seat: "judge", calls: 1, costUsd: 0.5 });
        expect(main).toMatchObject({ seat: "main", calls: 1, costUsd: 0.25 });
        expect(main.phases.orchestrator.cacheWrite).toBe(4000);
    });
});

describe("signOff", () => {
    test("reads section 5 of the seat's own file, then the old master section", () => {
        expect(signOff("## 5. Sign-off\n\n<!-- hint -->\nconfirmed\n", "", 1)).toBe("confirmed");
        expect(signOff("## 5. Sign-off\n\n<!-- hint -->\n", "## Sign-off seat 1\n\ndissent: R3\n", 1)).toBe(
            "dissent: R3"
        );
    });
});

describe("cli", () => {
    test("init with a session, roles, snapshots, sign-off in seat files and an untouched brief", () => {
        const dir = scratch();
        const base = ["--dir", dir, "--topic", "T"];

        expect(cli("init", ...base, "--seats", "opus:xhigh,fable:xhigh", "--session", "s-main").code).toBe(0);
        expect(
            cli("track", ...base, "--event", "spawn", "--seat", "judge", "--phase", "judge", "--agent", "j1").code
        ).toBe(0);
        expect(cli("track", ...base, "--event", "spawn", "--seat", "1", "--phase", "blind", "--agent", "a1").code).toBe(
            0
        );

        const events = readTrack(join(dir, "T.track.jsonl"));
        expect(events.find((e) => e.event === "session")).toMatchObject({ seat: "main", note: "s-main" });
        expect(events.find((e) => e.seat === "judge")).toMatchObject({ agent: "j1" });
        expect(events.find((e) => e.event === "spawn" && e.seat === 1)).toMatchObject({ agent: "a1" });

        const seatFile = readFileSync(join(dir, "T.1.arena.md"), "utf8");
        expect(seatFile).toContain("## 5. Sign-off");

        expect(cli("snapshot", ...base, "--round", "0").code).toBe(0);
        expect(existsSync(join(dir, "rounds", "T.1.r0.md"))).toBe(true);
        expect(existsSync(join(dir, "rounds", "T.2.r0.md"))).toBe(true);
        expect(cli("snapshot", ...base, "--round", "0").code).toBe(1);
        expect(cli("snapshot", ...base, "--round", "0", "--force").code).toBe(0);

        appendFileSync(join(dir, "T.1.arena.md"), "confirmed\n");
        const status = cli("status", ...base).out;

        expect(status).toContain("brief 1: template only");
        expect(status).toContain("snapshots: r0");
        expect(status).toContain("judge: last spawn judge");
        expect(status).toContain("seat 1: confirmed");
        expect(status).toContain("seat 2: missing");
    });

    test("a start with the case skips the blind draft, and a start without a flag is blind", () => {
        const dir = scratch();
        const base = ["--dir", dir, "--topic", "T"];

        expect(cli("init", ...base, "--seats", "a,b", "--start", "maybe").code).toBe(2);
        expect(existsSync(join(dir, "T.brief.1.md"))).toBe(false);
        expect(cli("init", ...base, "--seats", "a,b", "--start", "case").code).toBe(0);

        const seat = readFileSync(join(dir, "T.1.arena.md"), "utf8");
        expect(seat).toContain("start: case");
        expect(seat).toContain("Skipped: this arena started with the case in view");
        expect(readFileSync(join(dir, "T.brief.2.md"), "utf8")).toContain("together with brief 1");

        const status = cli("status", ...base).out;
        expect(status).toContain("brief 1: template only · brief 2: template only");
        expect(status).toContain("original skipped · grounded no");

        const blind = scratch();
        expect(cli("init", "--dir", blind, "--topic", "T", "--seats", "a,b").code).toBe(0);
        expect(readFileSync(join(blind, "T.1.arena.md"), "utf8")).toContain("before reading brief 2 or any peer");
        expect(cli("status", "--dir", blind, "--topic", "T").out).toContain("original no");
    });

    test("a repeated init keeps the arena's start, and refuses another one before it writes", () => {
        const dir = scratch();
        const base = ["--dir", dir, "--topic", "T", "--seats", "a,b"];
        const seat = join(dir, "T.1.arena.md");
        const brief = join(dir, "T.brief.1.md");

        expect(cli("init", ...base, "--start", "case").code).toBe(0);
        rmSync(seat);
        rmSync(brief);

        expect(cli("init", ...base, "--start", "blind").code).toBe(1);
        expect(existsSync(seat)).toBe(false);
        expect(existsSync(brief)).toBe(false);

        expect(cli("init", ...base).code).toBe(0);
        expect(readFileSync(seat, "utf8")).toContain("start: case");
    });

    test("status reads the start from the frontmatter, not from an example in the design", () => {
        const dir = scratch();

        expect(cli("init", "--dir", dir, "--topic", "T", "--seats", "a,b").code).toBe(0);
        appendFileSync(join(dir, "T.1.arena.md"), "\n```yaml\nstart: case\n```\n");

        const status = cli("status", "--dir", dir, "--topic", "T").out;
        expect(status).toContain("seat 1 (a, default): original no");
    });

    test("snapshot freezes each seat's final.ts with its file, and blocks --round reads that frozen copy", () => {
        const dir = scratch();
        const base = ["--dir", dir, "--topic", "T"];
        const final = join(dir, "code", "seat-1", "final.ts");
        const frozen = join(dir, "rounds", "T.1.r0.final.ts");
        const design = (value: number) =>
            ["// @arena-block row -> src/row.ts", `export const row = ${value};`, "// @arena-end", ""].join("\n");
        const blocks = (...extra: string[]) =>
            JSON.parse(cli("blocks", ...base, "--seat", "1", "--json", ...extra).out);

        expect(cli("init", ...base, "--seats", "opus:xhigh,fable:xhigh").code).toBe(0);
        writeFileSync(final, design(1));
        expect(cli("snapshot", ...base, "--round", "0").code).toBe(0);
        expect(readFileSync(frozen, "utf8")).toBe(design(1));
        expect(existsSync(join(dir, "rounds", "T.2.r0.final.ts"))).toBe(false);

        writeFileSync(final, design(2));
        expect(blocks("--round", "0")).toMatchObject({
            file: frozen,
            blocks: [{ sha256: codeBlocks(design(1))[0].sha256 }],
        });
        expect(blocks()).toMatchObject({ file: final, blocks: [{ sha256: codeBlocks(design(2))[0].sha256 }] });
        expect(cli("blocks", ...base, "--seat", "2", "--round", "0").code).toBe(1);
        expect(cli("blocks", ...base, "--seat", "1", "--round", "0", "--file", final).code).toBe(2);
        expect(cli("snapshot", ...base, "--round", "0").code).toBe(1);

        rmSync(final);
        expect(cli("snapshot", ...base, "--round", "0", "--force").code).toBe(0);
        expect(existsSync(frozen)).toBe(false);
    });

    test("keeps reading an existing track with numeric seats and no new fields", () => {
        const dir = scratch();
        writeFileSync(
            join(dir, "T.track.jsonl"),
            `${[
                '{"ts":"2026-12-01T12:35:11.116Z","event":"seat","seat":1,"model":"opus","effort":"xhigh"}',
                '{"ts":"2026-12-01T12:35:11.116Z","event":"seat","seat":2,"model":"fable","effort":"xhigh"}',
                '{"ts":"2026-12-01T12:36:28.458Z","event":"spawn","seat":1,"phase":"blind","agent":"a1ec3916231f8eb93"}',
            ].join("\n")}\n`
        );

        const status = cli("status", "--dir", dir, "--topic", "T");

        expect(status.code).toBe(0);
        expect(status.out).toContain("seat 1 (opus, xhigh)");
        expect(cli("track", "--dir", dir, "--topic", "T", "--event", "session", "--note", "s-main").code).toBe(0);
        expect(readTrack(join(dir, "T.track.jsonl")).at(-1)).toMatchObject({ event: "session", seat: "main" });
    });

    test("refuses bad operands: seat count, a missing value, an undeclared seat, a non-number", () => {
        const dir = scratch();
        const base = ["--dir", dir, "--topic", "T"];

        expect(cli("init", ...base, "--seats", "a").code).toBe(2);
        expect(cli("init", ...base, "--seats", "a,b,c,d,e,f").code).toBe(2);
        expect(cli("init", "--dir", "--topic", "T", "--seats", "a,b").err).toContain("--dir needs a value");
        expect(cli("init", ...base, "--seats", "a,b").code).toBe(0);

        const undeclared = cli("track", ...base, "--event", "spawn", "--seat", "4", "--phase", "blind", "--agent", "x");
        expect(undeclared.code).toBe(1);
        expect(undeclared.err).toContain("seat 4 was not declared");
        expect(cli("advise", ...base, "--seat", "1", "--warm-seconds", "abc").code).toBe(2);
        expect(cli("usage", ...base, "--warm-seconds", "0").code).toBe(2);
        expect(cli("track", "--dir", dir, "--topic", "../escape", "--event", "end").code).toBe(2);
        expect(cli("init", ...base, "--seats", "a,c").code).toBe(1);
        expect(cli("track", ...base, "--event", "spawn", "--seat", "1", "--phase", "blind", "--agent", "*").code).toBe(
            2
        );
        expect(cli("track", ...base, "--event", "session", "--note", "../s").code).toBe(2);
    });

    test("init declares its seats in a track that a session event created first", () => {
        const dir = scratch();
        const base = ["--dir", dir, "--topic", "T"];

        expect(cli("track", ...base, "--event", "session", "--note", "s-main").code).toBe(0);
        expect(cli("init", ...base, "--seats", "a,b").code).toBe(0);
        expect(cli("init", ...base, "--seats", "a,b").code).toBe(0);
        expect(readTrack(join(dir, "T.track.jsonl")).filter((e) => e.event === "seat")).toHaveLength(2);
    });

    test("status counts a ledger row by its Status cell only", () => {
        const dir = scratch();
        const base = ["--dir", dir, "--topic", "T"];
        expect(cli("init", ...base, "--seats", "a,b").code).toBe(0);
        appendFileSync(join(dir, "T.ledger.md"), "| L1 | which \\| shape | open | closed | settled | r1 |\n");

        const status = cli("status", ...base).out;

        expect(status).toContain("ledger: 1 rows · open 0 · settled 1");
    });

    test("usage prints n/a for cost when tools is not on PATH", () => {
        const dir = scratch();
        const base = ["--dir", dir, "--topic", "T"];
        expect(cli("init", ...base, "--seats", "a,b").code).toBe(0);
        const config = join(dir, "home", ".claude");
        const projects = join(config, "projects", "p", "s", "subagents");
        mkdirSync(projects, { recursive: true });
        writeFileSync(join(projects, "agent-a1.jsonl"), row("m1", new Date().toISOString(), 0, 1000));
        expect(cli("track", ...base, "--event", "spawn", "--seat", "1", "--phase", "blind", "--agent", "a1").code).toBe(
            0
        );

        const bin = join(dir, "bin");
        mkdirSync(bin);
        symlinkSync(process.execPath, join(bin, "bun"));
        // A copy outside the checkout, as the plugin runs once installed, so no checkout `tools` is found above it.
        const copy = join(dir, "arena.ts");
        copyFileSync(SCRIPT, copy);
        const run = Bun.spawnSync(["bun", copy, "usage", ...base], {
            stderr: "pipe",
            env: { ...process.env, HOME: join(dir, "home"), CLAUDE_CONFIG_DIR: config, PATH: bin },
        });
        const out = run.stdout.toString();

        expect(run.exitCode).toBe(0);
        expect(out).toMatch(/^\| seat 1 \| [^|]+ \| 1 \| 1 \| 0 \| 1k \| 100 \| n\/a \|/m);
        expect(out).toContain("cost n/a");
    });
});

describe("pendingPeers", () => {
    const dir = mkdtempSync(join(tmpdir(), "arena-wait-"));
    const seatAt = (n: number, front: string) => {
        const file = join(dir, `T.${n}.arena.md`);
        writeFileSync(file, `---\nseat: ${n}\n${front}\n---\n\n## 1. Blind draft\n`);
        return file;
    };

    test("a numeric value counts as reached at or above it, and the asking seat is skipped", () => {
        const files = new Map([
            [1, seatAt(1, "round: 0")],
            [2, seatAt(2, "round: 1")],
            [3, seatAt(3, "round: 2")],
        ]);

        expect(pendingPeers({ files, seat: 1, key: "round", value: "1" })).toEqual([]);
        expect(pendingPeers({ files, seat: 2, key: "round", value: "1" })).toEqual([{ seat: 1, has: "0" }]);
    });

    test("a text value must match exactly, and a missing file or field is pending", () => {
        const files = new Map([
            [1, seatAt(1, "status: grounded")],
            [2, seatAt(2, "status: blind-done")],
            [3, join(dir, "missing.md")],
        ]);

        expect(pendingPeers({ files, seat: 1, key: "status", value: "grounded" })).toEqual([
            { seat: 2, has: "blind-done" },
            { seat: 3, has: undefined },
        ]);
    });
});

describe("waitSeconds", () => {
    test("a --max above the 170 s foreground budget is cut to it, a shorter one is kept", () => {
        expect(waitSeconds(240)).toBe(170);
        expect(waitSeconds(170)).toBe(170);
        expect(waitSeconds(30)).toBe(30);
    });
});

describe("waitStep", () => {
    const firstAt = "2026-01-01T00:00:00.000Z";
    const record = { until: "round=1", firstAt, lastAt: firstAt, startAt: firstAt };
    const look = (o: { minutes?: number; pending?: number; hold?: boolean; startAt?: string }) =>
        waitStep({
            record,
            now: Date.parse(firstAt) + (o.minutes ?? 1) * 60_000,
            startAt: o.startAt ?? firstAt,
            pending: o.pending ?? 0,
            hold: o.hold ?? false,
            giveUpSeconds: 1800,
        });

    test("without --hold a seat waits for its peers only", () => {
        expect(look({ pending: 1 })).toBe("waiting");
        expect(look({ pending: 0 })).toBe("ready");
    });

    test("with --hold it stays after its peers, until the orchestrator logs its next start", () => {
        expect(look({ pending: 1, hold: true })).toBe("waiting");
        expect(look({ pending: 0, hold: true })).toBe("holding");
        expect(look({ pending: 0, hold: true, startAt: "2026-01-01T00:05:00.000Z" })).toBe("released");
    });

    test("the limit ends a wait and a hold; a release wins over the limit and over a slow peer", () => {
        expect(look({ pending: 1, minutes: 29 })).toBe("waiting");
        expect(look({ pending: 1, minutes: 30 })).toBe("gave-up");
        expect(look({ pending: 0, hold: true, minutes: 31 })).toBe("gave-up");
        expect(look({ pending: 0, minutes: 31 })).toBe("ready");
        expect(look({ pending: 1, minutes: 31, startAt: "2026-01-01T00:31:00.000Z" })).toBe("released");
    });
});

describe("calledByLoop", () => {
    test("a call inside the gap after an earlier call ended is a loop; a first call and a call after a model turn are not", () => {
        const first = "2026-01-01T00:00:00.000Z";
        const ended = "2026-01-01T00:02:50.000Z";
        const record = { until: "round=1", firstAt: first, lastAt: ended, startAt: "" };

        expect(calledByLoop(record, Date.parse(ended) + 200, 2)).toBe(true);
        expect(calledByLoop(record, Date.parse(ended) + 5000, 2)).toBe(false);
        expect(calledByLoop({ ...record, lastAt: first }, Date.parse(first) + 200, 2)).toBe(false);
    });
});

describe("waitRecord", () => {
    const now = Date.parse("2026-01-01T00:20:00.000Z");
    const at = "2026-01-01T00:20:00.000Z";
    const prev = {
        until: "round=1",
        firstAt: "2026-01-01T00:00:00.000Z",
        lastAt: "2026-01-01T00:18:00.000Z",
        startAt: "s0",
    };

    test("the same wait keeps its first time, so the limit counts every call", () => {
        expect(waitRecord(prev, { until: "round=1", now, startAt: "s1" })).toBe(prev);
    });

    test("another target, an ended wait, or a record no call touched for 10 minutes starts a new wait", () => {
        const fresh = { until: "round=2", firstAt: at, lastAt: at, startAt: "s1" };

        expect(waitRecord(undefined, { until: "round=2", now, startAt: "s1" })).toEqual(fresh);
        expect(waitRecord(prev, { until: "round=2", now, startAt: "s1" })).toEqual(fresh);
        expect(waitRecord({ ...prev, ended: "released" }, { until: "round=1", now, startAt: "s1" }).firstAt).toBe(at);
        expect(
            waitRecord({ ...prev, lastAt: "2026-01-01T00:09:00.000Z" }, { until: "round=1", now, startAt: "s1" })
                .firstAt
        ).toBe(at);
    });
});

describe("cli wait", () => {
    const setField = (file: string, key: string, value: string) =>
        writeFileSync(file, readFileSync(file, "utf8").replace(new RegExp(`^${key}: .*$`, "m"), `${key}: ${value}`));
    const arena = () => {
        const dir = scratch();
        const base = ["--dir", dir, "--topic", "T"];

        expect(cli("init", ...base, "--seats", "a,b").code).toBe(0);

        return {
            dir,
            base,
            seat: (n: number) => join(dir, `T.${n}.arena.md`),
            wait: (seat: string, ...extra: string[]) =>
                cli(
                    "wait",
                    ...base,
                    "--seat",
                    seat,
                    "--until",
                    "round=1",
                    "--max",
                    "1",
                    "--min-gap",
                    "0.001",
                    ...extra
                ),
        };
    };

    test("a seat is refused before its own field is set, waits for a peer, and is ready when the peer is there", () => {
        const a = arena();

        expect(a.wait("1").code).toBe(4);
        setField(a.seat(1), "round", "1");
        const waiting = a.wait("1");
        expect(waiting.code).toBe(3);
        expect(waiting.out).toContain("waiting: seat 2 has round: 0");
        setField(a.seat(2), "round", "1");
        const ready = a.wait("1");
        expect(ready.code).toBe(0);
        expect(ready.out).toContain("ready: every other seat shows round=1");
    });

    test("with --hold a seat stays until the orchestrator logs its next start, and only its own start releases it", () => {
        const a = arena();

        setField(a.seat(1), "round", "1");
        setField(a.seat(2), "round", "1");
        const holding = a.wait("1", "--hold");
        expect(holding.code).toBe(3);
        expect(holding.out).toContain("holding: every seat shows round=1");
        expect(latestStart(readTrack(join(a.dir, "T.track.jsonl")), 1)).toBe("");
        expect(cli("track", ...a.base, "--event", "resume", "--seat", "1", "--phase", "round2").code).toBe(0);
        const released = a.wait("1", "--hold", "--grace", "0.01");
        expect(released.code).toBe(0);
        expect(released.out).toContain("released:");
        expect(a.wait("2", "--hold").code).toBe(3);
    });

    test("the limit counts every call of one wait, and a seat that calls again after it is told again", () => {
        const a = arena();

        setField(a.seat(1), "round", "1");
        expect(a.wait("1").code).toBe(3);
        const file = join(a.dir, "waits", "T.1.json");
        const record = JSON.parse(readFileSync(file, "utf8"));
        writeFileSync(file, JSON.stringify({ ...record, firstAt: new Date(Date.now() - 31 * 60_000).toISOString() }));
        const gaveUp = a.wait("1");
        expect(gaveUp.code).toBe(5);
        expect(gaveUp.out).toContain("gave up after 31");
        expect(gaveUp.out).toContain("seat 2 has round: 0");
        expect(a.wait("1").code).toBe(5);
    });

    test("a call right after an exit 3 is a loop with no model call in between, and it is refused", () => {
        const a = arena();
        const once = () => cli("wait", ...a.base, "--seat", "1", "--until", "round=1", "--max", "1");

        setField(a.seat(1), "round", "1");
        expect(once().code).toBe(3);
        const looped = once();
        expect(looped.code).toBe(6);
        expect(looped.out).toContain("a script or a shell loop runs it");
    });

    test("the orchestrator waits as --seat main for every seat, and cannot hold", () => {
        const a = arena();

        setField(a.seat(1), "round", "1");
        const waiting = a.wait("main");
        expect(waiting.code).toBe(3);
        expect(waiting.out).toContain("seat 2 has round: 0");
        setField(a.seat(2), "round", "1");
        const ready = a.wait("main");
        expect(ready.code).toBe(0);
        expect(ready.out).toContain("ready: every seat shows round=1");
        expect(a.wait("main", "--hold").code).toBe(2);
    });
});

describe("codeBlocks", () => {
    test("an empty block is refused, and a command inherited from Object is not a command", () => {
        const dir = scratch();
        const final = join(dir, "final.ts");
        writeFileSync(final, "// @arena-block row\n// @arena-end\n");
        const run = cli("blocks", "--dir", dir, "--topic", "T", "--seat", "1", "--file", final);

        expect([run.code, run.err]).toEqual([1, 'block "row" (line 1) is empty\n']);
        expect(cli("constructor").code).toBe(2);
    });

    test("finds marked blocks with 1-based lines without the markers, the target and a stable hash", () => {
        const text = [
            'import x from "y";',
            "// @arena-block defineCmsList -> packages/cms/web/src/list/defineCmsList.ts",
            "export const defineCmsList = () => 1;",
            "export type A = 1;",
            "// @arena-end",
            "const probe = 2;",
            "// @arena-block CmsCell",
            "export type CmsCell = string;",
            "// @arena-end",
        ].join("\n");
        const blocks = codeBlocks(text);

        expect(blocks.map((b) => [b.name, b.target, b.start, b.end])).toEqual([
            ["defineCmsList", "packages/cms/web/src/list/defineCmsList.ts", 3, 4],
            ["CmsCell", undefined, 8, 8],
        ]);
        expect(blocks[0].sha256).toBe(codeBlocks(text)[0].sha256);
        expect(blocks[0].sha256).toHaveLength(64);
    });
});
