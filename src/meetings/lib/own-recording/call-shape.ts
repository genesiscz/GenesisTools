import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { CALL_READING_REASONS, type CallFacts, type CallNode } from "@genesiscz/utils/meetings/call-reading";
import { MEETING_PLATFORM_IDS, type MeetingPlatformId } from "@genesiscz/utils/meetings/platform";
import type { AudioLevelBlock } from "@genesiscz/utils/screen-recorder/audio-levels";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { z } from "zod";
import { placedNodes } from "../platforms/call-nodes";
import { type AudioInput, type CallWindowPort, canHoldCall, type WindowTree } from "./call-window";
import { TreeMask } from "./tree-mask";

const { log } = logger.scoped("meetings-call-shape");

/** The masked trees. They go away with the pictures of the recording (`retention.ts`). */
export const CALL_SHAPE_FILE = join("evidence", "call-window-shape.json");
/** What the reader itself did: its ax-tool, its failures, who used the microphone, and the loudness second by second. */
export const CALL_RUNS_FILE = join("evidence", "call-window-runs.json");

/**
 * Why a tree was kept, and how many of each a recording keeps: 8 in all. `unmarked`: people are there, the call is
 * heard and nobody is marked. `unrecognised`: the app's window is on the screen and this reader finds no call or no
 * people in it.
 */
const KEPT = { start: 1, "first-mark": 1, unmarked: 4, unrecognised: 2 } as const;
type Moment = keyof typeof KEPT;
const MOMENTS = ["start", "first-mark", "unmarked", "unrecognised"] as const satisfies readonly Moment[];
const MAX_SHAPE_BYTES = 2_000_000;
/** Two trees of one kind show more when somebody else speaks in the second one. */
const BETWEEN_SAME_MS = 30_000;
/** This much sound of the call without a mark is worth a tree: a mark comes about a second after the voice. */
const UNMARKED_SPEECH_MS = 3_000;
const MAX_CLASSES = 40;
/** A share of fewer readings than this says nothing. */
const MIN_CLASS_READS = 3;

/** -40 dBFS over one level block. The call's sound is digital silence while nobody speaks. */
export const LOUD_RMS = 0.01;
export const LEVEL_BLOCK_MS = 100;
/** Loud blocks since the last reading that make it a reading with speech. */
const LOUD_BLOCKS = 3;

const shapeSchema = z.object({
    version: z.literal(1),
    runs: z.array(
        z.object({
            startedAt: z.string(),
            platform: z.enum(MEETING_PLATFORM_IDS).optional(),
            trees: z.array(
                z.looseObject({
                    at: z.string(),
                    moment: z.enum(MOMENTS),
                    /** What the parser of that day read, as counts. Null: no call. */
                    read: z
                        .object({
                            speaking: z.number().nullable(),
                            muted: z.number().nullable(),
                            people: z.number().nullable(),
                            reason: z.enum(CALL_READING_REASONS).optional(),
                        })
                        .nullable(),
                })
            ),
            /**
             * While nobody was marked: in how many readings with speech of the call (`heard`), and in how many without,
             * each class name was there. A new speaker mark is in many of the first and in few of the second.
             */
            classes: z
                .object({
                    heardReads: z.number(),
                    quietReads: z.number(),
                    names: z.array(z.object({ className: z.string(), heard: z.number(), quiet: z.number() })),
                })
                .optional(),
        })
    ),
});
export type CallShape = z.infer<typeof shapeSchema>;
type ShapeRun = CallShape["runs"][number];

const runSchema = z.object({
    startedAt: z.string(),
    /** The ax-tool of this run. `classes` false: it is too old to give the class names, so it sees no mark. */
    reader: z.object({ id: z.string(), classes: z.boolean() }).optional(),
    reads: z.number(),
    slowestMs: z.number(),
    /** Looks for a call that found none, one each few seconds. */
    looks: z.number(),
    lookEveryMs: z.number(),
    /** Failed questions to ax-tool by their code. */
    failures: z.record(z.string(), z.object({ times: z.number(), text: z.string() })),
    /** Who used a microphone at those looks. */
    microphone: z.array(
        z.object({
            app: z.string(),
            bundleId: z.string().optional(),
            ownBundleId: z.string().optional(),
            looks: z.number(),
        })
    ),
    /**
     * From the first to the last of the looks in a row at which no app that can hold a call used a microphone, in Unix
     * seconds: no call ran. Absent in a run from before 2026-12-26, which says nothing about it.
     */
    noCall: z.array(z.tuple([z.number(), z.number()])).optional(),
    /** One character for each second from `fromSec` (Unix time): 0 to 9 loud blocks, or - when nothing was measured. */
    sound: z.object({ fromSec: z.number(), call: z.string(), mic: z.string() }).optional(),
});
export type CallRun = z.infer<typeof runSchema>;
const runsSchema = z.object({ version: z.literal(1), runs: z.array(runSchema) });

