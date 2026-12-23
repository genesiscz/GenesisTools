import { untilAborted } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import type { LiveSession } from "./computer-use/live";
import { appsNamedIn, asksToGo, isDistinct } from "./computer-use/live-apps";
import type { DriveHooks, DriveModel } from "./computer-use/live-contract";
import { readInstant } from "./computer-use/live-instant";
import { readStep } from "./computer-use/live-script";
import type { TalkHost, TalkResult, TalkStatus } from "./computer-use/live-talk";
import type { ComputerUse } from "./computer-use/session";
import {
    type AppSwitchTarget,
    activateApp,
    frontmostTarget,
    type InstalledApp,
    installedApps,
    launchApp,
    switchableApps,
} from "./decision/frontmost";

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
    /** All apps of this Mac, open or not. */
    installed(): Promise<InstalledApp[]>;
    activate(pid: number): Promise<{ ok: boolean; error?: string }>;
    launch(path: string): Promise<{ ok: boolean; error?: string }>;
}

const mac: Desktop = {
    front: () => frontmostTarget(),
    apps: () => switchableApps(),
    installed: () => installedApps(),
    activate: (pid) => activateApp(pid),
    launch: (path) => launchApp(path),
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

/** The contract of a drive takes no more. */
const APP_LIMIT = 8;

const isSame = (a: TalkTarget, b: TalkTarget) => a.app === b.app && a.pid === b.pid && a.windowId === b.windowId;

/** The app that the run went to last. */
function lastApp(steps: Array<{ line: string; held?: string }>) {
    const opened = steps.flatMap(({ line, held }) => {
        const step = held === undefined ? readStep(line) : undefined;
        return step?.op === "open" ? [step.app] : [];
    });
    return opened.at(-1);
}

/** What the user looked at when a sentence began. */
interface Scene {
    aim: Promise<TalkTarget | null>;
    known: Promise<AppSwitchTarget[]>;
}

/** Spoken commands in the app the user looks at. The session of that app stays open between two commands. */
export class LiveTalkHost implements TalkHost<Scene> {
    readonly plansAhead: boolean;
    private scene: Scene;
    /** Unset after a read that gave nothing, so that the next caller reads again. */
    private installed?: Promise<InstalledApp[]>;
    private place?: Place;
    private running = 0;

    constructor(
        private readonly computer: Pick<ComputerUse, "live">,
        private readonly options: TalkOptions,
        private readonly desktop: Desktop = mac
    ) {
        this.plansAhead = options.model.kind !== "apple";
        this.scene = {
            aim: Promise.resolve(options.app ? { app: options.app } : null),
            known: Promise.resolve([]),
        };
        // Reading them takes seconds, so it starts before the first word.
        void this.installedList().catch((error: unknown) => log.debug({ error }, "could not list the apps"));
    }

    private installedList(): Promise<InstalledApp[]> {
        if (this.options.app) {
            return Promise.resolve([]);
        }

        this.installed ??= this.desktop.installed().then(
            (apps) => {
                if (apps.length === 0) {
                    this.installed = undefined;
                }

                return apps;
            },
            (error: unknown) => {
                this.installed = undefined;
                throw error;
            }
        );
        return this.installed;
    }

    onStatus(status: TalkStatus) {
        this.options.onStatus(status);
    }

    wake(): Scene {
        if (!this.options.app) {
            this.scene = { aim: this.desktop.front(), known: this.desktop.apps() };
        }
        const { scene } = this;
        void scene.known.catch(() => {});
        // The window of the run under way stays open. The new target waits for the next run.
        if (this.running > 0) {
            void scene.aim.catch((error: unknown) => log.debug({ error }, "could not see the app in front"));
            return scene;
        }
        scene.aim
            .then((target) => target && this.at(target).warm)
            .catch((error: unknown) => log.debug({ error }, "could not open the window ahead of the command"));
        return scene;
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

    async drive(
        goal: string,
        earlier: string[],
        signal: AbortSignal,
        hooks: DriveHooks,
        { aim, known }: Scene = this.scene
    ): Promise<TalkResult> {
        this.running++;
        try {
            const onScreen = (await untilAborted(known, signal)).map(({ app }) => app);
            const plain = readInstant(goal, { apps: onScreen });
            // The list of all apps can still be on its way, and "scroll down" does not wait for it.
            const isPlain = plain !== undefined && plain.op !== "menu";
            const installed = isPlain ? [] : await untilAborted(this.installedList(), signal);
            const others = installed.map(({ app }) => app).filter((app) => !onScreen.includes(app));
            // "Open the calendar" can mean a tab of this window too. A model that sees both decides.
            const sure = this.plansAhead ? others.filter(isDistinct) : others;
            const step = isPlain ? plain : readInstant(goal, { apps: [...onScreen, ...sure] });
            if (step?.op === "open") {
                await untilAborted(Promise.resolve(hooks.cleared), signal);
                hooks.onProgress?.({ kind: "step", step: `open ${step.app}` });
                return await this.bring(step.app);
            }
            const target = await aim;
            if (!target) {
                return { ok: false, error: "No app is in front. Click a window, or start with --app." };
            }
            const { live, warm } = this.at(target);
            await untilAborted(warm, signal);
            const { model, confirm, compose } = this.options;
            // The words of the user are the permission: a run may go to the apps that this sentence names.
            const named = appsNamedIn(goal, { open: onScreen, others }).filter((app) => app !== target.app);
            const apps = [...new Set([...(this.options.apps ?? []), ...named])].slice(0, APP_LIMIT);
            const isChoice = readInstant(goal, { apps })?.op === "open";
            // The on-device model takes no list, but a plain command of it can enter an app of --apps.
            const given = this.options.apps?.slice(0, APP_LIMIT);
            const queue =
                model.kind === "apple"
                    ? given?.length
                        ? { apps: given }
                        : {}
                    : { compose, apps, earlier, ...(isChoice ? { instant: false } : {}) };
            // A refusal holds for every model: a plain command of the on-device one can also meet a risky step.
            const result = await live.drive({ goal, model, confirm, ...queue }, signal, hooks);
            const wentTo = result.pace === "queue" ? lastApp(result.steps) : undefined;
            if (result.ok && wentTo && asksToGo(goal)) {
                await this.bring(wentTo);
            }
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

    /** A run works in the background. The user who says "open" wants to see the app. */
    private async bring(name: string) {
        const open = (await this.desktop.apps()).find(({ app }) => app === name);
        if (open) {
            return this.desktop.activate(open.pid);
        }
        const found = (await this.installedList()).find(({ app }) => app === name);
        return found ? this.desktop.launch(found.path) : { ok: false, error: `${name} is not on this Mac.` };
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
            ...(target.windowId === undefined ? { front_window: true } : { window_id: target.windowId }),
            timeout_ms: this.options.timeoutMs,
        });
        const warm = live.observe().catch((error: unknown) => {
            log.debug({ error }, "the first look at the window failed; the command looks again");
        });
        this.place = { target, live, warm };
        return this.place;
    }
}
