import { untilAborted } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import type { LiveSession } from "./computer-use/live";
import type { DriveHooks, DriveModel } from "./computer-use/live-contract";
import { readInstant } from "./computer-use/live-instant";
import type { TalkHost, TalkResult, TalkStatus } from "./computer-use/live-talk";
import type { ComputerUse } from "./computer-use/session";
import { type AppSwitchTarget, activateApp, frontmostTarget, switchableApps } from "./decision/frontmost";

const { log } = logger.scoped("control-talk");

export interface TalkTarget {
    app: string;
    pid?: number;
    windowId?: number;
}

/** What the voice needs to know of the desktop, outside the app it works in. */
export interface Desktop {
    front(): Promise<TalkTarget | null>;
    apps(): Promise<AppSwitchTarget[]>;
    activate(pid: number): Promise<{ ok: boolean; error?: string }>;
}

const mac: Desktop = {
    front: () => frontmostTarget(),
    apps: () => switchableApps(),
    activate: (pid) => activateApp(pid),
};

export interface TalkOptions {
    /** Works only in this app. Without it: the app in front when the user begins to speak. */
    app?: string;
    model: DriveModel;
    confirm: "ask" | "refuse";
    compose?: boolean;
    /** Other apps that a run may go to. */
    apps?: string[];
    timeoutMs: number;
    onStatus(status: TalkStatus): void;
}

interface Place {
    target: TalkTarget;
    live: LiveSession;
    /** The native side is started and has seen the window. */
    warm: Promise<unknown>;
}

const isSame = (a: TalkTarget, b: TalkTarget) => a.app === b.app && a.pid === b.pid && a.windowId === b.windowId;

/** Spoken commands in the app the user looks at. The session of that app stays open between two commands. */
export class LiveTalkHost implements TalkHost {
    readonly plansAhead: boolean;
    private aim: Promise<TalkTarget | null>;
    private known: Promise<AppSwitchTarget[]> = Promise.resolve([]);
    private place?: Place;
    private running = 0;

    constructor(
        private readonly computer: Pick<ComputerUse, "live">,
        private readonly options: TalkOptions,
        private readonly desktop: Desktop = mac
    ) {
        this.plansAhead = options.model.kind !== "apple";
        this.aim = Promise.resolve(options.app ? { app: options.app } : null);
    }

    onStatus(status: TalkStatus) {
        this.options.onStatus(status);
    }

    wake() {
        if (this.running > 0) {
            return;
        }
        if (!this.options.app) {
            this.aim = this.desktop.front();
            this.known = this.desktop.apps();
        }
        this.aim
            .then((target) => target && this.at(target).warm)
            .catch((error: unknown) => log.debug({ error }, "could not open the window ahead of the command"));
        void this.known.catch(() => {});
    }

    steer(words: string) {
        try {
            this.place?.live.steer(words);
            return this.place !== undefined;
        } catch (error) {
            log.debug({ error }, "the run under way takes no new words");
            return false;
        }
    }

    async drive(goal: string, earlier: string[], signal: AbortSignal, hooks: DriveHooks): Promise<TalkResult> {
        this.running++;
        try {
            const apps = this.options.app ? [] : await this.known;
            const step = readInstant(goal, { apps: apps.map(({ app }) => app) });
            const next = step?.op === "open" ? apps.find(({ app }) => app === step.app) : undefined;
            if (next) {
                await untilAborted(Promise.resolve(hooks.cleared), signal);
                hooks.onProgress?.({ kind: "step", step: `open ${next.app}` });
                const { ok, error } = await this.desktop.activate(next.pid);
                return { ok, error };
            }
            const target = await this.aim;
            if (!target) {
                return { ok: false, error: "No app is in front. Click a window, or start with --app." };
            }
            const { live, warm } = this.at(target);
            await untilAborted(warm, signal);
            const { model, confirm, compose, apps: others } = this.options;
            const queue = model.kind === "apple" ? {} : { confirm, compose, apps: others, earlier };
            const result = await live.drive({ goal, model, ...queue }, signal, hooks);
            return {
                ok: result.ok,
                ...("answer" in result && result.answer ? { answer: result.answer } : {}),
                ...(result.ok ? {} : { error: result.error }),
                ...("needs" in result && result.needs ? { needs: result.needs } : {}),
            };
        } finally {
            this.running--;
        }
    }

    close() {
        this.place?.live.close();
        this.place = undefined;
    }

    private at(target: TalkTarget): Place {
        if (this.place && isSame(this.place.target, target) && this.place.live.usable) {
            return this.place;
        }
        this.close();
        const live = this.computer.live({
            app: target.pid === undefined ? target.app : String(target.pid),
            window_id: target.windowId,
            timeout_ms: this.options.timeoutMs,
        });
        const warm = live.observe().catch((error: unknown) => {
            log.debug({ error }, "the first look at the window failed; the command looks again");
        });
        this.place = { target, live, warm };
        return this.place;
    }
}
