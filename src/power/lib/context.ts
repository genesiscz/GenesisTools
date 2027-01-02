import { loadConfig } from "@app/daemon/lib/config";
import type { DaemonTask } from "@app/daemon/lib/types";
import { withTimeout } from "@genesiscz/utils/async";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import { readDeskPresence } from "@genesiscz/utils/macos/desk-presence";
import { POWER_READ_TIMEOUT_MS } from "@genesiscz/utils/macos/power";
import {
    createPowerStore,
    type GateInfo,
    gateInfo,
    listGates,
    POWER_SIGNAL_NAMES,
    type PowerSignalName,
    type PowerSnapshot,
    type PowerStore,
    readPowerSignals,
} from "@genesiscz/utils/power";
import { createPowerMethods, type PowerMethods } from "@genesiscz/utils/power/api";
import { GATE_NAMES } from "./gates";

const { log } = logger.scoped("power");

/** Who the CLI writes as in the rules and the pauses. */
export const CLI_BY = toolCommand("power");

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

async function daemonTasks(): Promise<DaemonTask[]> {
    try {
        return (await loadConfig()).tasks;
    } catch (err) {
        log.warn({ err }, "power: could not read the daemon tasks; the view lists no daemon gate");
        return [];
    }
}

export interface PowerCli {
    store: PowerStore;
    methods: PowerMethods;
    /** Every gate with its name, without a decision. */
    gates: Array<{ info: GateInfo }>;
    tasks: readonly DaemonTask[];
}

/** The job behind an id like `job.infra-watch`: a script brings its own, so no list knows it before somebody asks. */
function askedJobs(asked: string | undefined): string[] {
    const info = asked === undefined ? null : gateInfo(asked);
    // `job.*` is a selector of rules and no job that a script could run.
    return info?.family === "job" && !info.member.includes("*") ? [info.member] : [];
}

/**
 * The rules store and the method table the hub will mount later, in-process. `asked` is the work that the person named.
 */
export async function openPower(asked?: string): Promise<PowerCli> {
    const store = createPowerStore();
    const jobs = askedJobs(asked);
    const tasks = await daemonTasks();
    const names = tasks.map((task) => task.name);
    log.debug({ config: store.configPath, state: store.statePath, tasks: tasks.length }, "power: store opened");
    const methods = createPowerMethods({
        store,
        readSignals: (signals) => readSignals(signals),
        daemonTasks: () => names,
        jobs,
        names: GATE_NAMES,
        now: Date.now,
    });
    const gates = listGates({ daemonTasks: names, jobs, names: GATE_NAMES }).map((info) => ({ info }));
    return { store, methods, gates, tasks };
}
