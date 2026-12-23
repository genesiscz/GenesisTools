/**
 * Which lines of a finished replay a voice sampler offers as a voice sample ("clean window"), and whose voice it is.
 *
 *   bun scripts/benchmarks/meetings/diar/windows.ts --bench <BENCH> --labels <a,b> [--samplers <id,id>] [--sweep]
 *       [--samples | --groups] [--ledger <ledger.json>] [--out <report.json>]
 *
 * `finish.ts run` writes BENCH/finish/<label>/hearings/<meeting>.json: for each transcript line heard on a recorded
 * track, the sampler's intervals (anonymous voice groups as short ids), the line's refusals that no sampler changes,
 * and whether the replay gave the line a clean window. This script runs each sampler's `offer` on those intervals, so
 * every rule meets the same detection, and counts per meeting:
 * - accepted: the lines that get a clean window (an offer and no other refusal);
 * - per part of the truth (ear, record, one-line; see `ledger.ts`), as `accepted/right/wrong/unjudged`: the accepted
 *   lines of that part, and whose voice their window is. A voice group belongs to the person who speaks most of its
 *   exclusive seconds on the *other* ear-named lines, so a line never judges itself and record truth never owns a
 *   group. A window of a group with no other ear-named line is unjudged. The gate is the ear column;
 * - mixed: the wrong ones of every part in a group whose person holds under two thirds of its ear-named seconds;
 * - replay: the clean windows the replay itself gave, on the row of the sampler it ran. The two counts must agree.
 * `--samples` prints the samples that the record's answered lines would teach instead: the accepted record lines, and
 * whether the guard of `heard-voice.ts` offers or refuses them. Guard `none` has no guard, `answers` votes with the
 * answers alone, so ear truth judges it independently, and `ear, answers` is the engine's rule, which ear truth cannot
 * judge independently because the ear-named lines vote in it.
 * `--groups` prints, for each voice group that speaks on two or more ear-named lines, whether those lines name one
 * person: the lines whose main voice it is, the people, and the part of the lines and of the seconds of the person who
 * speaks most of those seconds.
 * `--sweep` adds the variants of `dominant-stretch` (share 70, 80 and 90 %, shortest stretch 1.0, 1.5 and 2.0 s).
 * The output names no person and no meeting title: a meeting is its date and time.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { formatTable } from "@genesiscz/utils/table";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { lendsItsName, mainVoiceOf } from "../../../../src/meetings/lib/engine/identity/MainVoice";
import type { Hearing } from "../../../../src/meetings/lib/engine/input/RecordingObservations";
import { majority, type Vote } from "../../../../src/meetings/lib/engine/learning/heard-voice";
import {
    DominantStretchSampler,
    STRETCH_RULE,
} from "../../../../src/meetings/lib/engine/sampling/DominantStretchSampler";
import { type SamplerId, samplers } from "../../../../src/meetings/lib/engine/sampling/registry";
import type {
    IntervalReason,
    OfferInput,
    SamplingInterval,
    VoiceMask,
    VoiceSampler,
} from "../../../../src/meetings/lib/engine/sampling/VoiceSampler";
import type { Seat } from "../../../../src/meetings/lib/sound";
import { benchPath, setBenchRoot } from "./corpus";
import { finishedRunFiles } from "./finished";
import { inPart, TRUTH_PARTS, type TruthPart, truthOf } from "./ledger";
import type { PersonTruth, TruthLedger } from "./types";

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
    /**
     * The first refusal of the whole line that does not depend on the sampler. A line can have it and a clean window:
     * the other side speaks in the line and is silent in the part that the replay's sampler offered.
     */
    readonly refusal?: string;
    /** The voice that leads the line, and how near the line's own sound is to it. */
    readonly main?: {
        readonly voice: string;
        readonly share: number;
        readonly seconds: number;
        readonly nearness?: number;
        readonly movedFrom?: string;
    };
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
    readonly truth: Readonly<Record<TruthPart, WindowTally>>;
    readonly mixed: number;
    readonly replay?: number;
}

