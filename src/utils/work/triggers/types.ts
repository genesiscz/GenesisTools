/**
 * The shapes of a work item's triggers (spec 2026-12-09-WorkWaitsTriggers, interface freeze). A trigger is one-shot:
 * it leaves the item in the change that fires it. The kinds live in the work tool (src/work/triggers/index.ts) and
 * reach the library through `WorkPorts.triggers`; a new kind is one folder and one row there.
 */

/** ready clears the item's wait. note only tells. finish: what it waited for ends the item, with the event as the proof. */
export const TRIGGER_EFFECTS = ["ready", "note", "finish"] as const;
export type TriggerEffect = (typeof TRIGGER_EFFECTS)[number];
/** How the proof of an item starts that an event ended: nobody said that it is done, so a surface offers the undo. */
export const EVENT_PROOF = "auto: ";

/** An outside event ended the item with this proof; a person or an agent that says "auto: " does not count. */
export function isEventProof(actorKind: string, proof: string): boolean {
    return actorKind === "connector" && proof.startsWith(EVENT_PROOF);
}

/** Such a proof as a person reads it: who ended it stands beside it, so the mark for the store goes. */
export function proofWords(proof: string): string {
    return proof.startsWith(EVENT_PROOF) ? proof.slice(EVENT_PROOF.length) : proof;
}

/** Saved in item.fields.triggers. One-shot: it leaves the item in the change that fires it. */
export interface TriggerDef {
    /** "r<n>": n is the item's rev when the trigger was added, so an id is never reused. */
    id: string;
    /** A key of TRIGGER_KINDS (src/work/triggers/index.ts). */
    kind: string;
    /** The kind's canonical form from normalize(): a web URL for a forge kind; "YYYY-MM-DD" or "YYYY-MM-DDTHH:mm" (local) for date. */
    target: string;
    /** One of the kind's event ids. */
    on: string;
    /** The event's argument when it takes one: the user of approved, the state of state-is. */
    arg?: string;
    effect: TriggerEffect;
    /** Made by a review wait; it leaves the item when that wait is cleared or replaced. */
    fromWait?: true;
    addedTs: string;
}

export interface TriggerEventSpec {
    id: string;
    label: string;
    arg?: "user" | "state";
}

export type TriggerObservation =
    | { ok: true; snapshot: string; fired: { event: string; text: string; url?: string } | null }
    | { ok: false; error: string; retryable: boolean };

export interface TriggerKind {
    readonly id: string;
    readonly label: string;
    /** The first is the default `on`. */
    readonly events: readonly TriggerEventSpec[];
    /** Polls the network: machine.triggers.onBattery slows or skips it. */
    readonly network: boolean;
    accepts(input: string): boolean;
    normalize(input: string): Promise<{ ok: true; target: string; label: string } | { ok: false; error: string }>;
    /** previous: the snapshot of the last good observation, null the first time. It never writes. */
    observe(
        def: TriggerDef,
        previous: string | null,
        ctx: { now: Date; signal: AbortSignal }
    ): Promise<TriggerObservation>;
}

export type PowerSource = "ac" | "battery" | "unknown";

/** The daemon task that runs the trigger checks: its name, how often it runs and its command line. */
export interface TriggerTask {
    task: string;
    every: string;
    command: string;
}

/** What an uninstall of the daemon task did: its name, and whether this call removed a registered task. */
export interface TriggerTaskRemoval {
    task: string;
    /** A task of that name was registered and this call removed it; a dry run and a Mac without the task say false. */
    removed: boolean;
}

export interface TriggerPort {
    kinds(): readonly TriggerKind[];
    power(): Promise<PowerSource>;
    /** The daemon task "work-triggers" is registered; null when the daemon config cannot be read. */
    scheduled(): Promise<boolean | null>;
    /**
     * Registers the daemon task "work-triggers" in the daemon config and replaces an older one of that name. A dry run
     * only names the task and writes nothing.
     */
    install(options: { dryRun: boolean }): Promise<TriggerTask>;
    /**
     * Removes the daemon task "work-triggers" from the daemon config, so the trigger checks and the reminders stop on
     * this Mac; the saved triggers stay. A dry run only names the task and writes nothing.
     */
    uninstall(options: { dryRun: boolean }): Promise<TriggerTaskRemoval>;
}

export const TRIGGER_BATTERY_MODES = ["normal", "slow", "skip"] as const;
export type TriggerBatteryMode = (typeof TRIGGER_BATTERY_MODES)[number];

