import { join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import type { MeetingItem, MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { formatClock } from "@genesiscz/utils/transcribe/clock";
import { z } from "zod";
import { ANSWER_LOG_FILE, roundRunning } from "../answer-log";
import { askWithVoices } from "../assign";
import { KeptDetections, NOT_HEARD } from "../engine/diarization/KeptDetections";
import { OWNER_NOT_ALONE } from "../engine/evidence/SharedMicrophone";
import { isNotCompared, notCompared, unheardReason } from "../engine/input/RecordingInputs";
import { MeetingEngine } from "../engine/MeetingEngine";
import { resolveMode } from "../engine/modes/resolve";
import { type OwnRecordingDone, type OwnRecordingStep, prepareOwnRecording } from "../own-recording/after-recording";
import { StaleSuggestionError } from "../suggest";
import { type RunSuggestOptions, runSuggest } from "../suggest-run";
import {
    AUTOMATIC_TRIGGERS,
    ENGINE_STEP_ORDER,
    type EngineJobTrigger,
    type EngineStep,
    KEPT_VOICES_TRIGGERS,
} from "./job";
import { windowIsOpen } from "./open-window";
import { requestForNamedVoices } from "./request";
import { resolveEngineRun } from "./setting";

const resultSchema = z.object({
    guesses: z.number(),
    questions: z.number(),
    mode: z.string(),
    words: z.string(),
    calls: z.array(z.string()),
    notes: z.array(z.string()),
});

/** What the run tells its owner while it works, one JSON line each when it runs in its own process. */
export const guessEventSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("step"), step: z.enum(ENGINE_STEP_ORDER) }),
    z.object({ kind: z.literal("lines"), done: z.number(), total: z.number() }),
    /** Seconds of speech of our own recording that are written down. */
    z.object({ kind: z.literal("words"), done: z.number(), total: z.number() }),
    z.object({ kind: z.literal("note"), text: z.string() }),
    z.object({ kind: z.literal("result"), result: resultSchema }),
    z.object({ kind: z.literal("error"), text: z.string() }),
]);
export type GuessEvent = z.output<typeof guessEventSchema>;
export type GuessResult = z.output<typeof resultSchema>;

/** What a meeting lacks for a full run, and what that costs. The run goes on without it. */
export function missingNotes(record: Pick<MeetingRecord, "project" | "seats">): string[] {
    if (!record.project) {
        return ["The meeting has no project, so its terms come from the global dictionary alone."];
    }

    return record.seats ? [] : ["No people are seated, so the names come from who may be in the call."];
}

/** What the engine could not hear. Without this the job ends as done, and nobody sees why the lines have no names. */
export function unheardNotes(sounds: NonNullable<Awaited<ReturnType<typeof runSuggest>>["unheard"]>): string[] {
    const notes = sounds.map(({ side, reason, fromSec }) => {
        const part = side === "mic" ? "at the microphone" : side === "call" ? "on the call" : "in the recording";
        const where = fromSec === undefined ? part : `${part} after ${formatClock(fromSec)}`;
        const why = reason === "deadline" ? "it took too long" : reason;
        return `The voices ${where} were not heard (${why}), so the names there come without the sound.`;
    });
    return [...new Set(notes)];
}

/**
 * What the run lost of the sound, in the result and not only in the job's log: the voices nobody heard, then every other
 * reason why the voices were not compared, and seats that the sound proves wrong. A sound that was not heard is in the
 * warnings too, and is said once.
 */
function soundNotes(run: Pick<Awaited<ReturnType<typeof runSuggest>>, "warnings" | "unheard">): string[] {
    const unheard = run.unheard ?? [];
    const said = new Set(unheard.map((sound) => notCompared(unheardReason(sound))));
    const told = (text: string) => text === OWNER_NOT_ALONE || (isNotCompared(text) && !said.has(text));
    return [...unheardNotes(unheard), ...run.warnings.filter(told)];
}

