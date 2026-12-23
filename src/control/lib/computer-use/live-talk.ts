import { untilAborted } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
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

/** `Scene`: what was in front when a sentence began. Only the host reads it. */
export interface TalkHost<Scene = unknown> {
    /** A model that writes a list can plan before the sentence is final. */
    plansAhead: boolean;
    /** The user began to speak: time to look which app is in front. */
    wake?(): Scene;
    /** `scene`: from the `wake` of this sentence, which can have waited while the user went to another app. */
    drive(goal: string, earlier: string[], signal: AbortSignal, hooks: DriveHooks, scene?: Scene): Promise<TalkResult>;
    /** False when the run under way takes no new words. */
    steer(words: string): boolean;
    onStatus(status: TalkStatus): void;
}

interface Run<Scene> {
    goal: string;
    scene?: Scene;
    stop: AbortController;
    /** The sentence is final, so its steps may run. */
    cleared: boolean;
    clear(): void;
}

const log = logger.child({ component: "control:talk" });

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

/** What ties a new action to the one before. "a" is "and" in Czech, and an article in "scroll down a bit". */
const joint =
    /^[\s,.;]*(?:(?:and then|and|then|a pak|a potom|a(?! (?:bit|little|lot|few|page|half|couple|touch)(?!\p{L}))|pak|potom)(?!\p{L}))?[\s,]*/iu;
/** Words that say more about the command before, or take it back. */
const goesOn =
    /^(?:until|till|to|so|more|further|again|slowly|quickly|by|for|no|not|wait|sorry|actually|dokud|az|nez|tak|vic|jeste|znovu|pomalu|rychle|o|na|k|do|ne|pockej|vlastne)(?!\p{L})/u;
const action =
    /^(?:click|press|tap|type|write|open|choose|select|scroll|klikni|klepni|stiskni|zm[aá][cč]kni|napi[sš]|otev[rř]i|vyber|zvol|sje[dď]|vyje[dď])(?!\p{L})/iu;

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

/** The sentence without the command that ran at the pause, so that no run does it a second time. */
function unrun(words: string, ran: string) {
    const said = [...words.matchAll(/[\p{L}\p{M}\p{N}]+/gu)];
    const done = bare(ran).split(" ");
    const last = said[done.length - 1];
    if (!last || !done.every((word, index) => foldText(said[index][0]) === word)) {
        return words;
    }
    const rest = words.slice(last.index + last[0].length);
    const left = rest.replace(joint, "");
    const isTied = /\p{L}/u.test(joint.exec(rest)?.[0] ?? "");
    // "Scroll down until you see the total" stays whole: what follows is no action of its own.
    const isNew = isTied
        ? bare(left) !== "" && !goesOn.test(foldText(left))
        : action.test(left) || plainStep(meant(left));
    return isNew ? left : words;
}

/** A longer sentence that another language hears as a command is a chance, and not what was said. */
const SHORT = 4;

/** The words to act on. The language that is surest can be the wrong one: "click Save" is "kolik safe" to a Czech ear. */
export function reading(text: string, others: readonly string[] = []): string {
    const words = meant(text);
    if (plainStep(words) || isStop(words) || count(words) > SHORT) {
        return words;
    }
    const short = others.map(meant).filter((other) => count(other) <= SHORT);
    // A stop word that only another language hears must not steer the run or wait behind it.
    return short.find(isStop) ?? short.find(plainStep) ?? words;
}

/**
 * Turns live speech into runs. Three things start before the sentence is final: the look at the window, the plan of
 * the model, and a command that only moves the view. Everything else waits for the final words.
 */
export class Talk<Scene = unknown> {
    private run?: Run<Scene>;
    private over: Promise<void> = Promise.resolve();
    private awake = false;
    private scene?: Scene;
    /** A command that ran before its final text came. */
    private early?: { step: InstantStep; words: string };
    /** Sentences that wait for the end of the run under way, oldest first. */
    private waiting: Array<{ words: string; scene?: Scene }> = [];
    private readonly earlier: string[] = [];

    constructor(private readonly host: TalkHost<Scene>) {}

    /** The user began to speak: what is in front now is what this sentence is about. */
    begin() {
        this.awake = true;
        this.scene = this.host.wake?.();
    }

    /** The words so far. They may still change. */
    partial(text: string) {
        const words = text.trim();
        if (!words) {
            return;
        }
        // For a recognizer that says nothing of the start.
        if (!this.awake) {
            this.begin();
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
                this.early = { step, words };
                this.start(words).clear();
            }
        } else if (this.host.plansAhead && count(words) >= DRAFT_WORDS && !isStop(words)) {
            this.host.onStatus({ kind: "draft", goal: words });
            this.start(words);
        }
    }

    /** The words of one sentence, for good. */
    final(text: string, others?: readonly string[]) {
        const heard = reading(text, others);
        // Without words so far the scene is still the one of the sentence before.
        if (!this.awake && bare(heard)) {
            this.begin();
        }
        const early = this.early;
        this.early = undefined;
        this.awake = false;
        if (early !== undefined && Bun.deepEquals(early.step, plainStep(heard))) {
            return;
        }
        const words = early ? unrun(heard, early.words) : heard;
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
        this.waiting = [];
        if (this.run?.cleared) {
            this.host.onStatus({ kind: "stop", goal: this.run.goal });
        }
        this.drop();
    }

    /** Resolves when nothing runs and nothing waits. */
    async idle() {
        // The speech is over, so a draft that waits for its final words would wait for ever.
        if (this.run && !this.run.cleared) {
            this.drop();
        }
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
            this.waiting.push({ words, scene: this.scene });
            this.host.onStatus({ kind: "next", goal: words });
        }
    }

    private drop() {
        this.run?.stop.abort();
        this.run = undefined;
    }

    private start(goal: string, scene = this.scene): Run<Scene> {
        const before = this.over;
        const stop = new AbortController();
        const { promise: cleared, resolve } = Promise.withResolvers<void>();
        const earlier = [...this.earlier];
        const run: Run<Scene> = {
            goal,
            scene,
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

    private async play(run: Run<Scene>, earlier: string[], cleared: Promise<void>) {
        const { goal, stop, scene } = run;
        const { signal } = stop;
        let result: TalkResult;
        try {
            signal.throwIfAborted();
            const hooks: DriveHooks = {
                cleared,
                onProgress: (progress) => {
                    if (progress.kind === "step") {
                        this.host.onStatus(progress);
                    }
                },
            };
            result = await this.host.drive(goal, earlier, signal, hooks, scene);
        } catch (error) {
            log.debug({ error }, "a run failed");
            result = { ok: false, error: error instanceof Error ? error.message : "The run failed" };
        }
        try {
            // A draft that failed has nothing to say until the sentence is final.
            await untilAborted(cleared, signal);
        } catch (error) {
            log.debug({ error, result: result.error }, "a draft was dropped before its sentence was final");
            return;
        }
        // A stop and a new sentence can come in while this run resumes. The slot and the queue are theirs then.
        const owns = this.run === run;
        if (owns) {
            this.run = undefined;
        }
        this.host.onStatus({ kind: "end", goal, result });
        if (!owns) {
            return;
        }
        const next = this.waiting.shift();
        if (next !== undefined) {
            this.start(next.words, next.scene).clear();
        }
    }
}
