/**
 * The result shapes of the read methods, as schemas, so the actions registry's `work` area and the generated Swift
 * client (work-items P7, P8) carry types and not a bare JSON value. The types in `read.ts` and `handlers.ts` stay the
 * source of the code; `wire.test.ts` parses real results with these schemas, so the two cannot drift apart unseen.
 */
import { PATH_KINDS, PATH_OPENER_IDS } from "@genesiscz/utils/app-links/path-links";
import { z } from "zod";
import { PAIRING_STATES } from "./connectors/types";
import { CAPABILITIES } from "./hosting/needs";
import { rowOriginSchema } from "./model/origin";
import { ITEM_STATES, ITEM_TYPES, SEVERITIES, TRIAGE_GROUPS, WAIT_KINDS } from "./model/vocab";
import { ACCESS_LEVELS } from "./people/types";
import { REMINDER_LANGUAGES, REMINDER_TONES } from "./reminder/text";
import { NOTIFY_ACTIONS, NOTIFY_LEVELS, notifyRuleSchema } from "./rules/config";
import {
    MACHINE_SETTING_PATHS,
    REMINDER_IDS,
    TRIGGER_BATTERY_MODES,
    TRIGGER_EFFECTS,
    TRIGGER_SKIP_REASONS,
} from "./triggers/types";

const state = z.enum(ITEM_STATES);
const type = z.enum(ITEM_TYPES);

/** One wait of a person, as the reminders list it. */
export const waitedItemSchema = z.object({
    ref: z.string(),
    title: z.string(),
    what: z.enum(WAIT_KINDS),
    since: z.string(),
    days: z.number().int(),
    /** The page the item came from, else the link of the wait. */
    link: z.string().optional(),
    remindedAt: z.string().optional(),
    /** Found by an integration and not accepted yet: the title is outside text. */
    unaccepted: z.boolean().optional(),
});
export type WaitedItem = z.infer<typeof waitedItemSchema>;

export const personWaitsSchema = z.object({
    who: z.string(),
    /** The longest of the waits. */
    days: z.number().int(),
    remindedAt: z.string().nullable(),
    items: z.array(waitedItemSchema),
    /** The newest link of the items: where a message to the person goes. */
    open: z.string().optional(),
});
export type PersonWaits = z.infer<typeof personWaitsSchema>;

const reminderShape = {
    who: z.string(),
    tone: z.enum(REMINDER_TONES),
    language: z.enum(REMINDER_LANGUAGES),
    refs: z.array(z.string()),
};
export const reminderDraftResultSchema = z.object({
    ...reminderShape,
    text: z.string(),
    open: z.string().optional(),
    /** Set when a title is outside text. */
    outside: z.string().optional(),
});
export type ReminderDraftResult = z.infer<typeof reminderDraftResultSchema>;
export const reminderWriteResultSchema = z.object({ ...reminderShape, text: z.string(), by: z.string() });
export type ReminderWriteResult = z.infer<typeof reminderWriteResultSchema>;

/** The reminder time of one item before and after; null is none. Writing `from` back is the Undo. */
export interface ReminderMark {
    ref: string;
    from: string | null;
    to: string | null;
}

/** One mark as a write asks for it: with `expect`, only a note that still holds that value changes. */
export interface ReminderChange extends ReminderMark {
    expect?: string | null;
}

/** Whom an item waits for, as a list row, an outline node and the dashboard carry it (no note). */
export const waitingRowSchema = z.object({
    who: z.string(),
    what: z.enum(WAIT_KINDS),
    since: z.string(),
    link: z.string().optional(),
    // Snooze (w_5ijkz4x5): the local day or minute the snooze ends.
    until: z.string().optional(),
});

export const itemRowSchema = z.object({
    ref: z.string(),
    state,
    type,
    severity: z.enum(SEVERITIES).optional(),
    worker: z.string().optional(),
    title: z.string(),
    project: z.string(),
    slot: z.string().optional(),
    parent: z.string().optional(),
    children: z.number().int().optional(),
    // Assignee (w_vzmvwho2): who should do it; the worker is who claimed it.
    assignee: z.string().optional(),
    // Outside blockers (w_v164gb6b): how many MRs, PRs or ADO items block it.
    outsideBlockers: z.number().int().optional(),
    /** Where an integration found it. */
    origin: rowOriginSchema.optional(),
});