const count = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** What the run did with the voices, when no project said whose saved voices to compare. */
export function voiceNote(
    record: Pick<MeetingRecord, "project">,
    voices: Awaited<ReturnType<typeof runSuggest>>["voices"]
): string | undefined {
    if (!voices?.saved) {
        return record.project ? undefined : "No voice was compared with a saved voice.";
    }

    const compared =
        voices.saved === "listed"
            ? "The voices were compared with the saved voices of the people seen in the call."
            : "Nothing says who was in the call, so each voice was compared with every saved voice.";
    const people = count(voices.people, "person has a guess", "people have a guess");
    return `${compared} ${people}, and ${count(voices.numbers, "voice keeps", "voices keep")} a number.`;
}

/** What two runs added together: the second one also closes items of the first. */
function stillOpen(record: MeetingRecord | undefined, added: readonly MeetingItem[]): MeetingItem[] {
    const ids = new Set(added.map((item) => item.id));
    return (record?.items ?? []).filter((item) => ids.has(item.id) && item.status === "suggested");
}

function counts(fresh: readonly MeetingItem[]): { guesses: number; questions: number } {
    const questions = fresh.filter((item) => item.kind === "question").length;
    return { guesses: fresh.length - questions, questions };
}

/** Why a run on the kept voices compared nothing, and what makes the next one work. */
export function notKeptNote(meeting: string): string {
    return `The voices of this recording are not saved, so nothing was compared and no guess changed. A full run hears them once: ${toolCommand("meetings jobs start", meeting)}`;
}

/** Questions the run would have changed or closed, and left alone because somebody may be answering them. */
export function heldNote(held: number): string {
    return held === 1
        ? "1 open question stayed as it was, because you may be looking at it."
        : `${held} open questions stayed as they were, because you may be looking at them.`;
}

/**
 * The run after a recording: `suggest` with every rule, in the mode saved for the meeting or its project, else
 * `automatic` (the row `finish` has, because nobody chose the older `legacy` default for a run nobody started). It
 * writes suggested items and applies none. No actor: nobody is asked and no window opens. An edit that lands while it
 * plans always wins; after the attempts of one `runSuggest` it tries once more, then the run fails. When a time limit
 * stopped the analysis of the sound, it listens once more too.
 *
 * Before all of that it writes down a recording that no source gave a transcript of (`prepareOwnRecording`). A run that
 * nobody asked for by name ends there when the guesses after a recording are off.
 *
 * The run after answers (ADR 0119) and the one for a changed voice (ADR 0123) do less, because they must cost nothing: only
 * the rules about speakers, from the
 * voices an earlier run kept, with no model. Without kept voices it changes nothing and says so. An automatic run also
 * leaves the open questions alone while a Meetings window or a listen round may show them.
 */