/** The accepted lines of one part of the truth, and whose voice their windows are. */
export interface WindowTally {
    readonly accepted: number;
    readonly right: number;
    readonly wrong: number;
    readonly unjudged: number;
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
                ...(row.main
                    ? {
                          main: {
                              voice: short(row.main.group),
                              share: row.main.share,
                              seconds: row.main.seconds,
                              ...(row.main.nearness === undefined ? {} : { nearness: row.main.nearness }),
                              ...(row.movedFrom ? { movedFrom: short(row.movedFrom) } : {}),
                          },
                      }
                    : {}),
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

/**
 * The voice group of the window the sampler offers for this line, or undefined when the line gets no clean window.
 * `replayed` is the sampler of the replay (`HearingDump.sampler`).
 */
export function offeredGroup(input: {
    line: HeardLine;
    sampler: VoiceSampler;
    rate: number;
    replayed: string;
}): string | undefined {
    const { line, sampler, rate, replayed } = input;
    const intervals = intervalsOf(line);
    const first = intervals[0];
    const last = intervals.at(-1);
    if (!line.verified || line.kind === "echo" || (line.refusal && !line.cleanWindow) || !first || !last) {
        return undefined;
    }

    const asked = {
        span: { fromSample: first.fromSample, toSample: last.toSample },
        intervals,
        sampleRate: rate,
        single: line.kind === "single" ? line.single : undefined,
    };
    const offer = sampler.offer(asked);
    if (!("window" in offer)) {
        return undefined;
    }

    // The engine's rule (`offersAnotherVoice`): a part of a line counts only when its voice leads the line.
    const { fromSample, toSample, group } = offer.window;
    const whole = fromSample === first.fromSample && toSample === last.toSample;
    if (whole) {
        return line.refusal ? undefined : group;
    }

    // The other side speaks in this line. The dump proves it silent only in the part that the replay's sampler offered.
    if (line.refusal && !insideReplayOffer({ asked, replayed, window: offer.window })) {
        return undefined;
    }

    return mainGroup(line, rate) === group ? group : undefined;
}

function insideReplayOffer(input: {
    asked: OfferInput;
    replayed: string;
    window: { fromSample: number; toSample: number };
}): boolean {
    const id = samplers.ids.find((one) => one === input.replayed);
    const proven = id && samplers.create(id).offer(input.asked);
    if (!proven || !("window" in proven)) {
        return false;
    }

    return input.window.fromSample >= proven.window.fromSample && input.window.toSample <= proven.window.toSample;
}

/** The spelling a person already has in a count, so "Bob Example" and "Example Bob (QT)" are one person there. */
function spelled(counts: ReadonlyMap<string, number>, person: string): string {
    return [...counts.keys()].find((name) => sameName(name, person)) ?? person;
}

/** The exclusive seconds of each voice group on each ear-named line, as samples. */
function earSeconds(dump: HearingDump, truth: ReadonlyMap<number, PersonTruth>) {
    const seconds = new Map<string, Array<{ line: number; person: string; samples: number }>>();
    for (const line of dump.lines) {
        const row = truth.get(line.line);
        if (row?.kind !== "ear") {
            continue;
        }

        for (const piece of intervalsOf(line)) {
            if (piece.reason !== "clean") {
                continue;
            }

            const group = piece.groups[0]!;
            const own = seconds.get(group) ?? [];
            own.push({ line: line.line, person: row.person, samples: piece.toSample - piece.fromSample });
            seconds.set(group, own);
        }
    }

    return seconds;
}

/**
 * The person of a voice group: who speaks most of its exclusive seconds on the ear-named lines, without the line that
 * is judged, and that person's share of those seconds. A share far under 1 is a group that holds two people.
 */
export function groupOwner(
    dump: HearingDump,
    truth: ReadonlyMap<number, PersonTruth>
): (group: string, judged?: number) => { person: string; share: number } | undefined {
    const seconds = earSeconds(dump, truth);
    return (group, judged) => {
        const people = new Map<string, number>();
        for (const { line, person, samples } of seconds.get(group) ?? []) {
            if (line !== judged) {
                const key = spelled(people, person);
                people.set(key, (people.get(key) ?? 0) + samples);
            }
        }

        const [top] = [...people].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
        const all = [...people.values()].reduce((sum, value) => sum + value, 0);
        return top && { person: top[0], share: top[1] / all };
    };
}

/** The voice group that lends a line its name (`MainVoice.ts`), from the pieces of the dump. */
function mainGroup(line: HeardLine, rate: number): string | undefined {
    const main = mainVoiceOf(intervalsOf(line), rate);
    return main && lendsItsName(main) ? main.group : undefined;
}

export const SAMPLE_GUARDS = ["none", "answers", "ear, answers"] as const;
export type SampleGuard = (typeof SAMPLE_GUARDS)[number];

export interface SampleTally extends WindowTally {
    readonly refused: number;
}

/**
 * The samples that the record's answered lines would teach with a sampler, judged by the ear-named lines, with the
 * guard of `contradictingPerson`. The dump holds no item, so the votes come from the ledger: one per answer.
 */
export function measureSamples(input: {
    dump: HearingDump;
    ledger: TruthLedger;
    sampler: VoiceSampler;
    guard: SampleGuard;
}): SampleTally {
    const { dump, ledger, sampler, guard } = input;
    const truth = truthOf(ledger, dump.meeting);
    const ownerOf = groupOwner(dump, truth);
    const answers = new Map(
        ledger.lines.flatMap((row) =>
            row.meeting === dump.meeting && row.source === "record" ? [[row.line, row.answer] as const] : []
        )
    );
    const votes = { ear: new Map<string, Vote[]>(), record: new Map<string, Vote[]>() };
    for (const line of dump.lines) {
        const row = truth.get(line.line);
        const group = row && mainGroup(line, dump.rate);
        if (group) {
            const act = row.kind === "ear" ? `line ${line.line}` : (answers.get(line.line) ?? `line ${line.line}`);
            const own = votes[row.kind];
            own.set(group, [...(own.get(group) ?? []), { person: row.person, act }]);
        }
    }

    const tally = { accepted: 0, right: 0, wrong: 0, unjudged: 0, refused: 0 };
    for (const line of dump.lines) {
        const row = truth.get(line.line);
        const group =
            row?.kind === "record"
                ? offeredGroup({ line, sampler, rate: dump.rate, replayed: dump.sampler })
                : undefined;
        if (!row || !group) {
            continue;
        }

        const byEar = guard === "ear, answers" ? majority(votes.ear.get(group) ?? [], sameName) : undefined;
        const named = guard === "none" ? undefined : (byEar ?? majority(votes.record.get(group) ?? [], sameName));
        if (named && !sameName(named, row.person)) {
            tally.refused += 1;
            continue;
        }

        const owner = ownerOf(group);
        tally.accepted += 1;
        tally[!owner ? "unjudged" : sameName(owner.person, row.person) ? "right" : "wrong"] += 1;
    }

    return tally;
}

/** The voice groups that speak on two or more ear-named lines, and how far those lines name one person. */
export function earGroups(dump: HearingDump, truth: ReadonlyMap<number, PersonTruth>) {
    const people = new Map<string, Map<string, number>>();
    for (const line of dump.lines) {
        const row = truth.get(line.line);
        const group = row?.kind === "ear" ? mainGroup(line, dump.rate) : undefined;
        if (row && group) {
            const own = people.get(group) ?? new Map<string, number>();
            const key = spelled(own, row.person);
            own.set(key, (own.get(key) ?? 0) + 1);
            people.set(group, own);
        }
    }

    const ownerOf = groupOwner(dump, truth);
    return [...people].flatMap(([group, own]) => {
        const counts = [...own.values()].sort((a, b) => b - a);
        const lines = counts.reduce((sum, n) => sum + n, 0);
        const owner = ownerOf(group);
        // One person for both columns: the one with the most seconds, who need not lead the most lines.
        const first = owner ? (own.get(spelled(own, owner.person)) ?? 0) : counts[0]!;
        return lines < 2 ? [] : [{ group, lines, people: counts.length, first, share: owner?.share }];
    });
}

function printGroups(dumps: readonly HearingDump[], ledger: TruthLedger): void {
    const rows = dumps.flatMap((dump) =>
        earGroups(dump, truthOf(ledger, dump.meeting)).map((one) => [
            dump.meeting.slice(0, 16),
            one.group,
            String(one.lines),
            String(one.people),
            `${one.first}/${one.lines}`,
            one.share === undefined ? "-" : one.share.toFixed(2),
        ])
    );
    out.println(formatTable(rows, ["meeting", "group", "ear lines", "people", "main person", "share of seconds"]));
}

function printSamples(dumps: readonly HearingDump[], ledger: TruthLedger, rules: ReturnType<typeof windowRules>): void {
    const rows = rules.flatMap(({ name, sampler }) =>
        SAMPLE_GUARDS.map((guard) => {
            const own = dumps.map((dump) => measureSamples({ dump, ledger, sampler, guard }));
            const total = (key: keyof SampleTally) => String(own.reduce((sum, one) => sum + one[key], 0));
            return [
                name,
                guard,
                total("accepted"),
                total("refused"),
                total("right"),
                total("wrong"),
                total("unjudged"),
            ];
        })
    );
    out.println(
        formatTable(rows, ["sampler", "guard", "samples", "refused", "right", "wrong", "unjudged"], { maxColWidth: 40 })
    );
}

export function measureWindows(input: {
    dump: HearingDump;
    truth: ReadonlyMap<number, PersonTruth>;
    sampler: VoiceSampler;
    name: string;
    /** The replay ran this sampler with its default rule, so its own count belongs on this row. */
    replayed: boolean;
}): WindowRow {
    const { dump, truth, sampler } = input;
    const ownerOf = groupOwner(dump, truth);
    const judged: Array<{ row: PersonTruth; verdict: "right" | "wrong" | "unjudged"; mixed: boolean }> = [];
    let accepted = 0;
    for (const line of dump.lines) {
        const group = offeredGroup({ line, sampler, rate: dump.rate, replayed: dump.sampler });
        if (!group) {
            continue;
        }

        accepted += 1;
        const row = truth.get(line.line);
        if (!row) {
            continue;
        }

        const owner = ownerOf(group, line.line);
        const verdict = !owner ? "unjudged" : sameName(owner.person, row.person) ? "right" : "wrong";
        judged.push({ row, verdict, mixed: verdict === "wrong" && owner!.share < MIXED_SHARE });
    }

    const tally = (part: TruthPart): WindowTally => {
        const own = judged.filter(({ row }) => inPart(row, part));
        const count = (verdict: "right" | "wrong" | "unjudged") => own.filter((one) => one.verdict === verdict).length;
        return { accepted: own.length, right: count("right"), wrong: count("wrong"), unjudged: count("unjudged") };
    };
    return {
        sampler: input.name,
        meeting: dump.meeting.slice(0, 16),
        lines: dump.lines.length,
        accepted,
        truth: { ear: tally("ear"), record: tally("record"), "one-line": tally("one-line") },
        mixed: judged.filter((one) => one.mixed).length,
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
    const total = (of: (row: WindowRow) => number) => rows.reduce((n, row) => n + of(row), 0);
    const tally = (part: TruthPart): WindowTally => ({
        accepted: total((row) => row.truth[part].accepted),
        right: total((row) => row.truth[part].right),
        wrong: total((row) => row.truth[part].wrong),
        unjudged: total((row) => row.truth[part].unjudged),
    });
    const replays = rows.filter((row) => row.replay !== undefined);
    return {
        sampler,
        meeting: "sum",
        lines: total((row) => row.lines),
        accepted: total((row) => row.accepted),
        truth: { ear: tally("ear"), record: tally("record"), "one-line": tally("one-line") },
        mixed: total((row) => row.mixed),
        ...(replays.length ? { replay: replays.reduce((n, row) => n + row.replay!, 0) } : {}),
    };
}

function tallyCell({ accepted, right, wrong, unjudged }: WindowTally): string {
    return `${accepted}/${right}/${wrong}/${unjudged}`;
}

function main() {
    const { values: args } = parseArgs({
        args: process.argv.slice(2),
        options: {
            bench: { type: "string" },
            labels: { type: "string" },
            samplers: { type: "string", default: "exclusive-turn,dominant-stretch" },
            sweep: { type: "boolean", default: false },
            samples: { type: "boolean", default: false },
            groups: { type: "boolean", default: false },
            ledger: { type: "string" },
            out: { type: "string" },
        },
    });
    if (!args.labels) {
        throw new Error(
            "usage: windows.ts --bench <BENCH> --labels <a,b> [--samplers <id,id>] [--sweep] [--samples | --groups] (see the header)"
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

        // A meeting that failed has no dump, and one of a stopped run would read as the whole label.
        const finished = finishedRunFiles(benchPath("finish", label));
        const names = readdirSync(dir).filter((name) => finished.includes(name));
        const without = finished.filter((name) => !names.includes(name));
        if (without.length) {
            out.log.warn(`${label}: no hearings of ${without.join(", ")}`);
        }

        const dumps = names.sort().map((name) => readJson<HearingDump>(join(dir, name)));
        if (args.samples) {
            out.println(`${label} (${dumps.length} meetings): samples of answered record lines, judged by ear truth`);
            printSamples(dumps, ledger, rules);
            continue;
        }

        if (args.groups) {
            out.println(`${label} (${dumps.length} meetings): voice groups on two or more ear-named lines`);
            printGroups(dumps, ledger);
            continue;
        }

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
        out.println(`${label} (${dumps.length} meetings); truth columns are accepted/right/wrong/unjudged`);
        out.println(
            formatTable(
                rows.map((row) => [
                    row.sampler,
                    row.meeting,
                    String(row.lines),
                    String(row.accepted),
                    ...TRUTH_PARTS.map((part) => tallyCell(row.truth[part])),
                    String(row.mixed),
                    row.replay === undefined ? "" : String(row.replay),
                ]),
                ["sampler", "meeting", "lines", "accepted", ...TRUTH_PARTS, "mixed", "replay"],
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
