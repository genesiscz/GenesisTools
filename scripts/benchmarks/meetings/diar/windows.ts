/**
 * Which lines of a finished replay a voice sampler offers as a voice sample ("clean window"), and whose voice it is.
 *
 *   bun scripts/benchmarks/meetings/diar/windows.ts --bench <BENCH> --labels <a,b> [--samplers <id,id>] [--sweep]
 *       [--ledger <ledger.json>] [--out <report.json>]
 *
 * `finish.ts run` writes BENCH/finish/<label>/hearings/<meeting>.json: for each transcript line heard on a recorded
 * track, the sampler's intervals (anonymous voice groups as short ids), the line's refusals that no sampler changes,
 * and whether the replay gave the line a clean window. This script runs each sampler's `offer` on those intervals, so
 * every rule meets the same detection, and counts per meeting:
 * - accepted: the lines that get a clean window (an offer and no other refusal);
 * - truth, truth accepted: the lines of the truth ledger heard on a track, and those of them that are accepted;
 * - wrong: accepted truth lines whose window group belongs to another person. A voice group belongs to the truth
 *   person who speaks most of its exclusive seconds on the meeting's truth lines;
 * - mixed: the wrong ones in a group whose person holds under two thirds of its truth seconds (a group of two people);
 * - unowned: accepted truth lines whose window group speaks alone on no truth line (shown apart, never wrong). It
 *   stays 0 while every offered window is clean speech of its group on the line itself;
 * - replay: the clean windows the replay itself gave, on the row of the sampler it ran. The two counts must agree.
 * `--sweep` adds the variants of `dominant-stretch` (share 70, 80 and 90 %, shortest stretch 1.0, 1.5 and 2.0 s).
 * The output names no person and no meeting title: a meeting is its date and time.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { formatTable } from "@genesiscz/utils/table";
import type { Hearing } from "../../../../src/meetings/lib/engine/input/RecordingObservations";
import {
    DominantStretchSampler,
    STRETCH_RULE,
} from "../../../../src/meetings/lib/engine/sampling/DominantStretchSampler";
import { type SamplerId, samplers } from "../../../../src/meetings/lib/engine/sampling/registry";
import type {
    IntervalReason,
    SamplingInterval,
    VoiceMask,
    VoiceSampler,
} from "../../../../src/meetings/lib/engine/sampling/VoiceSampler";
import type { Seat } from "../../../../src/meetings/lib/sound";
import { benchPath, setBenchRoot } from "./corpus";
import { truthOf } from "./ledger";
import type { TruthLedger } from "./types";

/** `decodeTrack` decodes every recorded track at 16 kHz, so every interval of a dump counts samples at this rate. */
const DUMP_RATE = 16_000;
/** A group whose person holds less of its truth seconds than this holds two people. */
const MIXED_SHARE = 2 / 3;
const MASK_KINDS = ["speech", "quiet", "overlap", "echo", "unknown"] as const;

function isMaskKind(kind: string): kind is VoiceMask["kind"] {
    return MASK_KINDS.some((known) => known === kind);
}

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8")) as T;
}

/** One interval: from and to in samples, the reason, the voice groups joined by `+`, the masks joined by `+`. */
export type Piece = readonly [
    fromSample: number,
    toSample: number,
    reason: IntervalReason,
    groups: string,
    masks: string,
];

export interface HeardLine {
    readonly line: number;
    readonly side: Seat;
    readonly kind: Hearing["kind"];
    readonly verified: boolean;
    /** The line's one voice group, when the line is one voice. */
    readonly single?: string;
    /** The voice group of the window that the replay's sampler offered. */
    readonly window?: string;
    readonly cleanWindow: boolean;
    /** The first refusal of the line's clean window that does not depend on the sampler. */
    readonly refusal?: string;
    readonly pieces: readonly Piece[];
}

export interface HearingDump {
    readonly meeting: string;
    readonly sampler: string;
    readonly rate: number;
    readonly lines: readonly HeardLine[];
}

export interface WindowRow {
    readonly sampler: string;
    readonly meeting: string;
    readonly lines: number;
    readonly accepted: number;
    readonly truth: number;
    readonly truthAccepted: number;
    readonly wrong: number;
    readonly mixed: number;
    readonly unowned: number;
    readonly replay?: number;
}