function readFile<T>(path: string, schema: z.ZodType<T>): T | undefined {
    if (!existsSync(path)) {
        return undefined;
    }

    try {
        return schema.parse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));
    } catch (error) {
        log.warn({ error, path }, "a file of the call window reader cannot be read; it counts as absent");
        return undefined;
    }
}

export function readCallRuns(folder: string): CallRun[] {
    return readFile(join(folder, CALL_RUNS_FILE), runsSchema)?.runs ?? [];
}

export function readCallShape(folder: string): CallShape | undefined {
    return readFile(join(folder, CALL_SHAPE_FILE), shapeSchema);
}

/** The loudness of both sides, one character a second. */
class LoudSeconds {
    private readonly seconds = new Map<number, { call: number | null; mic: number | null }>();

    note({ atMs, mic, system }: AudioLevelBlock): void {
        const second = Math.floor(atMs / 1000);
        const now = this.seconds.get(second) ?? { call: null, mic: null };
        const add = (count: number | null, rms: number | null) =>
            rms === null ? count : (count ?? 0) + (rms >= LOUD_RMS ? 1 : 0);
        this.seconds.set(second, { call: add(now.call, system), mic: add(now.mic, mic) });
    }

    text(): CallRun["sound"] {
        const known = [...this.seconds.keys()];

        if (known.length === 0) {
            return undefined;
        }

        const fromSec = known.reduce((a, b) => Math.min(a, b));
        const toSec = known.reduce((a, b) => Math.max(a, b));
        const line = (side: "call" | "mic") =>
            Array.from({ length: toSec - fromSec + 1 }, (_, index) => {
                const count = this.seconds.get(fromSec + index)?.[side] ?? null;
                return count === null ? "-" : String(Math.min(9, count));
            }).join("");
        return { fromSec, call: line("call"), mic: line("mic") };
    }
}

/** In how many readings with speech, and in how many without, a class name was there. */
class ClassSound {
    private readonly counts = new Map<string, { heard: number; quiet: number }>();
    private readonly reads = { heard: 0, quiet: 0 };

    note(windows: readonly CallNode[], heard: boolean): void {
        const kind = heard ? "heard" : "quiet";
        this.reads[kind] += 1;

        for (const name of new Set(placedNodes(windows).flatMap(({ node }) => node.classes ?? []))) {
            const count = this.counts.get(name) ?? { heard: 0, quiet: 0 };
            count[kind] += 1;
            this.counts.set(name, count);
        }
    }

    top(mask: TreeMask): ShapeRun["classes"] {
        const { heard: heardReads, quiet: quietReads } = this.reads;

        if (heardReads < MIN_CLASS_READS || quietReads < MIN_CLASS_READS) {
            return undefined;
        }

        const names = [...this.counts]
            .map(([name, count]) => ({ name, ...count, gap: count.heard / heardReads - count.quiet / quietReads }))
            .filter(({ gap }) => gap !== 0)
            .sort((a, b) => Math.abs(b.gap) - Math.abs(a.gap))
            .slice(0, MAX_CLASSES)
            .map(({ name, heard, quiet }) => ({ className: mask.className(name), heard, quiet }));
        return { heardReads, quietReads, names };
    }
}

/**
 * What a recording keeps so that its marks can be checked, and a parser repaired, after the call is over (ADR 0126):
 * how the reader did, the loudness of both sides, and a few masked trees. The trees of this run stay in memory as they
 * were read, and each write masks all of them again, because a later tree can show that a class name of an earlier one
 * holds a name. Nothing that is not masked reaches the disk.
 */
