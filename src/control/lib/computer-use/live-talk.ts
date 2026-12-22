import { untilAborted } from "@genesiscz/utils/async";
import type { DriveHooks } from "./live-contract";
import { type InstantStep, isGlance, readInstant } from "./live-instant";
import { foldText, isStop } from "./live-risk";

export interface TalkResult {
    ok: boolean;
    answer?: string;
    error?: string;
    /** The step that waits for a yes. */
    needs?: string;
}

/** What the voice window and the terminal show. */
export type TalkStatus =
    /** The plan is written while the user still speaks. */
    | { kind: "draft"; goal: string }
    | { kind: "start"; goal: string }
    | { kind: "step"; step: string }
    /** New words went into the run under way. */
    | { kind: "steer"; words: string }
    /** The words wait for the end of the run under way, because it takes none. */
    | { kind: "next"; goal: string }
    | { kind: "stop"; goal: string }
    | { kind: "end"; goal: string; result: TalkResult };

export interface TalkHost {
    /** A model that writes a list can plan before the sentence is final. */
    plansAhead: boolean;
    /** The user began to speak: time to look which app is in front. */
    wake?(): void;
    drive(goal: string, earlier: string[], signal: AbortSignal, hooks: DriveHooks): Promise<TalkResult>;
    /** False when the run under way takes no new words. */
    steer(words: string): boolean;
    onStatus(status: TalkStatus): void;
}

interface Run {
    goal: string;
    stop: AbortController;
    /** The sentence is final, so its steps may run. */
    cleared: boolean;
    clear(): void;
}

const EARLIER = 4;
/** Fewer words are a name or the start of a sentence, and not worth a plan. */
const DRAFT_WORDS = 3;

/** What the recognizers of macOS write for spoken commands. Each left side is no command by itself. */
const misheard: Array<[RegExp, string]> = [
    [/^sjet (?=dolů|níž)/iu, "sjeď "],
    [/^vyjet (?=nahoru|výš)/iu, "vyjeď "],
    [/^(?:jediná|jedí na|je) (?=(?:začátek|konec)\W*$)/iu, "jdi na "],
    [/^vyplní (?=\p{L})/iu, "vyplň "],
    [/^cl (?=\p{L})/iu, "click "],
    [/^export is (?=\p{L}+\W*$)/iu, "export as "],
];
const correction = /^(.+?)[\s,.]+(?:no|wait|sorry|ne|vlastně|pardon)[\s,.]+(.+)$/iu;

const bare = (text: string) =>
    foldText(text)
        .replace(/[^\p{L}\p{N}]+/gu, " ")
        .trim();

const count = (text: string) => bare(text).split(" ").length;

/** A command that needs no model. A menu item is left out: every short phrase could be one. */
function plainStep(words: string): InstantStep | undefined {
    const step = readInstant(words, { apps: [] });
    return step?.op === "menu" ? undefined : step;
}

/** The command in the words that were heard: known mistakes put right, and "scroll down, no, scroll up" is "scroll up". */
export function meant(heard: string): string {
    const words = misheard.reduce((text, [form, right]) => text.replace(form, right), heard.trim());
    const [, before, after] = correction.exec(words) ?? [];
    return before && plainStep(meant(before)) && plainStep(meant(after)) ? meant(after) : words;
}

/** A longer sentence that another language hears as a command is a chance, and not what was said. */
const SHORT = 4;

/** The words to act on. The language that is surest can be the wrong one: "click Save" is "kolik safe" to a Czech ear. */
export function reading(text: string, others: readonly string[] = []): string {
    const words = meant(text);
    if (plainStep(words) || isStop(words) || count(words) > SHORT) {
        return words;
    }
    return others.map(meant).find((other) => count(other) <= SHORT && plainStep(other)) ?? words;
}

/**
 * Turns live speech into runs. Three things start before the sentence is final: the look at the window, the plan of
 * the model, and a command that only moves the view. Everything else waits for the final words.
 */
export class Talk {
    private run?: Run;
    private over: Promise<void> = Promise.resolve();
    private awake = false;
    /** A command that ran before its final text came. */
    private early?: InstantStep;
    private next?: string;
    private readonly earlier: string[] = [];