/** The recording report's lines in a form a later rule can be run on. Voice groups become short ids per meeting. */
export function dumpHearings(input: { meeting: string; sampler: string; hearings: readonly Hearing[] }): HearingDump {
    const ids = new Map<string, string>();
    const short = (group: string) => {
        let id = ids.get(group);
        if (!id) {
            id = `g${ids.size + 1}`;
            ids.set(group, id);
        }

        return id;
    };
    const lines = input.hearings
        .toSorted((a, b) => a.index - b.index || a.side.localeCompare(b.side))
        .map(
            (row): HeardLine => ({
                line: row.index,
                side: row.side,
                kind: row.kind,
                verified: row.verified,
                ...(row.group ? { single: short(row.group) } : {}),
                ...(row.window ? { window: short(row.window.group) } : {}),
                cleanWindow: Boolean(row.cleanWindow),
                ...(row.otherRefusal ? { refusal: row.otherRefusal } : {}),
                pieces: (row.intervals ?? []).map(
                    (piece): Piece => [
                        piece.fromSample,
                        piece.toSample,
                        piece.reason,
                        piece.groups.map(short).join("+"),
                        piece.masks.join("+"),
                    ]
                ),
            })
        );
    return { meeting: input.meeting, sampler: input.sampler, rate: DUMP_RATE, lines };
}

function intervalsOf(line: HeardLine): SamplingInterval[] {
    return line.pieces.map(([fromSample, toSample, reason, groups, masks]) => ({
        fromSample,
        toSample,
        reason,
        groups: groups ? groups.split("+") : [],
        masks: masks ? masks.split("+").filter(isMaskKind) : [],
    }));
}

/** The voice group of the window the sampler offers for this line, or undefined when the line gets no clean window. */
export function offeredGroup(line: HeardLine, sampler: VoiceSampler, rate: number): string | undefined {
    const intervals = intervalsOf(line);
    const first = intervals[0];
    const last = intervals.at(-1);
    if (!line.verified || line.kind === "echo" || line.refusal || !first || !last) {
        return undefined;
    }

    const offer = sampler.offer({
        span: { fromSample: first.fromSample, toSample: last.toSample },
        intervals,
        sampleRate: rate,
        single: line.kind === "single" ? line.single : undefined,
    });
    return "window" in offer ? offer.window.group : undefined;
}

/**
 * Each voice group's truth person, the one who speaks most of the group's exclusive seconds on the truth lines, and
 * that person's share of those seconds. A share far under 1 is a group that holds two people.
 */
export function groupOwners(
    dump: HearingDump,
    truth: ReadonlyMap<number, string>
): Map<string, { person: string; share: number }> {
    const seconds = new Map<string, Map<string, number>>();
    for (const line of dump.lines) {
        const person = truth.get(line.line);
        if (!person) {
            continue;
        }

        for (const piece of intervalsOf(line)) {
            if (piece.reason !== "clean") {
                continue;
            }

            const group = piece.groups[0]!;
            const people = seconds.get(group) ?? new Map<string, number>();
            people.set(person, (people.get(person) ?? 0) + piece.toSample - piece.fromSample);
            seconds.set(group, people);
        }
    }

    return new Map(
        [...seconds].map(([group, people]) => {
            const [person, most] = [...people].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))[0]!;
            const all = [...people.values()].reduce((sum, value) => sum + value, 0);
            return [group, { person, share: most / all }];
        })
    );
}

export function measureWindows(input: {
    dump: HearingDump;
    truth: ReadonlyMap<number, string>;
    sampler: VoiceSampler;
    name: string;
    /** The replay ran this sampler with its default rule, so its own count belongs on this row. */
    replayed: boolean;
}): WindowRow {
    const { dump, truth, sampler } = input;
    const owners = groupOwners(dump, truth);
    let accepted = 0;
    let truthLines = 0;
    let truthAccepted = 0;
    let wrong = 0;
    let mixed = 0;
    let unowned = 0;
    for (const line of dump.lines) {
        const group = offeredGroup(line, sampler, dump.rate);
        const person = truth.get(line.line);
        truthLines += person ? 1 : 0;
        if (!group) {
            continue;
        }

        accepted += 1;
        if (!person) {
            continue;
        }

        truthAccepted += 1;
        const owner = owners.get(group);
        if (!owner) {
            unowned += 1;
        } else if (owner.person !== person) {
            wrong += 1;
            mixed += owner.share < MIXED_SHARE ? 1 : 0;
        }
    }

    return {
        sampler: input.name,
        meeting: dump.meeting.slice(0, 16),
        lines: dump.lines.length,
        accepted,
        truth: truthLines,
        truthAccepted,
        wrong,
        mixed,
        unowned,
        ...(input.replayed ? { replay: dump.lines.filter((line) => line.cleanWindow).length } : {}),
    };
}

