/** The saved section, the last read, the outbox and the results of the methods. Only zod: the web bundle loads the method table. */
import { z } from "zod";

/** allow: it goes out at once. ask: the owner answers for each text. */
export const APPROVAL_LEVELS = ["allow", "ask", "off"] as const;

/**
 * Where the words go that a model reads. Each one bills in another way, so a reader that costs money for each call says
 * `paid` in the choice itself. Without it, a metered account is refused before anything is sent.
 */
export const readerSchema = z.discriminatedUnion("by", [
    z.strictObject({ by: z.literal("off") }),
    /** An AI account of the owner. With no account named, a window asks once which subscription may read. */
    z.strictObject({
        by: z.literal("account"),
        account: z.string().min(1).optional(),
        model: z.string().min(1).optional(),
        paid: z.literal(true).optional(),
    }),
    /** The ai-proxy of this Mac, with a model id as `tools ai-proxy models` prints it. */
    z.strictObject({ by: z.literal("proxy"), model: z.string().min(1), paid: z.literal(true).optional() }),
    /** Jev says yes or no and writes no title. Each call costs money. */
    z.strictObject({ by: z.literal("jev"), paid: z.literal(true) }),
]);
export type Reader = z.output<typeof readerSchema>;

export const ABOUT_MAX = 1_000;
/** The same for every integration. */
export const aiSchema = z.strictObject({
    /** Absent: what the integration says itself. */
    reader: readerSchema.optional(),
    /** One call reads up to 25 lines. */
    callsPerDay: z.number().int().min(1).max(500).default(40),
    /** What matters to the owner, in his words. The model reads it with every call. */
    about: z.string().max(ABOUT_MAX).default(""),
    /** The model also reads his notes about himself (`tools brain notes`), when they are open to models. */
    notes: z.boolean().default(true),
});
export type AiConfig = z.output<typeof aiSchema>;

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
    ai: aiSchema.prefault({}),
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
    /** The run ended at its page limit with more to read, so the next one is due at once. */
    behind: z.boolean().optional(),
    /** The reader that waits for a yes in a window, as JSON, and when it asked. Another reader is asked at once. */
    asked: z.string().optional(),
    askedAt: z.string().optional(),
    /** So many runs in a row got an answer that does not read. */
    unreadable: z.number().optional(),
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
    /** The model that reads for it, with the calls of today. chosen: the owner picked it. null: it has no work for one. */
    ai: z
        .object({
            reader: readerSchema,
            chosen: z.boolean(),
            /** What a model does here, for the person who chooses one. */
            does: z.string(),
            callsPerDay: z.number(),
            today: z.number(),
            about: z.string(),
            /** It also reads what the owner wrote about himself. */
            notes: z.boolean(),
        })
        .nullable(),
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

/** A reader that this Mac can use now. */
export const readerOptionSchema = z.object({
    reader: readerSchema,
    title: z.string(),
    /** plan: a subscription that is paid anyway. money: each call costs. */
    costs: z.enum(["nothing", "plan", "money"]),
    note: z.string().nullable(),
});
export type ReaderOption = z.output<typeof readerOptionSchema>;
export const readersResultSchema = z.object({ readers: z.array(readerOptionSchema) });
export type ReadersResult = z.output<typeof readersResultSchema>;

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
            /** busy: when the lock of the other run ends by itself, also when that run was killed. */
            until: z.string().optional(),
            /** Nobody named a place, and `problem` says only that. */
            nothingNamed: z.literal(true).optional(),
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