    constructor(private readonly host: TalkHost) {}

    /** The words so far. They may still change. */
    partial(text: string) {
        const words = text.trim();
        if (!words) {
            return;
        }
        if (!this.awake) {
            this.awake = true;
            this.host.wake?.();
        }
        if (this.run?.cleared) {
            if (isStop(words)) {
                this.stop();
            }
        } else if (this.run && count(words) > count(this.run.goal)) {
            this.drop();
        }
    }

    /** A short silence after these words. They may be the whole sentence. `others`: as other languages hear them. */
    pause(text: string, others?: readonly string[]) {
        this.partial(text);
        const words = reading(text, others);
        if (this.run?.cleared || (this.run && bare(this.run.goal) === bare(words))) {
            return;
        }
        this.drop();
        const step = plainStep(words);
        if (step) {
            if (isGlance(step)) {
                this.early = step;
                this.start(words).clear();
            }
        } else if (this.host.plansAhead && count(words) >= DRAFT_WORDS && !isStop(words)) {
            this.host.onStatus({ kind: "draft", goal: words });
            this.start(words);
        }
    }

    /** The words of one sentence, for good. */
    final(text: string, others?: readonly string[]) {
        const words = reading(text, others);
        const early = this.early;
        this.early = undefined;
        this.awake = false;
        if (early !== undefined && Bun.deepEquals(early, plainStep(words))) {
            return;
        }
        if (this.run?.cleared) {
            this.interrupt(words);
            return;
        }
        if (this.run && bare(this.run.goal) === bare(words)) {
            this.run.clear();
            return;
        }
        this.drop();
        if (bare(words) && !isStop(words)) {
            this.start(words).clear();
        }
    }

    /** Ends the run under way and forgets what waits. */
    stop() {
        this.next = undefined;
        if (this.run?.cleared) {
            this.host.onStatus({ kind: "stop", goal: this.run.goal });
        }
        this.drop();
    }

    /** Resolves when nothing runs and nothing waits. */
    async idle() {
        while (this.run) {
            await this.over;
        }
    }

    async close() {
        this.stop();
        await this.over;
    }

    private interrupt(words: string) {
        if (!bare(words)) {
            return;
        }
        if (isStop(words)) {
            this.stop();
        } else if (this.host.steer(words)) {
            this.host.onStatus({ kind: "steer", words });
        } else {
            this.next = words;
            this.host.onStatus({ kind: "next", goal: words });
        }
    }

    private drop() {
        this.run?.stop.abort();
        this.run = undefined;
    }

    private start(goal: string): Run {
        const before = this.over;
        const stop = new AbortController();
        const { promise: cleared, resolve } = Promise.withResolvers<void>();
        const earlier = [...this.earlier];
        const run: Run = {
            goal,
            stop,
            cleared: false,
            clear: () => {
                run.cleared = true;
                this.earlier.push(goal);
                this.earlier.splice(0, this.earlier.length - EARLIER);
                this.host.onStatus({ kind: "start", goal });
                resolve();
            },
        };
        this.run = run;
        this.over = before.then(() => this.play(run, earlier, cleared));
        return run;
    }

    private async play(run: Run, earlier: string[], cleared: Promise<void>) {
        const { goal, stop } = run;
        const { signal } = stop;
        let result: TalkResult;
        try {
            signal.throwIfAborted();
            result = await this.host.drive(goal, earlier, signal, {
                cleared,
                onProgress: (progress) => {
                    if (progress.kind === "step") {
                        this.host.onStatus(progress);
                    }
                },
            });
        } catch (error) {
            result = { ok: false, error: error instanceof Error ? error.message : "The run failed" };
        }
        try {
            // A draft that failed has nothing to say until the sentence is final.
            await untilAborted(cleared, signal);
        } catch {
            return;
        }
        this.run = undefined;
        this.host.onStatus({ kind: "end", goal, result });
        const next = this.next;
        this.next = undefined;
        if (next !== undefined) {
            this.start(next).clear();
        }
    }
}