const pairingRowSchema = z.object({
    connector: z.string(),
    displayName: z.string().optional(),
    enabled: z.boolean(),
    remoteKey: z.string(),
    state: z.enum(PAIRING_STATES),
    driftDirection: z.enum(["local", "remote"]).optional(),
    note: z.string().optional(),
    /** The web address of the outside item, when the connector's config gives a `linkTemplate` that fills. */
    url: z.string().optional(),
});

/** The outside item of a pairing as a reader names and links it: the tracker's name, the item's key, its address. */
export const pairingFaceSchema = pairingRowSchema.pick({
    connector: true,
    displayName: true,
    remoteKey: true,
    url: true,
});
export type PairingFace = z.infer<typeof pairingFaceSchema>;

/**
 * A list row; with `fields` the caller picks columns, so each one is optional on the wire. `updated` comes with
 * order updated, `pairings` with a pairing filter.
 */
export const listRowSchema = itemRowSchema
    .extend({
        rank: z.string().optional(),
        due: z.string().optional(),
        tags: z.array(z.string()).optional(),
        updated: z.string().optional(),
        rev: z.number().int().optional(),
        pairings: z.array(pairingRowSchema).optional(),
        waiting: waitingRowSchema.optional(),
        /** With byEvent: when the event ended it, and whether a reopen messages a session. */
        eventEnded: z.string().optional(),
        reopenTells: z.boolean().optional(),
    })
    .partial();

export type PairingRow = z.infer<typeof pairingRowSchema>;
const pairings = z.array(pairingRowSchema).optional();

export const treeResultSchema = z.object({
    project: z.string(),
    containers: z.array(
        z.object({
            ref: z.string(),
            type,
            state,
            title: z.string(),
            open: z.number().int(),
            total: z.number().int(),
            pairings,
            members: z.array(itemRowSchema.extend({ pairings })),
        })
    ),
    spotted: z.number().int(),
});

/** How many items are below one, on all levels, per state. */
export const rollupSchema = z.object({
    total: z.number().int(),
    open: z.number().int(),
    states: z.record(z.string(), z.number().int()),
});

export const outlineNodeSchema = itemRowSchema.extend({
    type: z.union([type, z.literal("project")]),
    key: z.string(),
    above: z.string().nullable(),
    via: z.enum(["root", "parent", "member"]),
    depth: z.number().int(),
    children: z.number().int(),
    rollup: rollupSchema,
    match: z.boolean(),
    rank: z.string().optional(),
    tags: z.array(z.string()),
    for: z.string().optional(),
    start: z.string().optional(),
    due: z.string().optional(),
    estimate: z.number().optional(),
    updatedTs: z.string(),
    createdTs: z.string(),
    stateSinceTs: z.string(),
    /** When it was done or dropped; absent while it is open. */
    closedTs: z.string().optional(),
    blockedBy: z.number().int(),
    blocks: z.number().int(),
    ready: z.boolean(),
    hours: z.object({ estimate: z.number(), spent: z.number().optional(), left: z.number().optional() }).optional(),
    checks: z.object({ done: z.number().int(), total: z.number().int() }).optional(),
    /** The session or person that made it; absent on a project's node. */
    maker: z.string().optional(),
    /** Its newest pointer. */
    pointer: z.object({ kind: z.string(), target: z.string() }).optional(),
    waiting: waitingRowSchema.optional(),
    /** How many triggers it holds. */
    triggers: z.number().int().optional(),
    // Outside blockers (w_v164gb6b): how many MRs, PRs or ADO items block it; ready is false while any does.
    outsideBlockers: z.number().int().optional(),
});

export const outlineResultSchema = z.object({
    project: z.string().optional(),
    nodes: z.array(outlineNodeSchema),
    truncated: z.boolean(),
    /** True when items lie below the deepest level that came back: `depth` cut the tree. Absent otherwise. */
    deeper: z.boolean().optional(),
});

const counts = z.record(z.string(), z.number().int());

export const facetsSchema = z.object({
    projects: counts,
    states: counts,
    types: counts,
    severities: counts,
    tags: z.array(z.object({ tag: z.string(), count: z.number().int() })),
    workers: z.array(z.object({ worker: z.string(), count: z.number().int() })),
    /** Items per whom they wait for. */
    waiting: counts,
    // Assignee (w_vzmvwho2): items per assignee, spelled as most items spell it.
    assignees: counts,
    /** Items per name their comments mention now (lower case); optional, so an older server's reply still reads. */
    mentioned: counts.optional(),
});

export const nextActionSchema = z.object({
    do: z.string(),
    call: z.object({ method: z.string(), params: z.record(z.string(), z.unknown()) }).optional(),
    ask: z.string().optional(),
});