export async function runGuess(options: {
    store: MeetingStore;
    meeting: string;
    trigger?: EngineJobTrigger;
    /** Whether a Meetings window is open, asked at the moment of the write. */
    windowOpen?: () => boolean;
    signal: AbortSignal;
    tell: (event: GuessEvent) => void;
    suggest?: (options: RunSuggestOptions) => ReturnType<typeof runSuggest>;
    own?: (options: OwnRecordingStep) => Promise<OwnRecordingDone>;
}): Promise<GuessResult> {
    const { store, tell, signal, trigger = "recording-end" } = options;
    const found = store.read(options.meeting);

    if (!found) {
        throw new Error("The meeting no longer exists.");
    }

    const config = await new MeetingsConfigStore().read();
    const keptVoicesOnly = KEPT_VOICES_TRIGGERS.has(trigger);
    const own: OwnRecordingDone = keptVoicesOnly
        ? { lines: true, notes: [] }
        : await (options.own ?? prepareOwnRecording)({
              store,
              record: found,
              config,
              signal,
              onProgress: (done, total) => tell({ kind: "words", done, total }),
          });

    for (const text of own.notes) {
        tell({ kind: "note", text });
    }

    const record = store.read(found.id) ?? found;
    // The transcription takes minutes, and somebody can change a setting meanwhile.
    const current = keptVoicesOnly ? config : await new MeetingsConfigStore().read();
    const { mode } = resolveMode({ command: "finish", record, config: current });

    if (
        keptVoicesOnly &&
        !(MeetingEngine.named(mode).needsRecording && KeptDetections.of(store.folder(record.id)).exists())
    ) {
        const text = notKeptNote(record.id);
        tell({ kind: "note", text });
        return { guesses: 0, questions: 0, mode, words: "off", calls: [], notes: [text] };
    }

    const guesses =
        !AUTOMATIC_TRIGGERS.has(trigger) ||
        resolveEngineRun({ record, config: current }).afterRecording.value !== "off";

    // A run on kept voices answers to its own setting, so only the run after a recording ends for this one.
    if ((!guesses && !keptVoicesOnly) || (own.notes.length > 0 && !own.lines)) {
        return { guesses: 0, questions: 0, mode, words: "off", calls: [], notes: own.notes };
    }

    const notes = keptVoicesOnly ? [] : [...own.notes, ...missingNotes(record)];
    const answerLog = join(store.folder(record.id), ANSWER_LOG_FILE);
    const windowOpen = options.windowOpen ?? windowIsOpen;
    const questionsInUse = () => windowOpen() || roundRunning(answerLog);

    for (const text of notes.slice(own.notes.length)) {
        tell({ kind: "note", text });
    }

    let step: EngineStep | undefined;
    const attempt = () =>
        (options.suggest ?? runSuggest)({
            store,
            record: store.read(record.id) ?? record,
            // No mode: every attempt reads the saved one, so an edit of the mode during the run counts.
            command: "finish",
            rules: keptVoicesOnly ? ["speakers", "evidence"] : ["speakers", "evidence", "terms"],
            ...(keptVoicesOnly ? { keptVoicesOnly } : {}),
            ...(AUTOMATIC_TRIGGERS.has(trigger) ? { questionsInUse } : {}),
            signal,
            onStep: (next) => {
                if (next !== step) {
                    step = next;
                    tell({ kind: "step", step: next });
                }
            },
            onProgress: (done, total) => tell({ kind: "lines", done, total }),
        });
    const settled = async () => {
        try {
            return await attempt();
        } catch (error) {
            if (!(error instanceof StaleSuggestionError)) {
                throw error;
            }

            tell({ kind: "note", text: "Someone edited the meeting during the run. The engine tries once more." });
            step = undefined;

            try {
                return await attempt();
            } catch (second) {
                throw second instanceof StaleSuggestionError
                    ? new Error("The meeting changed again while the engine worked, so it wrote nothing.", {
                          cause: second,
                      })
                    : second;
            }
        }
    };
    const first = await settled();
    let run = first;

    if (first.unheard?.some(({ reason }) => reason === "deadline")) {
        // The voices that were found are kept (ADR 0097), so this repeats only the work that was stopped.
        tell({ kind: "note", text: "The sound took too long on a busy Mac. The engine listens once more." });
        step = undefined;
        run = await settled();
    }

    for (const text of run.warnings) {
        tell({ kind: "note", text });
    }

    if (keptVoicesOnly && run.unheard?.some(({ reason }) => reason === NOT_HEARD)) {
        const text = notKeptNote(record.id);
        tell({ kind: "note", text });
        return { guesses: 0, questions: 0, mode: run.mode.mode, words: "off", calls: [], notes: [text] };
    }

    if (trigger === "recording-end" || trigger === "project-set") {
        await requestForNamedVoices(store, record.id);
    }

    if (run.held) {
        const text = heldNote(run.held);
        tell({ kind: "note", text });
        notes.push(text);
    }

    const heard = voiceNote(store.read(record.id) ?? record, run.voices);

    if (heard) {
        tell({ kind: "note", text: heard });
        notes.push(heard);
    }

    if (!keptVoicesOnly) {
        await askWithVoices(store, record.id);
    }

    const { witness = "off", calls = [] } = run.words ?? {};
    return {
        ...counts(run === first ? run.fresh : stillOpen(store.read(record.id), [...first.fresh, ...run.fresh])),
        mode: run.mode.mode,
        words: witness,
        calls: [...new Set([...(first.words?.calls ?? []), ...calls])],
        // First: the window shows two notes, and this one explains why the lines have no names.
        notes: [...soundNotes(run), ...notes],
    };
}
