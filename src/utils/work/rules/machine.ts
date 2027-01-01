/**
 * The settings of this Mac that a door may write (machineSet): the trigger cadence and the reminders under `machine.`
 * in the machine file. Every door writes them through setMachineSetting, `tools work config set machine.<path>` too,
 * and setMachineSetting writes through setWorkConfigValue, so there is one writer and one set of bounds: the file's own
 * shape (workConfigFileSchema with TRIGGER_MINUTES and REMINDER_LIMITS).
 */
import { SafeJSON } from "@genesiscz/utils/json";
import { MACHINE_SETTING_PATHS, type MachineSettingPath, type MachineSettingValue } from "../triggers/types";
import { setWorkConfigValue, workConfigPath } from "./load";

const MACHINE_PREFIX = "machine.";

/** The setting a dotted path of the machine file names (`machine.reminders.due.hour`), or undefined for any other. */
export function machineSettingPath(path: string): MachineSettingPath | undefined {
    const bare = path.startsWith(MACHINE_PREFIX) ? path.slice(MACHINE_PREFIX.length) : undefined;
    return MACHINE_SETTING_PATHS.find((known) => known === bare);
}

/** A value a machine setting can hold, or null when it holds none (the default applies). */
export function machineSettingValue(value: unknown): MachineSettingValue | null {
    if (Array.isArray(value)) {
        const plain = value.filter((entry) => typeof entry === "string" || typeof entry === "number");
        return plain.length === value.length ? plain : null;
    }

    return typeof value === "boolean" || typeof value === "number" || typeof value === "string" ? value : null;
}

/** A value typed on a command line ("8", "true", '"slow"') reads as JSON; a word that is not JSON stays the word. */
function typedValue(value: MachineSettingValue): MachineSettingValue {
    if (typeof value !== "string") {
        return value;
    }

    try {
        return machineSettingValue(SafeJSON.parse(value, { strict: true })) ?? value;
    } catch {
        return value;
    }
}

export type MachineSetResult =
    | {
          ok: true;
          path: MachineSettingPath;
          /** The value before, null when the key was absent; machineSet with it undoes the write. */
          from: MachineSettingValue | null;
          to: MachineSettingValue | null;
          file: string;
      }
    | { ok: false; problem: string };

/**
 * Sets one machine setting; null removes the key, so the built-in default applies again. A value out of its bounds or
 * of the wrong type is refused and nothing is written. A dry run checks the value the same way and writes nothing.
 */
export async function setMachineSetting({
    path,
    value,
    configPath = workConfigPath(),
    dryRun = false,
}: {
    path: MachineSettingPath;
    value: MachineSettingValue | null;
    configPath?: string;
    dryRun?: boolean;
}): Promise<MachineSetResult> {
    const next = value === null ? null : typedValue(value);
    const result = await setWorkConfigValue({
        path: `${MACHINE_PREFIX}${path}`,
        value: next ?? undefined,
        configPath,
        dryRun,
    });

    return result.ok
        ? { ok: true, path, from: machineSettingValue(result.previous), to: next, file: configPath }
        : { ok: false, problem: result.problem };
}