export const triageRowSchema = z.object({
    ref: z.string(),
    pairings,
    group: z.enum(TRIAGE_GROUPS),
    type,
    state,
    title: z.string(),
    where: z.string().optional(),
    why: z.string().optional(),
    userSees: z.string().optional(),
    severity: z.enum(SEVERITIES).optional(),
    spottedIn: z.object({ ref: z.string(), title: z.string(), state }).optional(),
    spottedBy: z.string().optional(),
    spottedHarness: z.string().optional(),
    createdTs: z.string(),
    checks: z.object({ done: z.number().int(), total: z.number().int() }).optional(),
    worker: z.string().optional(),
    origin: rowOriginSchema.optional(),
    next: z.array(nextActionSchema),
});

export const changeRowSchema = z.object({
    seq: z.number().int(),
    ts: z.string(),
    item: z.string(),
    project: z.string(),
    kind: z.string(),
    actor: z.string(),
    surface: z.string().optional(),
    request: z.string().optional(),
    summary: z.string(),
    data: z.unknown().optional(),
    title: z.string().optional(),
    outside: z.boolean().optional(),
    toTitle: z.string().optional(),
    session: z.string().optional(),
    pairing: pairingFaceSchema.optional(),
});

export const changesResultSchema = z.object({ changes: z.array(changeRowSchema), head: z.number().int() });

/** How many items match the filters of a list (`count`, w_5spr2xrb). */
export const countResultSchema = z.object({ count: z.number().int().nonnegative() });

export const uiGetResultSchema = z.object({
    values: z.record(z.string(), z.object({ value: z.unknown(), rev: z.number().int() }).nullable()),
});
export const uiSetResultSchema = z.object({ rev: z.number().int() });

export const watchResultSchema = z.object({ item: z.string(), watching: z.boolean() });
export const watchingResultSchema = z.object({ items: z.array(z.string()) });

export const tagRowSchema = z.object({
    name: z.string(),
    saved: z.boolean(),
    scope: z.string(),
    color: z.string().optional(),
    note: z.string().optional(),
    usages: z.number().int(),
    open: z.number().int(),
    variants: z.array(z.string()),
    projects: z.array(z.string()),
});

export const tagsResultSchema = z.object({ tags: z.array(tagRowSchema) });
export const tagSetResultSchema = z.object({ tag: tagRowSchema });
export const tagRenameResultSchema = z.object({ items: z.number().int(), merged: z.boolean() });
export const tagDeleteResultSchema = z.object({ items: z.number().int() });

// Sprints (w_jdvvcrif): a named span of local days in one project; current holds today.
export const sprintRowSchema = z.object({
    id: z.string(),
    project: z.string(),
    name: z.string(),
    start: z.string(),
    end: z.string(),
    current: z.boolean(),
    createdTs: z.string(),
    updatedTs: z.string(),
});
export const sprintsResultSchema = z.object({ today: z.string(), sprints: z.array(sprintRowSchema) });
export const sprintSetResultSchema = z.object({ sprint: sprintRowSchema });
export const sprintDeleteResultSchema = z.object({ sprint: sprintRowSchema });

export const triggerDefSchema = z.object({
    id: z.string(),
    kind: z.string(),
    target: z.string(),
    on: z.string(),
    arg: z.string().optional(),
    effect: z.enum(TRIGGER_EFFECTS),
    fromWait: z.literal(true).optional(),
    addedTs: z.string(),
});

const triggerEventSchema = z.object({
    id: z.string(),
    label: z.string(),
    arg: z.enum(["user", "state"]).optional(),
});

export const triggersResultSchema = z.object({
    rows: z.array(
        z.object({
            item: z.string(),
            project: z.string(),
            title: z.string(),
            def: triggerDefSchema,
            label: z.string(),
            url: z.string().optional(),
            state: z.object({
                lastCheckTs: z.string().nullable(),
                nextCheckTs: z.string().nullable(),
                failures: z.number().int(),
                lastError: z.string().nullable(),
            }),
        })
    ),
    kinds: z.array(z.object({ id: z.string(), label: z.string(), events: z.array(triggerEventSchema) })),
    scheduled: z.boolean().nullable(),
    settings: z.object({
        everyMinutes: z.number().int(),
        onBattery: z.enum(TRIGGER_BATTERY_MODES),
        batteryEveryMinutes: z.number().int(),
    }),
    // Reminders (w_q6oyrv10, w_uaw57n2p): the machine's setting of each reminder.
    reminders: z.object({
        due: z.object({ enabled: z.boolean(), hour: z.number().int() }),
        wait: z.object({ enabled: z.boolean(), afterDays: z.number().int() }),
        calls: z.object({ hold: z.boolean() }),
    }),
});

