/**
 * How good is our own recording alone? The same lines, the same engine and the same voice library, once for each arm of
 * `arms.ts`, scored against the lines that a person judged by ear.
 *
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/own/compare.ts run --scratch <dir> --bench <BENCH>
 *       --ledger <ledger.json> [--label p5] [--arms own-channels,own-readings,...] [--meeting <id,id>] [--skip <id,id>]
 *   GENESIS_TOOLS_HOME=<scratch home> bun scripts/benchmarks/meetings/own/compare.ts table --bench <BENCH>
 *       --ledger <ledger.json> [--label p5] [--lines] [--out <report.json>]
 *
 * The scratch home is a clone of a home (`cp -cR` of `meetings`, `transcribe`, `packages` and the small files beside
 * them). Both commands refuse the user's own store. `run` prepares our side of each meeting in that clone (the speech on
 * our tracks, and the two tracks as one file), then calls `diar/finish.ts run --evidence <arm> --kept-voices` for one arm
 * after the other. Only the first arm of our recording alone listens; the others read the voices that are kept.
 *
 * A meeting counts when it has ear truth, both of our tracks, and channels of the other app; two records of one source
 * meeting count once. A line counts when a person heard one person in it. It is `right` or `wrong` by the name that it
 * shows, applied or guessed, `several` when it shows more than one name, else it has `no name`. `voices` are the voices
 * of 30 seconds or more that show no person on most of their lines. The table prints the start of a meeting's id only,
 * and `--lines` prints line numbers, never a name or a word.
 *
 * Our recorder can start late or stop early. The lines at a time when neither of our tracks has sound stand in all counts,
 * and a second total leaves them out: no rule can bring them back.
 *
 * With marks written as our own (`own-readings`) the marks are the other app's, so that arm says what our reader is
 * worth when it sees the same window, not whether it does.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { withTimeout } from "@genesiscz/utils/async";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { formatTable } from "@genesiscz/utils/table";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { recorderTracksOf } from "../../../../src/meetings/lib/own-recording/recorder-tracks";
import { pieceSpan, readAudioRows, type SoundPiece } from "../../../../src/meetings/lib/sound";
import { benchPath, benchRoot, setBenchRoot } from "../diar/corpus";
import { canonicalNames, SEVERAL, sourceKeyOf, truthOf, truthPart } from "../diar/ledger";
import { type LineResult, shownNames } from "../diar/rehearsal";
import type { TruthLedger } from "../diar/types";
import type { HearingDump } from "../diar/windows";
import { requireScratchHome } from "../scratch-home";
import { EVIDENCE_ARM_IDS, EVIDENCE_ARMS, type EvidenceArmId, prepareOwnSide, readOwnSide } from "./arms";

const LONG_VOICE_SEC = 30;

export type Verdict = "right" | "wrong" | "several" | "none";

/** What a judged line shows. A label of the source counts as a name only when it is a person of the meeting. */
export function verdictOf(options: {
    line: LineResult | undefined;
    person: string;
    isPerson: (name: string) => boolean;
    same: (a: string, b: string) => boolean;
}): Verdict {
    const { line, person, isPerson, same } = options;
    const names = shownNames(line)
        .filter((shown) => !shown.source || isPerson(shown.name))
        .map((shown) => shown.name);
    const [first, ...others] = names;

    if (first === undefined) {
        return "none";
    }

    if (others.some((name) => !same(name, first))) {
        return "several";
    }

    return same(first, person) ? "right" : "wrong";
}

/** The lines that start while none of these pieces has sound. */
export function withoutSound(starts: ReadonlyMap<number, number>, pieces: readonly SoundPiece[]): Set<number> {
    const spans = pieces.map(pieceSpan);
    return new Set(
        [...starts]
            .filter(([, atSec]) => !spans.some(({ fromSec, toSec }) => atSec >= fromSec && atSec < toSec))
            .map(([line]) => line)
    );
}

/** The voices of a replay that speak long and show no name on most of the lines that they speak most of. */
export function unnamedVoices(dump: HearingDump, lines: readonly LineResult[]): { long: number; unnamed: number } {
    const voices = new Map<string, { samples: number; lines: number; named: number }>();
    const of = (group: string) => {
        const voice = voices.get(group) ?? { samples: 0, lines: 0, named: 0 };
        voices.set(group, voice);
        return voice;
    };

    for (const heard of dump.lines) {
        const own = new Map<string, number>();

        for (const [from, to, , groups] of heard.pieces) {
            if (groups && !groups.includes("+")) {
                own.set(groups, (own.get(groups) ?? 0) + to - from);
                of(groups).samples += to - from;
            }
        }

        const [main] = [...own].sort((a, b) => b[1] - a[1]);

        if (main) {
            const voice = of(main[0]);
            voice.lines += 1;
            voice.named += shownNames(lines[heard.line]).some((shown) => !shown.source) ? 1 : 0;
        }
    }

    const long = [...voices.values()].filter((voice) => voice.samples / dump.rate >= LONG_VOICE_SEC);
    return { long: long.length, unnamed: long.filter((voice) => voice.named * 2 < voice.lines).length };
}

