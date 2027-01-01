/**
 * The shapes of the work rules: the machine file `~/.genesis-tools/work/config.json` and the `work` section of a
 * repository's `genesis-tools.config.json`. A shape on disk changes only through a migration of this file.
 */
import { PATH_KINDS, PATH_OPENER_IDS } from "@genesiscz/utils/app-links/path-links";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import { FIELD_NAMES } from "../model/item";
import { ITEM_TYPES, type ItemType, ROLES, type Role, SEVERITIES, type Severity } from "../model/vocab";
import { REMINDER_LIMITS, TRIGGER_BATTERY_MODES, TRIGGER_MINUTES } from "../triggers/types";
import { weekSettingsSchema } from "../week/shapes";

export const WORK_CONFIG_VERSION = 2;
export const REPO_WORK_VERSION = 1;

/** The fields a rule may name: the item's own columns and its `fields`. */
export const RULE_FIELDS = ["title", "body", "acceptance", "severity", "for", ...FIELD_NAMES] as const;
export type RuleField = (typeof RULE_FIELDS)[number];

/** The writes a role rule governs. `reference` is a link, or an edit that only moves the item under another parent. */
export const WRITE_VERBS = [
    "spot",
    "comment",
    "log",
    "reference",
    "claim",
    "release",
    "finish",
    "edit",
    "drop",
    "accept",
    "reopen",
] as const;
export type WriteVerb = (typeof WRITE_VERBS)[number];

export const NOTIFY_ACTIONS = [
    "spotted",
    "accepted",
    "claimed",
    "fixed",
    "finished",
    "reopened",
    "reopen-undelivered",
    "dropped",
    "commented",
    "sync-held",
    "sync-failed",
    // Last: the generated Swift enum numbers its cases by position.
    "triggered",
    // Reminders (w_q6oyrv10, w_uaw57n2p), appended after triggered for the same reason.
    "due",
    "wait-nudge",
    // A new critical item that somebody else found: told apart from the other finds, so it can have a level of its own.
    "urgent",
] as const;
export type NotifyAction = (typeof NOTIFY_ACTIONS)[number];
export const NOTIFY_LEVELS = ["off", "list", "inbox", "banner"] as const;
export type NotifyLevel = (typeof NOTIFY_LEVELS)[number];
export const NOTIFY_SURFACES = ["hub", "widget"] as const;
export type NotifySurface = (typeof NOTIFY_SURFACES)[number];

const levelSchema = z.enum(["required", "recommended", "optional"]);
const fieldRuleSchema = z.object({ level: levelSchema, measure: z.string().optional() });
const roleRuleSchema = z.union([z.literal("anyone"), z.array(z.enum(ROLES))]);
const typeKey = z.union([z.enum(ITEM_TYPES), z.literal("*")]);

const typeRulesSchema = z.object({
    fields: z.partialRecord(z.enum(RULE_FIELDS), fieldRuleSchema).optional(),
    writes: z.partialRecord(z.enum(WRITE_VERBS), roleRuleSchema).optional(),
    /** Who may do a write that the `writes` rule of that verb refuses, with `--override "<why>"`. */
    overrides: z.partialRecord(z.enum(WRITE_VERBS), roleRuleSchema).optional(),
});

const routingRuleSchema = z.object({
    when: z
        .object({
            type: z.array(z.enum(ITEM_TYPES)).optional(),
            minSeverity: z.enum(SEVERITIES).optional(),
            existedBefore: z.boolean().optional(),
            production: z.boolean().optional(),
        })
        .optional(),
    // biome-ignore lint/suspicious/noThenProperty: the routing rule's shape is { when, then }, a key of the saved config
    then: z.object({
        under: z.string().optional(),
        accept: z.boolean().optional(),
        notify: z.enum(NOTIFY_LEVELS).optional(),
    }),
});

export const notifyRuleSchema = z.union([
    z.enum(NOTIFY_LEVELS),
    z.object({ level: z.enum(NOTIFY_LEVELS), minSeverity: z.enum(SEVERITIES) }),
]);

export const projectRulesSchema = z.object({
    types: z.partialRecord(typeKey, typeRulesSchema).optional(),
    routing: z.object({ spotted: z.array(routingRuleSchema).optional() }).optional(),
    notify: z.partialRecord(typeKey, z.partialRecord(z.enum(NOTIFY_ACTIONS), notifyRuleSchema)).optional(),
    /** Each connector owns the shape of its own section (P5); here it is only an object. */
    connectors: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
});

const surfaceRulesSchema = projectRulesSchema.pick({ notify: true }).strict();

const triggerMinutesSchema = z.number().int().min(TRIGGER_MINUTES.min).max(TRIGGER_MINUTES.max);

/** How often this Mac polls the triggers of its work items; each key falls back to DEFAULT_TRIGGER_SETTINGS. */
export const triggerSettingsSchema = z.object({
    everyMinutes: triggerMinutesSchema.optional(),
    onBattery: z.enum(TRIGGER_BATTERY_MODES).optional(),
    batteryEveryMinutes: triggerMinutesSchema.optional(),
});

