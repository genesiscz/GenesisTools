import { errorText } from "@app/meetings/lib/recorder-shared";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import type { CallFacts, CallNode } from "@genesiscz/utils/meetings/call-reading";
import type { AudioLevelBlock } from "@genesiscz/utils/screen-recorder/audio-levels";
import { placedNodes } from "../platforms/call-nodes";
import { CallShapeKeeper, LEVEL_BLOCK_MS, LOUD_RMS } from "./call-shape";
import {
    type CallApp,
    CallWindowError,
    type CallWindowPort,
    callApps,
    callFactsOf,
    callWindowIds,
    firstCall,
    NativeCallWindow,
    type WindowTree,
} from "./call-window";
import { appendCallReading, LIFE_SIGN_MS } from "./readings";

const { log } = logger.scoped("meetings-call-window");

/** After this many failed reads in a row, one read in `SLOW_MS`. */
const MAX_FAILURES = 3;
const SLOW_MS = 10_000;
/** How often a recording with no call yet looks for one, and how often all windows of the app are read again. */
const SEARCH_MS = 5_000;
const ALL_WINDOWS_MS = 15_000;
/** A call window that is gone this long is a call that ended: the search starts again. */
const CALL_GONE_MS = 30_000;
/** People on the screen, this long without a mark, and this much sound of the call in it: the mark is not known. */
const UNMARKED_MS = 60_000;
const UNMARKED_SPEECH_MS = 10_000;

const UNREAD = { speaking: null, muted: null, people: null };

export interface CallWindowReaderOptions {
    folder: string;
    /** `sources.recorder.observe.everyMs`. */
    everyMs: number;
    /** `sources.recorder.observe.keepShape`: keep a few masked trees of the call window beside the readings. */
    keepShape: boolean;
    port?: CallWindowPort;
    /** Something the user must hear, once: the missing Accessibility grant. */
    onNote?: (text: string) => void;
    now?: () => number;
}

/** Counts which class names come and go between readings. A new speaker mark is one of the most frequent. */
export class ClassChanges {
    private last?: Set<string>;
    private readonly counts = new Map<string, number>();

    note(windows: readonly CallNode[]): void {
        const classes = new Set(placedNodes(windows).flatMap(({ node }) => node.classes ?? []));

        if (this.last) {
            for (const name of classes.symmetricDifference(this.last)) {
                this.counts.set(name, (this.counts.get(name) ?? 0) + 1);
            }
        }

        this.last = classes;
    }

    top(limit = 20): Array<{ className: string; changes: number }> {
        return [...this.counts]
            .sort((a, b) => b[1] - a[1])
            .slice(0, limit)
            .map(([className, changes]) => ({ className, changes }));
    }
}

/**
 * Reads the call window beside a recording and appends what it shows to `call-readings.jsonl`: a row on each change,
 * and one a minute as a sign of life. It never touches the capture: a failed or late read costs that reading only, and
 * the reason is stored. It only reads: no focus, no click, no write to the call app.
 */
export class CallWindowReader {
    private readonly port: CallWindowPort;
    private readonly now: () => number;
    private readonly everyMs: number;
    private readonly kept: CallShapeKeeper;
    private keptAt: number;
    private timer?: ReturnType<typeof setInterval>;
    /** Changes at a pause and at the stop: an answer that arrives after one is dropped. */
    private run = 0;
    private reading = false;
    private active = false;
    private call?: CallApp;
    /** The platform of the rows: the last call's, so its end is written after the call is gone. */
    private platform?: CallApp["platform"];
    private windowIds?: number[];
    private allWindowsAt = 0;
    private goneSince?: number;
    private failures = 0;
    private nextAt = 0;
    private noted = false;
    private last?: { key: string; at: number };
    private unmarked?: { since: number; speechMs: number; classes: ClassChanges; logged: boolean };

    constructor(private readonly options: CallWindowReaderOptions) {
        this.port = options.port ?? new NativeCallWindow({ pinned: true });
        this.now = options.now ?? Date.now;
        this.everyMs = options.everyMs;
        this.keptAt = this.now();
        this.kept = new CallShapeKeeper({
            folder: options.folder,
            keepShape: options.keepShape,
            startedAt: this.keptAt,
            lookEveryMs: SEARCH_MS,
        });
    }

    start(): void {
        this.active = true;
        this.timer = setInterval(() => void this.tick(), this.everyMs);
        this.timer.unref();
    }

    pause(): void {
        this.active = false;
        this.endRun();
        this.kept.save({ trees: true });
    }

    resume(): void {
        this.active = true;
    }

    stop(): void {
        clearInterval(this.timer);
        this.pause();
        this.port.close();
    }

    /** One 100 ms block of both sides, so what the window shows can be checked against the sound. */
    noteLevels(block: AudioLevelBlock): void {
        this.kept.noteLevels(block);

        if (this.unmarked && block.system !== null && block.system >= LOUD_RMS) {
            this.unmarked.speechMs += LEVEL_BLOCK_MS;
        }
    }

