/** The saved section, the last read, the outbox and the results of the methods. Only zod: the web bundle loads the method table. */
import { z } from "zod";

/** allow: it goes out at once. ask: the owner answers for each text. */
export const APPROVAL_LEVELS = ["allow", "ask", "off"] as const;

/** One section. Off until a person turns it on and names a project. */
export const integrationConfigSchema = z.strictObject({
    enabled: z.boolean().default(false),
    /** The local project for everything that has no better one. */
    project: z.string().min(1),
    /** The first day that is read. */
    from: z.iso.date(),
    /** Scope of the source to work project: `{ "shop-web": { "project": "Shop", "from": "2027-01-02" } }`. */
    scopes: z.record(z.string(), z.strictObject({ project: z.string().min(1), from: z.iso.date() })).default({}),
    settings: z.record(z.string(), z.unknown()).default({}),
    /** One level for each outside action. An action with no key asks. */
    approvals: z.record(z.string(), z.enum(APPROVAL_LEVELS)).default({}),
    /** The owner's words that an agent acted on when it last changed this section. */
    ownerSaid: z.strictObject({ words: z.string(), at: z.iso.datetime() }).optional(),
});
export type IntegrationConfig = z.output<typeof integrationConfigSchema>;

/**
 * asked: it waits for the owner's answer. sending: on its way, or nobody knows whether it arrived. lapsed: the question
 * got no answer that counts. A failed or lapsed text can be sent again; no other one.
 */
export const OUTBOX_STATES = ["asked", "sending", "sent", "failed", "declined", "lapsed"] as const;
export type OutboxState = (typeof OUTBOX_STATES)[number];

/** One text that goes out for an item. The text itself is not in it, and it leaves the store with the send. */
export const outboxRowSchema = z.object({
    id: z.string(),
    integration: z.string(),
    action: z.string(),
    item: z.string(),
    /** Where it goes: "acme/web#12". */
    place: z.string(),
    state: z.enum(OUTBOX_STATES),
    /** The address of what was sent, or why it was not. */
    note: z.string().nullable(),
    /** The last change of the state. */
    ts: z.string(),
});
export type OutboxRow = z.output<typeof outboxRowSchema>;

export const replyResultSchema = z.object({
    dryRun: z.boolean(),
    /** What goes out, word for word. */
    text: z.string(),
    /** Where it goes. */
    place: z.string(),
    /** null: a dry run. */
    out: outboxRowSchema.nullable(),
});
export type ReplyResult = z.output<typeof replyResultSchema>;
export const outboxResultSchema = z.object({ rows: z.array(outboxRowSchema) });
export type OutboxResult = z.output<typeof outboxResultSchema>;

export const INTAKE_OUTCOMES = ["ran", "off", "not-due", "busy", "blocked", "failed", "reads-nothing"] as const;
export type IntakeOutcome = (typeof INTAKE_OUTCOMES)[number];

/** What the last run that read something did: "14:05: 3 filed, 2 without a named person". */
export const lastReadSchema = z.object({
    at: z.string(),
    read: z.number(),
    made: z.number(),
    known: z.number(),
    counts: z.record(z.string(), z.number()),
    /** The scopes that were there and that nobody named. */
    unnamed: z.array(z.string()),
});
export type LastRead = z.output<typeof lastReadSchema>;

export const integrationRowSchema = z.object({
    id: z.string(),
    label: z.string(),
    privacy: z.enum(["work", "personal"]),
    enabled: z.boolean(),
    /** The project of its items; null while nobody set it up. */
    project: z.string().nullable(),
    from: z.string().nullable(),
    scopes: integrationConfigSchema.shape.scopes,
    /** What it files can end by itself: it arms a trigger, which the daemon task of the triggers looks at. */
    watches: z.boolean(),
    settings: z.record(z.string(), z.unknown()),
    /** What it can send outside, each with its level. */
    actions: z.array(z.object({ id: z.string(), title: z.string(), level: z.enum(APPROVAL_LEVELS) })),
    /** The start of the last run, and how it ended. */
    lastRun: z.string().nullable(),
    outcome: z.string().nullable(),
    /** Why it reads nothing: the last refusal, or a section of the file that does not parse. */
    problem: z.string().nullable(),
    /** Runs that failed one after the other. */
    failures: z.number(),
    /** The day of a read from further back that did not reach the end yet. */
    since: z.string().nullable(),
    lastRead: lastReadSchema.nullable(),
});
export type IntegrationRow = z.output<typeof integrationRowSchema>;

export const integrationsResultSchema = z.object({
    scheduled: z.boolean().nullable(),
    integrations: z.array(integrationRowSchema),
});
export type IntegrationsResult = z.output<typeof integrationsResultSchema>;

export const integrationUseResultSchema = z.object({ integration: integrationRowSchema, file: z.string() });
export type IntegrationUseResult = z.output<typeof integrationUseResultSchema>;

export const intakeRunResultSchema = z.object({
    dryRun: z.boolean(),
    reports: z.array(
        z.object({
            integration: z.string(),
            outcome: z.enum(INTAKE_OUTCOMES),
            read: z.number(),
            made: z.number(),
            known: z.number(),
            /** What was left out, by reason. */
            counts: z.record(z.string(), z.number()),
            /** The scopes that were there and that nobody named. */
            unnamed: z.array(z.string()),
            problem: z.string().nullable(),
            fix: z.object({ command: z.string(), sentence: z.string() }).nullable(),
            /** A dry run: what a real one would file. */
            preview: z.array(
                z.object({
                    title: z.string(),
                    project: z.string(),
                    place: z.string(),
                    at: z.string(),
                    waitsFor: z.string().optional(),
                })
            ),
        })
    ),
});
export type IntakeRunResult = z.output<typeof intakeRunResultSchema>;