export class CallShapeKeeper {
    private readonly mask = new TreeMask();
    private readonly sound = new LoudSeconds();
    private readonly classes = new ClassSound();
    private readonly earlier: { shape: ShapeRun[]; runs: CallRun[] };
    private readonly trees: Array<{ at: number; moment: Moment; facts: CallFacts | null; tree: WindowTree }> = [];
    private readonly lastOf = new Map<Moment, number>();
    private readonly microphone = new Map<string, CallRun["microphone"][number]>();
    private readonly failures: CallRun["failures"] = {};
    private readonly noCall: Array<[from: number, to: number]> = [];
    private lastLookAt?: number;
    private readonly startedAt: string;
    private reader?: CallRun["reader"];
    private platform?: MeetingPlatformId;
    private reads = 0;
    private slowestMs = 0;
    private looks = 0;
    private loudBlocks = 0;
    private unmarkedMs = 0;
    private isFull = false;

    constructor(
        private readonly options: { folder: string; keepShape: boolean; startedAt: number; lookEveryMs: number }
    ) {
        this.startedAt = new Date(options.startedAt).toISOString();
        this.earlier = {
            shape: options.keepShape ? (readCallShape(options.folder)?.runs ?? []) : [],
            runs: readCallRuns(options.folder),
        };
    }

    noteLevels(block: AudioLevelBlock): void {
        this.sound.note(block);
        this.loudBlocks += block.system !== null && block.system >= LOUD_RMS ? 1 : 0;
    }

    noteReader(port: CallWindowPort): void {
        this.reader = port.reader?.() ?? this.reader;
    }

    /** A look that found no call: the apps that use a microphone say why, when one of them holds a call after all. */
    noteLook(inputs: readonly AudioInput[], at: number): void {
        this.looks += 1;
        this.noteNoCall(inputs, at);

        for (const [key, one] of new Map(inputs.map((input) => [input.appBundleId ?? input.app ?? "", input]))) {
            const { app, bundleId, appBundleId } = one;
            const known = this.microphone.get(key) ?? {
                app: app ?? appBundleId ?? `process ${one.pid}`,
                ...(appBundleId ? { bundleId: appBundleId } : {}),
                ...(bundleId ? { ownBundleId: bundleId } : {}),
                looks: 0,
            };
            this.microphone.set(key, { ...known, looks: known.looks + 1 });
        }
    }

    /** Only looks in a row make a stretch: a read, a pause or a failed look between two of them can hide a call. */
    private noteNoCall(inputs: readonly AudioInput[], at: number): void {
        const isFree = !inputs.some(canHoldCall);
        const open = this.lastLookAt !== undefined && at - this.lastLookAt <= 2 * this.options.lookEveryMs;
        this.lastLookAt = isFree ? at : undefined;

        if (!isFree) {
            return;
        }

        const second = Math.floor(at / 1000);
        const last = this.noCall.at(-1);

        if (open && last) {
            last[1] = second;
        } else {
            this.noCall.push([second, second]);
        }
    }

    noteFailure(code: string, text: string): void {
        this.lastLookAt = undefined;
        this.failures[code] = { times: (this.failures[code]?.times ?? 0) + 1, text: text.slice(0, 300) };
    }

    /** One reading of the call's app. `facts` null: no window of it shows a call. */
    noteRead(input: { at: number; platform: MeetingPlatformId; facts: CallFacts | null; tree: WindowTree }): void {
        const { at, platform, facts, tree } = input;
        this.lastLookAt = undefined;
        const isHeard = this.loudBlocks >= LOUD_BLOCKS;
        const loudMs = this.loudBlocks * LEVEL_BLOCK_MS;
        this.loudBlocks = 0;
        this.reads += 1;
        this.slowestMs = Math.max(this.slowestMs, tree.ms);
        this.platform = platform;

        if (!this.options.keepShape || !tree.windowStates.includes("visible")) {
            return;
        }

        const learned = this.mask.learn([
            ...(facts?.people ?? []),
            ...(facts?.speaking ?? []),
            ...(facts?.muted ?? []),
        ]);
        const isMarked = Boolean(facts?.speaking?.length);
        this.unmarkedMs = isMarked ? 0 : this.unmarkedMs + loudMs;

        if (!isMarked) {
            this.classes.note(tree.windows, isHeard);
        }

        const moment = this.momentOf(facts, isMarked, isHeard);

        if (moment && this.keeps(moment, at)) {
            this.trees.push({ at, moment, facts, tree });
            this.lastOf.set(moment, at);
            this.saveShape();
        } else if (learned && this.trees.length > 0) {
            // A class name of a kept tree on the disk can hold the name that was just learned.
            this.saveShape();
        }
    }

