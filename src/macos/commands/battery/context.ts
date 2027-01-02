import { loadConfig } from "@app/daemon/lib/config";
import { withTimeout } from "@genesiscz/utils/async";
import { logger } from "@genesiscz/utils/logger";
import { readDeskPresence } from "@genesiscz/utils/macos/desk-presence";
import {
    POWER_READ_TIMEOUT_MS,
    POWER_SIGNAL_NAMES,
    type PowerSignalName,
    type PowerSnapshot,
    readPowerSignals,
} from "@genesiscz/utils/macos/power";
import { createPowerStore, type PowerStore } from "@genesiscz/utils/power";
import { createPowerMethods, type PowerMethods } from "@genesiscz/utils/power/api";

const { log } = logger.scoped("power");

/** Who the CLI writes as in the rules and the pauses. */
export const CLI_BY = "tools macos battery";

/** Each reader has its own 5 s deadline and they run side by side; this bounds the whole read. */
export const READ_DEADLINE_MS = POWER_READ_TIMEOUT_MS * 2;

/** Every signal (or the named ones) for a command that shows it, bounded by `READ_DEADLINE_MS`. It writes nothing. */
export function readSignals(names: readonly PowerSignalName[] = POWER_SIGNAL_NAMES): Promise<PowerSnapshot> {
    return withTimeout(
        readPowerSignals(names, {
            presence: async () => ({ ok: true, value: await readDeskPresence({ keep: false }) }),
        }),
        READ_DEADLINE_MS,
        new Error(`the power read took over ${READ_DEADLINE_MS / 1000}s`)
    );
}

async function daemonTaskNames(): Promise<string[]> {
    try {
        const config = await loadConfig();
        return config.tasks.map((task) => task.name);
    } catch (err) {
        log.warn({ err }, "power: could not read the daemon tasks; the view lists no daemon gate");
        return [];
    }
}

export interface PowerCli {
    store: PowerStore;
    methods: PowerMethods;
}

/** The rules store and the method table the hub will mount later, in-process. */
export async function openPower(): Promise<PowerCli> {
    const store = createPowerStore();
    const tasks = await daemonTaskNames();
    log.debug({ config: store.configPath, state: store.statePath, tasks: tasks.length }, "power: store opened");
    const methods = createPowerMethods({
        store,
        readSignals: (names) => readSignals(names),
        daemonTasks: () => tasks,
        now: Date.now,
    });
    return { store, methods };
}