/** The registered samplers by id, and with `sweep` the variants of the dominant stretch around its default. */
export function windowRules(ids: readonly SamplerId[], sweep: boolean): { name: string; sampler: VoiceSampler }[] {
    const rules = ids.map((id): { name: string; sampler: VoiceSampler } => ({
        name: id,
        sampler: samplers.create(id),
    }));
    if (!sweep) {
        return rules;
    }

    for (const share of [0.7, 0.8, 0.9]) {
        for (const minSec of [1, 1.5, 2]) {
            rules.push({
                name: `dominant-stretch ${share * 100} % ${minSec.toFixed(1)} s`,
                sampler: new DominantStretchSampler({ ...STRETCH_RULE, share, minSec }),
            });
        }
    }

    return rules;
}

function sum(rows: readonly WindowRow[], sampler: string): WindowRow {
    const total = (key: "lines" | "accepted" | "truth" | "truthAccepted" | "wrong" | "mixed" | "unowned") =>
        rows.reduce((n, row) => n + row[key], 0);
    const replays = rows.filter((row) => row.replay !== undefined);
    return {
        sampler,
        meeting: "sum",
        lines: total("lines"),
        accepted: total("accepted"),
        truth: total("truth"),
        truthAccepted: total("truthAccepted"),
        wrong: total("wrong"),
        mixed: total("mixed"),
        unowned: total("unowned"),
        ...(replays.length ? { replay: replays.reduce((n, row) => n + row.replay!, 0) } : {}),
    };
}

function main() {
    const { values: args } = parseArgs({
        args: process.argv.slice(2),
        options: {
            bench: { type: "string" },
            labels: { type: "string" },
            samplers: { type: "string", default: "exclusive-turn,dominant-stretch" },
            sweep: { type: "boolean", default: false },
            ledger: { type: "string" },
            out: { type: "string" },
        },
    });
    if (!args.labels) {
        throw new Error(
            "usage: windows.ts --bench <BENCH> --labels <a,b> [--samplers <id,id>] [--sweep] (see the header)"
        );
    }

    if (args.bench) {
        setBenchRoot(args.bench);
    }

    const ids = args.samplers.split(",").map((id) => {
        const known = samplers.ids.find((one) => one === id);
        if (!known) {
            throw new Error(`unknown sampler ${id} (known: ${samplers.ids.join(", ")})`);
        }

        return known;
    });
    const rules = windowRules(ids, args.sweep);
    const ledger = readJson<TruthLedger>(args.ledger ? resolve(args.ledger) : benchPath("truth", "ledger.json"));
    const report: Record<string, WindowRow[]> = {};
    for (const label of args.labels.split(",")) {
        const dir = benchPath("finish", label, "hearings");
        if (!existsSync(dir)) {
            throw new Error(`${dir} is missing: run finish.ts run at a commit that writes the hearings`);
        }

        const dumps = readdirSync(dir)
            .filter((name) => name.endsWith(".json"))
            .sort()
            .map((name) => readJson<HearingDump>(join(dir, name)));
        const rows: WindowRow[] = [];
        for (const rule of rules) {
            const own = dumps.map((dump) =>
                measureWindows({
                    dump,
                    truth: truthOf(ledger, dump.meeting),
                    sampler: rule.sampler,
                    name: rule.name,
                    replayed: rule.name === dump.sampler,
                })
            );
            rows.push(...own, sum(own, rule.name));
        }

        report[label] = rows;
        out.println(`${label} (${dumps.length} meetings)`);
        out.println(
            formatTable(
                rows.map((row) => [
                    row.sampler,
                    row.meeting,
                    String(row.lines),
                    String(row.accepted),
                    String(row.truth),
                    String(row.truthAccepted),
                    String(row.wrong),
                    String(row.mixed),
                    String(row.unowned),
                    row.replay === undefined ? "" : String(row.replay),
                ]),
                [
                    "sampler",
                    "meeting",
                    "lines",
                    "accepted",
                    "truth",
                    "truth accepted",
                    "wrong",
                    "mixed",
                    "unowned",
                    "replay",
                ],
                { maxColWidth: 40 }
            )
        );
    }

    if (args.out) {
        const file = resolve(args.out);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, SafeJSON.stringify({ measuredAt: new Date().toISOString(), report }, null, 2));
    }
}

if (import.meta.main) {
    main();
}
