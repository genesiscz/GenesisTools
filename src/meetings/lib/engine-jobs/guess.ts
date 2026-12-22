import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import type { MeetingItem, MeetingRecord, MeetingStore } from "@genesiscz/utils/meetings/record";
import { z } from "zod";
import { resolveMode } from "../engine/modes/resolve";
import { StaleSuggestionError } from "../suggest";
import { type RunSuggestOptions, runSuggest } from "../suggest-run";
import { ENGINE_STEP_ORDER, type EngineStep } from "./job";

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
    z.object({ kind: z.literal("note"), text: z.string() }),
    z.object({ kind: z.literal("result"), result: resultSchema }),
    z.object({ kind: z.literal("error"), text: z.string() }),
]);
export type GuessEvent = z.output<typeof guessEventSchema>;
export type GuessResult = z.output<typeof resultSchema>;

/** What a meeting lacks for a full run, and what that costs. The run goes on without it. */
export function missingNotes(record: Pick<MeetingRecord, "project" | "seats">): string[] {
    if (!record.project) {
        return ["The meeting has no project, so no saved voice and only the global dictionary was used."];
    }

    return record.seats ? [] : ["No people are seated, so the names come from who may be in the call."];
}

/** What the engine could not hear. Without this the job ends as done, and nobody sees why the lines have no names. */
export function unheardNotes(sounds: NonNullable<Awaited<ReturnType<typeof runSuggest>>["unheard"]>): string[] {
    const notes = sounds.map(({ side, reason }) => {
        const where = side === "mic" ? "at the microphone" : side === "call" ? "on the call" : "in the recording";
        const why = reason === "deadline" ? "it took too long" : reason;
        return `The voices ${where} were not heard (${why}), so the names there come without the sound.`;
    });
    return [...new Set(notes)];
}

function counts(fresh: readonly MeetingItem[]): { guesses: number; questions: number } {
    const questions = fresh.filter((item) => item.kind === "question").length;
    return { guesses: fresh.length - questions, questions };
}

/**
 * The run after a recording: `suggest` with every rule, in the mode saved for the meeting or its project, else
 * `automatic` (the row `finish` has, because nobody chose the older `legacy` default for a run nobody started). It
 * writes suggested items and applies none. No actor: nobody is asked and no window opens. An edit that lands while it
 * plans always wins; after the attempts of one `runSuggest` it tries once more, then the run fails.
 */
export async function runGuess(options: {
    store: MeetingStore;
    meeting: string;
    signal: AbortSignal;
    tell: (event: GuessEvent) => void;
    suggest?: (options: RunSuggestOptions) => ReturnType<typeof runSuggest>;
}): Promise<GuessResult> {
    const { store, tell, signal } = options;
    const record = store.read(options.meeting);

    if (!record) {
        throw new Error("The meeting no longer exists.");
    }

    const { mode } = resolveMode({ command: "finish", record, config: await new MeetingsConfigStore().read() });
    const notes = missingNotes(record);

    for (const text of notes) {
        tell({ kind: "note", text });
    }

    let step: EngineStep | undefined;
    const attempt = () =>
        (options.suggest ?? runSuggest)({
            store,
            record: store.read(record.id) ?? record,
            mode,
            rules: ["speakers", "evidence", "terms"],
            signal,
            onStep: (next) => {
                if (next !== step) {
                    step = next;
                    tell({ kind: "step", step: next });
                }
            },
            onProgress: (done, total) => tell({ kind: "lines", done, total }),
        });
    let run: Awaited<ReturnType<typeof runSuggest>>;

    try {
        run = await attempt();
    } catch (error) {
        if (!(error instanceof StaleSuggestionError)) {
            throw error;
        }

        tell({ kind: "note", text: "Someone edited the meeting during the run. The engine tries once more." });
        step = undefined;

        try {
            run = await attempt();
        } catch (second) {
            throw second instanceof StaleSuggestionError
                ? new Error("The meeting changed again while the engine worked, so it wrote nothing.", {
                      cause: second,
                  })
                : second;
        }
    }

    for (const text of run.warnings) {
        tell({ kind: "note", text });
    }

    const { witness = "off", calls = [] } = run.words ?? {};
    return {
        ...counts(run.fresh),
        mode: run.mode.mode,
        words: witness,
        calls: [...calls],
        notes: [...notes, ...unheardNotes(run.unheard ?? [])],
    };
}