/** A value of one machine setting: a switch, a number of minutes, hours or days, or the battery mode. */
export const machineSettingValueSchema = z.union([
    z.boolean(),
    z.number(),
    z.string(),
    z.array(z.union([z.number(), z.string()])),
]);

const pathKind = z.enum(PATH_KINDS);
const pathOpenerId = z.enum(PATH_OPENER_IDS);

/** What `openers` answers: the apps that open a path of this Mac from a link, and the opener of each kind of path. */
export const openersResultSchema = z.object({
    home: z.string(),
    openers: z.array(
        z.object({
            id: pathOpenerId,
            label: z.string(),
            opens: z.array(pathKind),
            open: z.string().optional(),
            openAtLine: z.string().optional(),
            off: z.string().optional(),
        })
    ),
    defaults: z.object({ note: pathOpenerId, code: pathOpenerId, folder: pathOpenerId, file: pathOpenerId }),
    /** The first checkout of each project the machine file names: a path with no start ("src/a.ts:3") is in it. */
    roots: z.record(z.string(), z.string()),
});

/** `machineSet`: the setting, its value before (null: the default applied) and after, and the file it wrote. */
export const machineSetResultSchema = z.object({
    path: z.enum(MACHINE_SETTING_PATHS),
    from: machineSettingValueSchema.nullable(),
    to: machineSettingValueSchema.nullable(),
    file: z.string(),
});

/** `triggersInstall`: the daemon task of the trigger checks, and whether it is registered after the call. */
export const triggersInstallResultSchema = z.object({
    task: z.string(),
    installed: z.boolean(),
    every: z.string(),
    command: z.string(),
});

/**
 * `triggersUninstall`: the daemon task of the trigger checks, whether it is registered after the call (a dry run: now)
 * and whether this call removed it.
 */
export const triggersUninstallResultSchema = z.object({
    task: z.string(),
    installed: z.boolean(),
    removed: z.boolean(),
});

export const triggerRunReportSchema = z.object({
    at: z.string(),
    power: z.enum(["ac", "battery", "unknown"]),
    dryRun: z.boolean(),
    checked: z.number().int(),
    fired: z.array(z.object({ item: z.string(), trigger: z.string(), text: z.string() })),
    failed: z.array(z.object({ item: z.string(), trigger: z.string(), error: z.string() })),
    skipped: z.array(z.object({ reason: z.enum(TRIGGER_SKIP_REASONS), count: z.number().int() })),
    // Reminders (w_q6oyrv10): told by this run, or that a dry run would tell.
    reminded: z.array(z.object({ item: z.string(), reminder: z.enum(REMINDER_IDS), text: z.string() })),
});

/** The reply envelope every door returns (`Reply<T>` in `src/utils/output/reply.ts`). */
export function replySchemaOf<TData extends z.ZodType>(data: TData) {
    return z.object({
        v: z.literal(1),
        verb: z.string(),
        ok: z.boolean(),
        data: data.optional(),
        diagnostics: z.array(
            z.object({
                code: z.string(),
                severity: z.enum(["error", "warning", "info"]),
                message: z.string(),
                field: z.string().optional(),
                data: z.unknown().optional(),
            })
        ),
        next: z.array(nextActionSchema),
        dryRun: z.literal(true).optional(),
        receipt: z
            .object({
                requestId: z.string().optional(),
                changes: z.array(z.number()),
                subjects: z.array(z.string()).optional(),
                replayed: z.boolean(),
            })
            .optional(),
    });
}

export const notifyConfigChangeSchema = z.object({
    path: z.string(),
    type,
    action: z.enum(NOTIFY_ACTIONS),
    from: notifyRuleSchema.nullable(),
    to: notifyRuleSchema.nullable(),
});

export const configSetResultSchema = z.object({
    changed: z.array(notifyConfigChangeSchema),
    file: z.string(),
});

const layerTrail = z.array(z.object({ layer: z.string(), value: z.unknown().optional() }));