    /** One reading, when it is time for one. A read still running lets this one pass. */
    async tick(): Promise<void> {
        if (!this.active || this.reading || this.now() < this.nextAt) {
            return;
        }

        const run = this.run;
        const at = this.now();
        this.reading = true;

        try {
            const facts = await this.read(at, run);

            if (facts && run === this.run) {
                this.save(at, facts);
            }
        } catch (error) {
            this.failed(error);
            this.windowIds = undefined;

            if (run === this.run) {
                this.kept.noteFailure(error instanceof CallWindowError ? error.code : "unavailable", errorText(error));
                const gone = error instanceof CallWindowError && error.code === "no-process";
                this.save(at, { ...UNREAD, reason: gone ? "no-window" : "read-failed" });
            }
        } finally {
            this.reading = false;
            this.kept.noteReader(this.port);

            if (run === this.run && at - this.keptAt >= LIFE_SIGN_MS) {
                this.keptAt = at;
                this.kept.save({ trees: false });
            }
        }
    }

    private async read(at: number, run: number): Promise<CallFacts | undefined> {
        if (!this.call) {
            const inputs = await this.port.inputs();
            this.call = await firstCall(this.port, callApps(inputs));

            if (!this.call) {
                this.kept.noteLook(inputs, at);
                this.failures = 0;
                this.nextAt = at + SEARCH_MS;
                return undefined;
            }

            log.info({ platform: this.call.platform, bundleId: this.call.bundleId }, "reading the call window");
        }

        const { observer, pid, platform } = this.call;
        const all = !this.windowIds || at - this.allWindowsAt >= ALL_WINDOWS_MS;
        const tree = await this.port.tree({
            pid,
            url: observer.url,
            // The answer must be there before the next reading is due.
            timeoutMs: Math.floor(this.everyMs * 0.8),
            ...(all ? {} : { windowIds: this.windowIds }),
        });

        if (all) {
            const found = callWindowIds(observer, tree);
            this.windowIds = found.length > 0 ? found : undefined;
            this.allWindowsAt = at;
        }

        if (tree.cut === "time") {
            this.failed(new Error(`the call window was not read in ${tree.ms} ms (${tree.nodes} nodes)`));
        } else {
            this.failures = 0;
        }

        const facts = callFactsOf(observer, tree);

        // An answer that came after a pause shows the window of the paused time.
        if (run === this.run) {
            this.kept.noteRead({ at, platform, facts, tree });
        }

        if (facts) {
            this.goneSince = undefined;
            return this.checked(facts, tree, at);
        }

        this.windowIds = undefined;
        this.unmarked = undefined;

        // A cut tree can leave out the call, so only whole trees count the time it has been gone.
        if (!tree.complete) {
            this.goneSince = undefined;
            return { ...UNREAD, reason: "partial-tree" };
        }

        this.goneSince ??= at;

        if (at - this.goneSince >= CALL_GONE_MS) {
            this.call = undefined;
            this.goneSince = undefined;
            this.endRun();
            return undefined;
        }

        return { ...UNREAD, reason: "no-window" };
    }

    /** "Nobody speaks" while the call is heard for a minute: the app marks its speaker in a way this reader does not know. */
    private checked(facts: CallFacts, tree: WindowTree, at: number): CallFacts {
        if (facts.speaking?.length !== 0 || !facts.people?.length) {
            this.unmarked = undefined;
            return facts;
        }

        this.unmarked ??= { since: at, speechMs: 0, classes: new ClassChanges(), logged: false };
        this.unmarked.classes.note(tree.windows);

        if (at - this.unmarked.since < UNMARKED_MS || this.unmarked.speechMs < UNMARKED_SPEECH_MS) {
            return facts;
        }

        if (!this.unmarked.logged) {
            this.unmarked.logged = true;
            log.warn(
                { platform: this.call?.platform, changed: this.unmarked.classes.top() },
                "the call is heard and no person is marked as speaking; one of these class names may be the new mark"
            );
        }

        return { ...facts, speaking: null, reason: "no-marker" };
    }

    private failed(error: unknown): void {
        this.failures += 1;
        this.unmarked = undefined;

        if (error instanceof CallWindowError && error.code === "no-process") {
            this.call = undefined;
        }

        if (error instanceof CallWindowError && error.code === "no-permission" && !this.noted) {
            this.noted = true;
            this.options.onNote?.(`Who speaks is not read from the call window: ${error.message}`);
        }

        if (this.failures === MAX_FAILURES) {
            log.warn({ error }, "the call window cannot be read; trying again every 10 s");
        } else {
            log.debug({ error: errorText(error), failures: this.failures }, "a reading of the call window failed");
        }

        if (this.failures >= MAX_FAILURES) {
            this.nextAt = this.now() + SLOW_MS;
        }
    }

    /** The last row holds until here and not longer. */
    private endRun(): void {
        this.run += 1;
        this.unmarked = undefined;

        if (this.last) {
            this.save(this.now(), UNREAD);
        }

        this.last = undefined;
    }

    private save(at: number, facts: CallFacts): void {
        this.platform = this.call?.platform ?? this.platform;

        if (!this.platform) {
            return;
        }

        // The app orders its tiles by who spoke last, so the order says nothing and would make a row each time.
        const sorted = (names: string[] | null) => (names ? [...names].sort() : null);
        const { reason } = facts;
        const row = {
            speaking: sorted(facts.speaking),
            muted: sorted(facts.muted),
            people: sorted(facts.people),
            ...(reason ? { reason } : {}),
        };
        const key = SafeJSON.stringify(row);

        if (this.last && this.last.key === key && at - this.last.at < LIFE_SIGN_MS) {
            return;
        }

        try {
            appendCallReading(this.options.folder, {
                version: 1,
                at,
                platform: this.platform,
                reader: "accessibility",
                ...row,
            });
            this.last = { key, at };
        } catch (error) {
            log.warn({ error, folder: this.options.folder }, "a reading of the call window could not be saved");
        }
    }
}