/** The reminders this Mac tells (w_q6oyrv10, w_uaw57n2p), one key per reminder; a missing key takes its default. */
export const reminderSettingsSchema = z.object({
    due: z
        .object({
            enabled: z.boolean().optional(),
            hour: z.number().int().min(REMINDER_LIMITS.hour.min).max(REMINDER_LIMITS.hour.max).optional(),
        })
        .optional(),
    wait: z
        .object({
            enabled: z.boolean().optional(),
            afterDays: z
                .number()
                .int()
                .min(REMINDER_LIMITS.afterDays.min)
                .max(REMINDER_LIMITS.afterDays.max)
                .optional(),
        })
        .optional(),
    calls: z.object({ hold: z.boolean().optional() }).optional(),
});

export const workConfigFileSchema = z.object({
    version: z.literal(WORK_CONFIG_VERSION),
    machine: z
        .object({
            prefix: z.string().optional(),
            triggers: triggerSettingsSchema.optional(),
            reminders: reminderSettingsSchema.optional(),
            /** The working hours that a week is planned into. */
            week: weekSettingsSchema.optional(),
            /** How a link to a thing of this Mac opens. `paths`: the opener of each kind of path (a note, source, a folder, another file). */
            links: z
                .object({ paths: z.partialRecord(z.enum(PATH_KINDS), z.enum(PATH_OPENER_IDS)).optional() })
                .optional(),
        })
        .optional(),
    global: z.object({ rules: projectRulesSchema.optional() }).optional(),
    projects: z
        .record(
            z.string(),
            z.object({
                roots: z.array(z.string()).optional(),
                prefix: z.string().optional(),
                rules: projectRulesSchema.optional(),
                surfaces: z.partialRecord(z.enum(NOTIFY_SURFACES), surfaceRulesSchema).optional(),
            })
        )
        .optional(),
});

export const repoWorkSectionSchema = z.object({
    version: z.literal(REPO_WORK_VERSION),
    key: z.string().optional(),
    prefix: z.string().optional(),
    rules: projectRulesSchema.optional(),
});

export type FieldRule = z.infer<typeof fieldRuleSchema>;
export type RoleRule = z.infer<typeof roleRuleSchema>;
export type TypeRules = z.infer<typeof typeRulesSchema>;
export type RoutingRule = z.infer<typeof routingRuleSchema>;
export type NotifyRule = z.infer<typeof notifyRuleSchema>;
export type ProjectRules = z.infer<typeof projectRulesSchema>;
export type WorkConfigFile = z.infer<typeof workConfigFileSchema>;
export type RepoWorkSection = z.infer<typeof repoWorkSectionSchema>;

/** Pure: one step of the shape. `run` gets the raw object of version `from` and returns version `to`. */
export interface WorkConfigMigration {
    from: number;
    to: number;
    id: string;
    describe: string;
    run(raw: Record<string, unknown>): Record<string, unknown>;
}

export const WORK_CONFIG_MIGRATIONS: readonly WorkConfigMigration[] = [
    {
        from: 1,
        to: 2,
        id: "project-surface-notify",
        describe: "Each project can override notification levels for the hub and widget.",
        // Version 1 had no surface preferences. An absent override inherits the project's level.
        run: (raw) => raw,
    },
];

export type MigrateResult =
    | { ok: true; raw: Record<string, unknown>; migrated: string[] }
    | { ok: false; newer: number }
    | { ok: false; problem: string };

/** Runs each migration whose `from` matches, in order. A second run changes nothing; a newer version is not guessed. */
export function migrateWorkConfig(
    raw: unknown,
    chain: readonly WorkConfigMigration[] = WORK_CONFIG_MIGRATIONS,
    current: number = WORK_CONFIG_VERSION
): MigrateResult {
    const object = z.record(z.string(), z.unknown()).safeParse(raw);

    if (!object.success) {
        return { ok: false, problem: "the file is not a JSON object" };
    }

    let doc: Record<string, unknown> = object.data;
    // Only a missing version means the first shape: "3" must not be migrated, and rewritten, as version 1.
    if (doc.version !== undefined && (typeof doc.version !== "number" || !Number.isInteger(doc.version))) {
        return { ok: false, problem: `"version" is not a whole number: ${SafeJSON.stringify(doc.version)}` };
    }

    let version = typeof doc.version === "number" ? doc.version : 1;
    const migrated: string[] = [];

    if (version > current) {
        return { ok: false, newer: version };
    }

    for (const step of chain) {
        if (step.from === version && step.to <= current) {
            doc = { ...step.run(doc), version: step.to };
            version = step.to;
            migrated.push(step.id);
        }
    }

    return { ok: true, raw: { ...doc, version }, migrated };
}

export type { ItemType, Role, Severity };
