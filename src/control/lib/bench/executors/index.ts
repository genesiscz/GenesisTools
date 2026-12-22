import type { BenchExecutor } from "../types";
import type * as DriveModes from "./drive-modes";
import type { DriveMode } from "./live-drive";

export const DEFAULT_MODEL = "apple";

interface ExecutorRow {
    /** What it is, for `--list`. */
    about: string;
    /** False when it asks no model, whatever `--model` says. */
    asksModel: boolean;
    create(model: string): Promise<BenchExecutor>;
}

async function drive(mode: (modes: typeof DriveModes) => DriveMode) {
    const [modes, { LiveDriveExecutor }] = await Promise.all([import("./drive-modes"), import("./live-drive")]);
    return new LiveDriveExecutor(mode(modes));
}

/** A new way to drive the Mac is one row here. Its module loads only when it runs. */
const EXECUTORS = {
    "live.drive": {
        about: "one model call for each action",
        asksModel: true,
        create: (model) => drive((modes) => modes.stepMode(model)),
    },
    "live.queue": {
        about: "the model writes a list of steps, each request sends the whole prompt",
        asksModel: true,
        create: (model) => drive((modes) => modes.queueMode("live.queue", "chat", model)),
    },
    "live.session": {
        about: "the model writes a list of steps in one warm conversation",
        asksModel: true,
        create: (model) => drive((modes) => modes.queueMode("live.session", "session", model)),
    },
    script: {
        about: "no model: exact actions written by hand, the floor under every time",
        asksModel: false,
        create: async () => new (await import("./script")).ScriptExecutor(),
    },
} as const satisfies Record<string, ExecutorRow>;
export type ExecutorName = keyof typeof EXECUTORS;
export const EXECUTOR_NAMES = Object.keys(EXECUTORS) as ExecutorName[];
export const DEFAULT_EXECUTOR: ExecutorName = "live.drive";
export const EXECUTOR_LINES = EXECUTOR_NAMES.map((name) => `${name}: ${EXECUTORS[name].about}`);

/** The model id that a stored run of this executor names. */
export function modelOf(name: ExecutorName, model: string): string {
    return EXECUTORS[name].asksModel ? model : "none";
}

export function createExecutor(name: ExecutorName, model: string): Promise<BenchExecutor> {
    return EXECUTORS[name].create(model);
}