export interface TriggerSettings {
    everyMinutes: number;
    onBattery: TriggerBatteryMode;
    batteryEveryMinutes: number;
}

export const DEFAULT_TRIGGER_SETTINGS: TriggerSettings = {
    everyMinutes: 10,
    onBattery: "slow",
    batteryEveryMinutes: 30,
};

/** The bounds of everyMinutes and batteryEveryMinutes in the machine file. */
export const TRIGGER_MINUTES = { min: 5, max: 1440 } as const;

export interface TriggerCheckState {
    lastCheckTs: string | null;
    nextCheckTs: string | null;
    failures: number;
    lastError: string | null;
}

export interface TriggerRow {
    item: string;
    project: string;
    title: string;
    def: TriggerDef;
    label: string;
    url?: string;
    state: TriggerCheckState;
}

export interface TriggersResult {
    rows: TriggerRow[];
    kinds: { id: string; label: string; events: TriggerEventSpec[] }[];
    scheduled: boolean | null;
    settings: TriggerSettings;
    /** The machine's reminder settings (w_q6oyrv10, w_uaw57n2p). */
    reminders: ReminderSettings;
}

/** The id of the trigger that the intake arms: the revision of a new item, which no later trigger can get. */
export const INTAKE_TRIGGER_ID = "r1";

export const TRIGGER_SKIP_REASONS = ["battery", "not-due", "closed-item", "deadline", "integration-off"] as const;
export type TriggerSkipReason = (typeof TRIGGER_SKIP_REASONS)[number];

export interface TriggerRunReport {
    at: string;
    power: PowerSource;
    dryRun: boolean;
    checked: number;
    fired: { item: string; trigger: string; text: string }[];
    failed: { item: string; trigger: string; error: string }[];
    skipped: { reason: TriggerSkipReason; count: number }[];
    /** The reminders told, or that a dry run would tell (w_q6oyrv10). */
    reminded: ReminderSent[];
}

// Reminders (w_q6oyrv10 due days, w_uaw57n2p old waits): the triggers run derives them from an item's own fields
// (triggers/reminders.ts).

/** The reminders a triggers run tells: `due` on an item's due day and the day after, `wait` once per old wait. */
export const REMINDER_IDS = ["due", "wait"] as const;
export type ReminderId = (typeof REMINDER_IDS)[number];

/** Each reminder's setting on this Mac (`machine.reminders.<id>`); a missing key falls back to the default. */
export interface ReminderSettings {
    /** The due day and the day after it, each told once to the inbox, from `hour` (local time, 0 to 23). */
    due: { enabled: boolean; hour: number };
    /** A wait told once to the inbox when it has been open `afterDays` days (1 to 365). */
    wait: { enabled: boolean; afterDays: number };
    /** hold: a banner that comes while a call runs on this Mac waits for the end of it. */
    calls: { hold: boolean };
}

export const DEFAULT_REMINDER_SETTINGS: ReminderSettings = {
    due: { enabled: true, hour: 9 },
    wait: { enabled: true, afterDays: 7 },
    calls: { hold: true },
};

export const REMINDER_LIMITS = { hour: { min: 0, max: 23 }, afterDays: { min: 1, max: 365 } } as const;

/** The settings of this Mac a door may write (machineSet), by their path under `machine.` in the machine file. */
export const MACHINE_SETTING_PATHS = [
    "triggers.everyMinutes",
    "triggers.onBattery",
    "triggers.batteryEveryMinutes",
    "reminders.due.enabled",
    "reminders.due.hour",
    "reminders.wait.enabled",
    "reminders.wait.afterDays",
    "reminders.calls.hold",
    "links.paths.note",
    "links.paths.code",
    "links.paths.folder",
    "links.paths.file",
    "week.from",
    "week.to",
    "week.days",
    "week.defaultHours",
    "week.keepFree",
    "week.calendars",
] as const;
export type MachineSettingPath = (typeof MACHINE_SETTING_PATHS)[number];
/** A switch, a number of minutes, hours or days, the battery mode, an opener's id, work days or calendar names; the machine file's shape checks which. */
export type MachineSettingValue = boolean | number | string | (number | string)[];

/** One reminder a run told, or that a dry run would tell. */
export interface ReminderSent {
    item: string;
    reminder: ReminderId;
    text: string;
}