interface Row extends Record<Verdict, number> {
    judged: number;
    questions: number;
    long: number;
    unnamed: number;
}

interface FinishRun {
    failed?: string;
    lines: LineResult[];
    questions?: { total: number };
    recording?: { unavailable: string[] };
}

const { values: args, positionals } = parseArgs({
    args: import.meta.main ? process.argv.slice(2) : [],
    allowPositionals: true,
    options: {
        scratch: { type: "string" },
        bench: { type: "string" },
        ledger: { type: "string" },
        label: { type: "string", default: "p5" },
        arms: { type: "string" },
        meeting: { type: "string" },
        skip: { type: "string" },
        lines: { type: "boolean", default: false },
        out: { type: "string" },
    },
});

function readJson<T>(file: string): T {
    return SafeJSON.parse(readFileSync(file, "utf8")) as T;
}

function required(name: "scratch" | "bench" | "ledger"): string {
    const value = args[name];

    if (!value) {
        throw new Error(`--${name} is required`);
    }

    return resolve(value);
}

function chosenArms(): EvidenceArmId[] {
    const asked = args.arms?.split(",") ?? EVIDENCE_ARM_IDS;
    return asked.map((name) => {
        const known = EVIDENCE_ARM_IDS.find((id) => id === name);

        if (!known) {
            throw new Error(`--arms takes: ${EVIDENCE_ARM_IDS.join(", ")}`);
        }

        return known;
    });
}

const labelOf = (arm: EvidenceArmId) => `${args.label}-${arm}`;
const shortId = (meeting: string) => meeting.slice(0, 16);

function earTruth(ledger: TruthLedger, meeting: string): Map<number, string> {
    return truthPart(truthOf(ledger, meeting), "ear");
}

/** The meetings that can be compared, with the ones of a wanted list that cannot. */
function meetingsOf(store: MeetingStore, ledger: TruthLedger): string[] {
    const wanted = args.meeting?.split(",");
    const skipped = new Set(args.skip?.split(","));
    const seen = new Set<string>();
    return [...new Set(ledger.lines.map((row) => row.meeting))]
        .map((id) => ({ id, ears: earTruth(ledger, id).size }))
        .sort((a, b) => b.ears - a.ears)
        .flatMap(({ id, ears }) => {
            const record = store.read(id);

            if (!record || ears === 0 || skipped.has(id) || (wanted && !wanted.includes(id))) {
                return [];
            }

            const folder = store.folder(id);
            const has = new Set(
                readAudioRows(folder)
                    .filter((row) => existsSync(join(folder, row.file)))
                    .map((row) => row.source)
            );
            const key = sourceKeyOf(record);

            if (!has.has("mic") || !has.has("system") || seen.has(key)) {
                return [];
            }

            seen.add(key);
            return [id];
        })
        .sort();
}

const ARM_TIMEOUT_PER_MEETING_MS = 65 * 60_000;

/** The exit code of one arm's run; a run past its deadline is stopped and named. */
export async function waitForArm(
    child: { exited: Promise<number>; kill(): void },
    { arm, timeoutMs }: { arm: string; timeoutMs: number }
): Promise<number> {
    const late = new Error(`${arm}: finish.ts did not finish within ${Math.round(timeoutMs / 1000)} s`);

    try {
        return await withTimeout(child.exited, timeoutMs, late);
    } catch (error) {
        child.kill();
        throw error;
    }
}