    private momentOf(facts: CallFacts | null, isMarked: boolean, isHeard: boolean): Moment | undefined {
        // A covered or hidden call window beside another window of the app: its page stopped drawing.
        if (facts?.reason === "covered" || facts?.reason === "hidden") {
            return undefined;
        }

        if (!facts?.people && !isMarked) {
            return "unrecognised";
        }

        if (!this.count("start")) {
            return "start";
        }

        if (isMarked) {
            return this.trees.some((one) => one.facts?.speaking?.length) ? undefined : "first-mark";
        }

        return isHeard && this.unmarkedMs >= UNMARKED_SPEECH_MS ? "unmarked" : undefined;
    }

    private count(moment: Moment): number {
        const earlier = this.earlier.shape.flatMap((run) => run.trees);
        return [...earlier, ...this.trees].filter((one) => one.moment === moment).length;
    }

    private keeps(moment: Moment, at: number): boolean {
        const last = this.lastOf.get(moment);
        return (
            !this.isFull && this.count(moment) < KEPT[moment] && (last === undefined || at - last >= BETWEEN_SAME_MS)
        );
    }

    private shapeText(): string {
        const masked = this.mask.trees(this.trees.map(({ tree }) => tree));
        const classes = this.classes.top(this.mask);
        const run: ShapeRun = {
            startedAt: this.startedAt,
            ...(this.platform ? { platform: this.platform } : {}),
            trees: this.trees.map(({ at, moment, facts, tree }, index) => ({
                at: new Date(at).toISOString(),
                moment,
                read: facts && {
                    speaking: facts.speaking?.length ?? null,
                    muted: facts.muted?.length ?? null,
                    people: facts.people?.length ?? null,
                    ...(facts.reason ? { reason: facts.reason } : {}),
                },
                ...masked[index]!,
                windowIds: tree.windowIds.map((_, id) => id + 1),
                windowStates: tree.windowStates,
                nodes: tree.nodes,
                ms: tree.ms,
                ...(tree.cut ? { cut: tree.cut } : {}),
            })),
            ...(classes ? { classes } : {}),
        };
        const shape: CallShape = { version: 1, runs: [...this.earlier.shape, run] };
        return `${SafeJSON.stringify(shape)}\n`;
    }

    private saveShape(): void {
        let text = this.shapeText();

        while (Buffer.byteLength(text) > MAX_SHAPE_BYTES && this.trees.length > 0) {
            this.isFull = true;
            const dropped = this.trees.pop();
            log.info({ folder: this.options.folder, moment: dropped?.moment }, "the shape of the call window is full");
            text = this.shapeText();
        }

        this.write(CALL_SHAPE_FILE, text);
    }

    /** Once a minute, so a recorder that dies loses one minute of it; with the trees at a pause and at the end. */
    save({ trees }: { trees: boolean }): void {
        const sound = this.sound.text();
        const run: CallRun = {
            startedAt: this.startedAt,
            ...(this.reader ? { reader: this.reader } : {}),
            reads: this.reads,
            slowestMs: this.slowestMs,
            looks: this.looks,
            lookEveryMs: this.options.lookEveryMs,
            failures: this.failures,
            microphone: [...this.microphone.values()],
            noCall: this.noCall,
            ...(sound ? { sound } : {}),
        };
        this.write(CALL_RUNS_FILE, `${SafeJSON.stringify({ version: 1, runs: [...this.earlier.runs, run] })}\n`);

        if (trees && this.trees.length > 0) {
            this.saveShape();
        }
    }

    private write(name: string, text: string): void {
        const path = join(this.options.folder, name);

        try {
            mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
            atomicWriteFileSync(path, text, { mode: 0o600 });
        } catch (error) {
            log.warn({ error, path }, "what the call window reader keeps could not be saved");
        }
    }
}
