/**
 * How far our own tracks are from the sound of the source, minute by minute, over every recording of a store. Reads
 * only; run it on a copy of the store with GENESIS_TOOLS_HOME, because opening a meeting can refresh its source copy.
 *
 *   GENESIS_TOOLS_HOME=<copy> bun scripts/benchmarks/meetings/clock-steps.ts [<meeting>...] [--cache <dir>] [--json]
 *
 * Each minute of each track is looked for in the source's channel of the same seat (`findShape`), without any of the
 * rules that build a clock. That is the reference. Against it stand the clock that is saved now and the clock that
 * `measureSoundClock` measures. Per recording it prints:
 *   gaps    pauses of our own capture above one second, from the rows of `audio.jsonl`
 *   steps   places where the correction of a track jumps by more than half a second between two clear minutes
 *   error   the largest distance of a clear minute from its reference, in seconds, with the saved and the new clock
 *   lines   transcript lines that the saved clock plays from our microphone more than 0.5 s and 2 s beside their place
 *
 * A minute without a clear match (silence, a muted track) has no error and is counted under `unclear`. A recording
 * that the store holds more than once is measured once. `--cache` keeps where each minute belongs (a few kB for each
 * recording), so a second run decodes only what `measureSoundClock` reads.
 */
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { concurrentMap } from "@genesiscz/utils/async";
import { toFloat32AudioWindow } from "@genesiscz/utils/audio/converter";
import { out } from "@genesiscz/utils/logger";
import { type MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { AUDIO_SOURCES } from "@genesiscz/utils/screen-recorder/control";
import { formatTable } from "@genesiscz/utils/table";
import { TranscriptLines } from "@genesiscz/utils/transcribe/lines";
import { z } from "zod";
import { OpenedMeeting } from "../../../src/meetings/lib/opened-meeting";
import {
    type AudioRow,
    audioRowZeroMs,
    measureSoundClock,
    meetingSound,
    readSoundInputs,
    type SoundInputs,
    type SoundPiece,
} from "../../../src/meetings/lib/sound";
import {
    findShape,
    joinShapes,
    SHAPE_STEP_SEC,
    type SoundShape,
    soundShape,
} from "../../../src/meetings/lib/sound-align";
import type { SoundClock } from "../../../src/meetings/lib/sound-clock";
import { cachedMeasure, everyRow, largerPieceError } from "./honest-counts";
import { requireScratchHome } from "./scratch-home";

const RATE = 16_000;
const WINDOW_SEC = 60;
const WINDOW_STEPS = WINDOW_SEC / SHAPE_STEP_SEC;
const DECODERS = 6;
/** A hole of the source moves a piece back, and nothing moves it forward by more than this. */
const REACH_SEC = { back: 120, forward: 5 };
const MIN_PIECE_SEC = 20;
const GAP_SEC = 1;
const STEP_SEC = 0.5;

const { values: args, positionals } = parseArgs({
    allowPositionals: true,
    options: { cache: { type: "string" }, json: { type: "boolean", default: false } },
});

requireScratchHome();

const minuteSchema = z.object({
    source: z.enum(AUDIO_SOURCES),
    file: z.string(),
    stampSec: z.number(),
    durationSec: z.number(),
    /** Where the source's sound says that it starts; absent when no place is clear. */
    trueSec: z.number().optional(),
});
type Minute = z.infer<typeof minuteSchema>;

interface RecordingRow {
    meeting: string;
    copies: number;
    gaps: number;
    minutes: number;
    unclear: number;
    steps: Array<{ source: string; atSec: number; bySec: number }>;
    savedError: number;
    newError: number;
    /** `newError` of each track. */
    tracks: Partial<Record<AudioRow["source"], number>>;
    linesOff: { half: number; two: number };
    /** Clear minutes that the new clock gives no place. */
    unplaced: number;
    clock?: SoundClock;
}

async function shapeOf(path: string, window: { fromSec: number; toSec: number; channel?: 0 | 1 }): Promise<SoundShape> {
    return soundShape(await toFloat32AudioWindow(path, window), RATE);
}

/** The source's channel of a seat as one shape. */
async function sourceShape(source: NonNullable<SoundInputs["source"]>, channel: 0 | 1) {
    const items = Array.from({ length: Math.ceil(source.durationSec / WINDOW_SEC) }, (_, index) => index);
    const parts = await concurrentMap({
        items,
        concurrency: DECODERS,
        fn: (index) => shapeOf(source.path, { fromSec: index * WINDOW_SEC, toSec: (index + 1) * WINDOW_SEC, channel }),
        onError: (index, error) => out.log.warn(`minute ${index} of the source does not decode: ${String(error)}`),
    });
    const joined = joinShapes({
        parts: items.map((index) => parts.get(index)),
        fromStep: 0,
        steps: items.length * WINDOW_STEPS,
        windowSteps: WINDOW_STEPS,
    });
    return { joined, failed: items.length - parts.size };
}

async function minutesOf(inputs: SoundInputs, source: NonNullable<SoundInputs["source"]>) {
    const micChannel = source.layout === "right-mic" ? 1 : 0;
    const mic = await sourceShape(source, micChannel);
    const system = await sourceShape(source, micChannel === 0 ? 1 : 0);
    const heard = { mic: mic.joined, system: system.joined };
    const rows = inputs.rows.filter((row) => row.durationMs > 0);
    const unplacedMinute = (row: AudioRow): Minute => ({
        source: row.source,
        file: row.file,
        stampSec: (audioRowZeroMs(row) - inputs.timelineZeroMs) / 1000,
        durationSec: Math.min(WINDOW_SEC, row.durationMs / 1000),
    });
    const found = await concurrentMap({
        items: rows,
        concurrency: DECODERS,
        fn: async (row): Promise<Minute> => {
            const minute = unplacedMinute(row);
            const { stampSec, durationSec } = minute;

            if (durationSec < MIN_PIECE_SEC) {
                return minute;
            }

            const at = findShape({
                piece: await shapeOf(join(inputs.folder, row.file), { fromSec: 0, toSec: durationSec }),
                reference: heard[row.source],
                fromStep: Math.round((stampSec - REACH_SEC.back) / SHAPE_STEP_SEC),
                toStep: Math.round((stampSec + REACH_SEC.forward) / SHAPE_STEP_SEC),
            });
            return at === undefined ? minute : { ...minute, trueSec: at * SHAPE_STEP_SEC };
        },
        onError: (row, error) => out.log.warn(`${row.file} does not decode: ${String(error)}`),
    });
    const minutes = everyRow(rows, found, unplacedMinute).sort((a, b) => a.stampSec - b.stampSec);
    return { value: minutes, failed: rows.length - found.size + mic.failed + system.failed };
}

/** `minutesOf`, from the cache when a run before this one saved it. */
async function savedMinutes(id: string, inputs: SoundInputs, source: NonNullable<SoundInputs["source"]>) {
    return cachedMeasure({
        cache: args.cache && join(args.cache, `${id}.json`),
        files: [source.path, ...inputs.rows.map((row) => join(inputs.folder, row.file))],
        inputs: { source, rows: inputs.rows, timelineZeroMs: inputs.timelineZeroMs },
        schema: z.array(minuteSchema),
        measure: () => minutesOf(inputs, source),
    });
}

function gapsOf(rows: readonly AudioRow[]): number {
    const mic = rows.filter((row) => row.source === "mic").toSorted((a, b) => audioRowZeroMs(a) - audioRowZeroMs(b));
    return mic.filter((row, index) => {
        const before = mic[index - 1];
        return before && audioRowZeroMs(row) - audioRowZeroMs(before) - before.durationMs > GAP_SEC * 1000;
    }).length;
}

function stepsOf(minutes: readonly Minute[]): RecordingRow["steps"] {
    return (["mic", "system"] as const).flatMap((source) => {
        const clear = minutes.flatMap((minute) =>
            minute.source === source && minute.trueSec !== undefined
                ? [{ atSec: minute.stampSec, correction: minute.trueSec - minute.stampSec }]
                : []
        );
        return clear.flatMap((one, index) => {
            const bySec = one.correction - (clear[index - 1]?.correction ?? one.correction);
            return Math.abs(bySec) > STEP_SEC ? [{ source, atSec: one.atSec, bySec }] : [];
        });
    });
}

/** The part of a minute that a clock places, and how far from the reference it puts it. */
function errorsOf(inputs: SoundInputs, clock: SoundClock | undefined, minutes: readonly Minute[]) {
    const { clock: _saved, ...rest } = inputs;
    const placed = new Map<string, SoundPiece[]>();

    for (const track of meetingSound({ ...rest, ...(clock ? { clock } : {}) }).tracks) {
        for (const piece of track.from.kind === "recorder" ? track.pieces : []) {
            placed.set(piece.path, [...(placed.get(piece.path) ?? []), piece]);
        }
    }

    return minutes.flatMap((minute) => {
        if (minute.trueSec === undefined) {
            return [];
        }

        const pieces = placed.get(join(inputs.folder, minute.file)) ?? [];
        // A minute that a step cuts matched with its larger part.
        const errorSec = largerPieceError(pieces, { trueSec: minute.trueSec, durationSec: minute.durationSec });
        return [{ minute, errorSec }];
    });
}

function largest(errors: ReturnType<typeof errorsOf>): number {
    return errors.reduce((most, { errorSec }) => Math.max(most, Math.abs(errorSec ?? 0)), 0);
}

async function measure(record: MeetingRecord, copies: number): Promise<RecordingRow | undefined> {
    const opened = OpenedMeeting.of(new MeetingStore(), record);
    const inputs = await readSoundInputs(opened);

    if (!inputs.source || inputs.rows.length === 0 || !Number.isFinite(inputs.source.durationSec)) {
        return undefined;
    }

    const minutes = await savedMinutes(record.id, inputs, inputs.source);
    const measured = await measureSoundClock(inputs);
    const clock = measured?.clock ?? inputs.clock;
    const saved = errorsOf(inputs, inputs.clock, minutes);
    const renewed = errorsOf(inputs, clock, minutes);
    const lines = new TranscriptLines((await opened.meeting()).transcript);
    const linesOff = { half: 0, two: 0 };

    for (const index of lines.entries.keys()) {
        const span = lines.span(index);
        const hit =
            span &&
            saved.find(({ minute, errorSec }) => {
                const fromSec = minute.trueSec! + (errorSec ?? 0);
                return (
                    minute.source === "mic" && fromSec <= span.fromSec && span.fromSec < fromSec + minute.durationSec
                );
            });
        linesOff.half += Math.abs(hit?.errorSec ?? 0) > 0.5 ? 1 : 0;
        linesOff.two += Math.abs(hit?.errorSec ?? 0) > 2 ? 1 : 0;
    }

    return {
        meeting: record.id,
        copies,
        gaps: gapsOf(inputs.rows),
        minutes: minutes.length,
        unclear: minutes.filter((minute) => minute.trueSec === undefined).length,
        steps: stepsOf(minutes),
        savedError: largest(saved),
        newError: largest(renewed),
        tracks: Object.fromEntries(
            [...Map.groupBy(renewed, ({ minute }) => minute.source)].map(([source, errors]) => [
                source,
                largest(errors),
            ])
        ),
        linesOff,
        unplaced: renewed.filter(({ errorSec }) => errorSec === undefined).length,
        ...(clock?.later ? { clock } : {}),
    };
}

if (args.cache) {
    mkdirSync(args.cache, { recursive: true });
}

/** One record per recording: the store can hold a recording under several ids. */
const recordings = new Map<string, MeetingRecord[]>();

for (const record of new MeetingStore().list()) {
    if (positionals.length > 0 && !positionals.includes(record.id)) {
        continue;
    }

    const sound = Object.values(record.audio?.sources ?? {})[0];

    if (sound) {
        recordings.set(sound.sha256, [...(recordings.get(sound.sha256) ?? []), record]);
    }
}

const rows: RecordingRow[] = [];

for (const [record, ...copies] of recordings.values()) {
    const row = await measure(record!, copies.length);

    if (row) {
        rows.push(row);
        out.log.info(
            `${rows.length}: ${row.meeting.slice(0, 16)} ${row.savedError.toFixed(2)} s, then ${row.newError.toFixed(2)} s`
        );
    }
}

if (args.json) {
    out.result(rows);
} else {
    out.print(
        formatTable(
            rows.map((row) => [
                row.meeting.slice(0, 16),
                String(row.copies),
                String(row.gaps),
                `${row.minutes - row.unclear}/${row.minutes}`,
                row.steps
                    .map((step) => `${step.source} ${step.atSec.toFixed(0)}: ${step.bySec.toFixed(2)}`)
                    .join(", ") || "none",
                row.savedError.toFixed(2),
                row.newError.toFixed(2),
                `${row.linesOff.half} / ${row.linesOff.two}`,
            ]),
            ["recording", "copies", "gaps", "clear", "steps (s)", "error saved", "error new", "lines >0.5 / >2 s"]
        )
    );
}