async function run(store: MeetingStore, ledger: TruthLedger): Promise<void> {
    const scratch = required("scratch");
    const ready: string[] = [];

    for (const id of meetingsOf(store, ledger)) {
        const started = performance.now();

        try {
            const side = await prepareOwnSide(store, store.read(id)!);
            ready.push(id);
            out.log.info(
                `${shortId(id)}: our side is ready in ${Math.round((performance.now() - started) / 1000)} s ` +
                    `(${side.segments.length} stretches of speech, ${side.readings.length} rows of marks)`
            );
        } catch (error) {
            out.log.warn(`${shortId(id)} is left out: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    // finish.ts reads an empty --meeting as every meeting of the ledger.
    if (ready.length === 0) {
        throw new Error("No meeting is ready, so no arm runs.");
    }

    // finish.ts gives each meeting an hour of its own; this bounds the arm when finish.ts itself stops.
    const deadlineMs = ready.length * ARM_TIMEOUT_PER_MEETING_MS;

    for (const arm of chosenArms()) {
        const child = Bun.spawn(
            [
                process.execPath,
                join(import.meta.dirname, "..", "diar", "finish.ts"),
                "run",
                ...["--scratch", scratch, "--bench", benchRoot(), "--arm", "global"],
                ...["--evidence", arm, "--kept-voices", "--label", labelOf(arm), "--meeting", ready.join(",")],
            ],
            { stdout: "inherit", stderr: "inherit" }
        );

        if ((await waitForArm(child, { arm: labelOf(arm), timeoutMs: deadlineMs })) !== 0) {
            throw new Error(`${labelOf(arm)}: finish.ts exited ${child.exitCode}`);
        }
    }
}

function resultOf(arm: EvidenceArmId, meeting: string): FinishRun {
    return readJson<FinishRun>(benchPath("finish", labelOf(arm), `${meeting}.json`));
}

function scoreArm(input: { store: MeetingStore; ledger: TruthLedger; arm: EvidenceArmId; meeting: string }) {
    const { store, ledger, arm, meeting } = input;
    const result = resultOf(arm, meeting);

    if (result.recording?.unavailable.length) {
        out.log.warn(`${shortId(meeting)} ${arm}: ${result.recording.unavailable.join("; ")}`);
    }

    const canonical = canonicalNames(store.root);
    const same = (a: string, b: string) => sameName(canonical(a), canonical(b));
    const truth = truthOf(ledger, meeting);
    const roster = [
        ...(store.read(meeting)?.participants ?? []).map((person) => person.name),
        ...[...truth.values()].map((row) => row.person),
    ];
    const isPerson = (name: string) => roster.some((person) => same(person, name));
    const judge = (part: "ear" | "record") =>
        new Map(
            [...truthPart(truth, part)].map(([line, person]) => [
                line,
                verdictOf({ line: result.lines[line], person, isPerson, same }),
            ])
        );
    const hearings = benchPath("finish", labelOf(arm), "hearings", `${meeting}.json`);
    const voices = existsSync(hearings)
        ? unnamedVoices(readJson<HearingDump>(hearings), result.lines)
        : { long: 0, unnamed: 0 };
    return { ear: judge("ear"), record: judge("record"), questions: result.questions?.total ?? 0, voices };
}

/** The judged lines of a meeting that our recorder has no sound of. */
function silentLines(store: MeetingStore, meeting: string, judged: Iterable<number>): Set<number> {
    const folder = store.folder(meeting);
    const side = readOwnSide(folder);

    if (!side) {
        throw new Error(`${shortId(meeting)}: our own side is not prepared (compare.ts run)`);
    }

    const pieces = recorderTracksOf(folder, Date.parse(side.startedAt)).flatMap((track) => track.pieces);
    return withoutSound(new Map([...judged].map((line) => [line, side.transcript[line]?.startSec ?? 0])), pieces);
}

const emptyRow = (): Row => ({
    ...{ judged: 0, right: 0, wrong: 0, several: 0, none: 0 },
    ...{ questions: 0, long: 0, unnamed: 0 },
});

function counted(verdicts: Iterable<Verdict>): Row {
    const row = emptyRow();

    for (const verdict of verdicts) {
        row.judged += 1;
        row[verdict] += 1;
    }

    return row;
}

function added(a: Row, b: Row): Row {
    const row = { ...a };

    for (const key of Object.keys(row) as Array<keyof Row>) {
        row[key] += b[key];
    }

    return row;
}

const HEADERS = [
    "meeting",
    "arm",
    "sound",
    "lines",
    "right",
    "wrong",
    "several",
    "no name",
    "asks",
    "voices",
    "record",
];

function cells(meeting: string, arm: EvidenceArmId, { row, record }: { row: Row; record: Row }): string[] {
    const { text, sound } = EVIDENCE_ARMS[arm];
    return [
        ...[meeting, text, sound],
        ...[row.judged, row.right, row.wrong, row.several, row.none, row.questions].map(String),
        `${row.unnamed} of ${row.long}`,
        `${record.right}/${record.wrong} of ${record.judged}`,
    ];
}

/** Whether our channels should come first, from the two arms that differ in nothing else. */
export function orderSentence(today: Pick<Row, "judged" | "right" | "wrong">, first: typeof today): string {
    const right = first.right - today.right;
    const wrong = first.wrong - today.wrong;
    const enough = Math.max(Math.abs(right), Math.abs(wrong)) >= today.judged * 0.02;
    const change = `our channels first change ${right >= 0 ? "+" : ""}${right} right and ${wrong >= 0 ? "+" : ""}${wrong} wrong of ${today.judged} lines`;

    if (!enough) {
        return `Default order: keep the other app first, because ${change}, which is under 2 %.`;
    }

    return right - wrong > 0
        ? `Default order: our channels should come first, because ${change}.`
        : `Default order: keep the other app first, because ${change}.`;
}

function table(store: MeetingStore, ledger: TruthLedger): void {
    const arms = chosenArms().filter((arm) => existsSync(benchPath("finish", labelOf(arm))));
    const held = arms.map(
        (arm) => new Set(readdirSync(benchPath("finish", labelOf(arm))).map((name) => name.replace(/\.json$/, "")))
    );
    const meetings = meetingsOf(store, ledger)
        .filter((id) => held.every((names) => names.has(id)))
        .filter((id) => {
            const failed = arms.filter((arm) => resultOf(arm, id).failed);

            if (failed.length) {
                out.log.warn(`${shortId(id)} is not counted: its replay failed in ${failed.join(", ")}`);
            }

            return !failed.length;
        });
    const totals = new Map(arms.map((arm) => [arm, { row: emptyRow(), record: emptyRow() }]));
    const heard = new Map(arms.map((arm) => [arm, emptyRow()]));
    let silentCount = 0;
    const rows: string[][] = [];
    const report: Record<string, Record<string, { row: Row; record: Row; lines: Record<string, Verdict> }>> = {};

    for (const meeting of meetings) {
        const silent = silentLines(store, meeting, earTruth(ledger, meeting).keys());
        silentCount += silent.size;

        for (const arm of arms) {
            const { ear, record, questions, voices } = scoreArm({ store, ledger, arm, meeting });
            const one = {
                row: { ...counted(ear.values()), questions, ...voices },
                record: counted(record.values()),
            };
            const total = totals.get(arm)!;
            totals.set(arm, { row: added(total.row, one.row), record: added(total.record, one.record) });
            rows.push(cells(shortId(meeting), arm, one));
            const withSound = counted([...ear].flatMap(([line, verdict]) => (silent.has(line) ? [] : [verdict])));
            heard.set(arm, added(heard.get(arm)!, { ...withSound, questions, ...voices }));
            report[meeting] = { ...report[meeting], [arm]: { ...one, lines: Object.fromEntries(ear) } };
        }
    }

    const several = ledger.lines.filter(
        (row) => row.source !== "record" && row.person === SEVERAL && meetings.includes(row.meeting)
    );
    const sums = arms.map((arm) => cells("TOTAL", arm, totals.get(arm)!));
    const heardSums = arms.map((arm) =>
        cells("OUR SOUND", arm, { row: heard.get(arm)!, record: totals.get(arm)!.record })
    );
    out.println(formatTable([...rows, ...sums, ...heardSums], HEADERS));
    out.println(
        `${meetings.length} meetings have ear truth, both of our tracks and the channels of the other app. ` +
            `${several.length} more lines hold several people by ear and are not counted.`
    );
    out.println(`${silentCount} judged lines are at a time when our tracks have no sound; OUR SOUND leaves them out.`);
    const today = totals.get("both")?.row;
    const first = totals.get("both-own-first")?.row;

    if (today && first) {
        out.println(orderSentence(today, first));
    }

    if (args.lines) {
        for (const [meeting, byArm] of Object.entries(report)) {
            for (const line of Object.keys(Object.values(byArm)[0]!.lines)) {
                const verdicts = arms.map((arm) => byArm[arm]!.lines[line]!);

                if (new Set(verdicts).size > 1) {
                    out.println(
                        `${shortId(meeting)} line ${line}: ${arms.map((arm, i) => `${arm} ${verdicts[i]}`).join(", ")}`
                    );
                }
            }
        }
    }

    if (args.out) {
        writeFileSync(resolve(args.out), SafeJSON.stringify({ meetings: report }, null, 1), { mode: 0o600 });
    }
}

if (import.meta.main) {
    requireScratchHome();
    setBenchRoot(required("bench"));
    const store = new MeetingStore();
    const ledger = readJson<TruthLedger>(required("ledger"));
    const [command] = positionals;

    if (command === "run") {
        await run(store, ledger);
    } else if (command !== "table") {
        throw new Error("usage: compare.ts run|table (see the header of this file)");
    }

    table(store, ledger);
}