/** `config`: per type, its field rules and write roles (values of any shape) and its notify levels (typed). */
export const configResultSchema = z.object({
    project: z.string(),
    sources: z.array(z.object({ layer: z.string(), path: z.string().nullable() })),
    rows: z.array(
        z.object({
            type,
            fields: z.array(
                z.object({
                    field: z.string(),
                    resolved: z.object({ value: z.unknown(), from: z.string(), layers: layerTrail }),
                })
            ),
            writes: z.array(
                z.object({
                    verb: z.string(),
                    resolved: z.object({ value: z.unknown(), from: z.string(), layers: layerTrail }),
                })
            ),
            overrides: z.array(
                z.object({
                    verb: z.string(),
                    resolved: z.object({ value: z.unknown(), from: z.string(), layers: layerTrail }),
                })
            ),
            notify: z.array(
                z.object({
                    action: z.enum(NOTIFY_ACTIONS),
                    resolved: z.object({
                        level: z.enum(NOTIFY_LEVELS),
                        from: z.string(),
                        layers: z.array(z.object({ layer: z.string(), value: z.enum(NOTIFY_LEVELS).optional() })),
                    }),
                    editor: z
                        .object({
                            level: z.enum(NOTIFY_LEVELS),
                            from: z.string(),
                            builtInLevel: z.enum(NOTIFY_LEVELS),
                            minSeverity: z.enum(SEVERITIES).optional(),
                            repoPath: z.string().nullable(),
                            layers: z.array(
                                z.object({
                                    layer: z.string(),
                                    value: z.enum(NOTIFY_LEVELS).optional(),
                                    rule: notifyRuleSchema.nullable(),
                                    wildcard: z.boolean(),
                                    fallback: z.enum(NOTIFY_LEVELS).optional(),
                                })
                            ),
                        })
                        .optional(),
                })
            ),
        })
    ),
});

/** One agent session by name (`sessions`, work UX round 4): see `sessions.ts`. */
export const sessionRowSchema = z.object({
    sessionId: z.string(),
    harness: z.string(),
    harnessLabel: z.string().nullable(),
    title: z.string().nullable(),
    project: z.string().nullable(),
    model: z.string().nullable(),
    lastAt: z.string(),
    live: z.boolean().nullable(),
    items: z.number().int(),
    projects: z.array(z.string()),
});

export const sessionsResultSchema = z.object({ sessions: z.array(sessionRowSchema), truncated: z.boolean() });

// Hosted mode (w_ht2rt8jm): the ten methods of people, connections and the host.
const access = z.enum(ACCESS_LEVELS);

export const personSchema = z.object({
    id: z.string(),
    handle: z.string(),
    name: z.string(),
    access,
    createdTs: z.string(),
    revokedTs: z.string().nullable(),
});

export const aboutSchema = z.object({
    api: z.literal(1),
    store: z.discriminatedUnion("kind", [
        z.object({ kind: z.literal("local") }),
        z.object({ kind: z.literal("server"), url: z.string() }),
    ]),
    person: z.object({ id: z.string(), handle: z.string(), name: z.string(), access }).nullable(),
    /** Each capability the host lacks, with the sentence a client shows. */
    cannot: z.record(z.string(), z.string()),
    /** Each method the caller would be refused, with the reason. */
    refused: z.record(z.string(), z.enum(["NO_CAPABILITY", "NO_ACCESS", "HUMAN_ONLY"])),
});

export const peopleResultSchema = z.object({ people: z.array(personSchema) });
export const personResultSchema = z.object({ person: personSchema });

const connectorWaySchema = z.object({
    id: z.string(),
    label: z.string(),
    detail: z.string().optional(),
    ready: z.boolean(),
    inUse: z.boolean(),
    needs: z.array(z.enum(CAPABILITIES)),
});

export const connectorShownSchema = z.object({
    enabled: z.boolean(),
    status: z.string(),
    ways: z.array(connectorWaySchema),
    /** The connector's settings; a secure reference is `{ type: "secure", saved }`, never its value. */
    settings: z.record(z.string(), z.unknown()),
    /** Paired items of the project that wait to be sent; absent while the sync is off. */
    waiting: z.number().optional(),
});

export const connectorCheckSchema = z.object({
    way: z.string(),
    enabled: z.boolean(),
    status: z.string(),
    reached: z.string().optional(),
});

const remoteItemSchema = z.object({
    remoteKey: z.string(),
    title: z.string().optional(),
    body: z.string().optional(),
    type: type.optional(),
    state: state.optional(),
    status: z.string().optional(),
    severity: z.enum(SEVERITIES).optional(),
    tags: z.array(z.string()).optional(),
    labels: z.array(z.string()).optional(),
    parentKey: z.string().nullable().optional(),
});

export const outsideResultSchema = z.object({
    pairings: z.array(
        z.object({
            connector: z.string(),
            remoteKey: z.string(),
            url: z.string().optional(),
            fetchedTs: z.string(),
            remote: remoteItemSchema.nullable(),
            problem: z.string().optional(),
        })
    ),
});
