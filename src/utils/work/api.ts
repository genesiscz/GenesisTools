/**
 * The one method table of the work store. The CLI (`tools work`), the MCP tools `work_*`, the REPL global `work` and
 * the `work` area of the actions registry are all made from it. Params stay flat, so each key is one CLI flag.
 */
import { defineApi, defineMethod } from "@genesiscz/utils/api-descriptor";
import { workTemplatesCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { z } from "zod";
import { agentsResultSchema, startAgentResultSchema } from "./agents/shapes";
import { AI_RUN_KINDS, AI_RUN_OUTCOMES, aiUsageResultSchema } from "./ai-usage/shapes";
import { PAIRING_STATES, SYNCED_FACTS } from "./connectors/types";
import {
    APPROVAL_LEVELS,
    aiSchema,
    intakeRunResultSchema,
    integrationsResultSchema,
    integrationUseResultSchema,
    outboxResultSchema,
    readerSchema,
    readersResultSchema,
    replyResultSchema,
} from "./integrations/shapes";
import { ITEM_STATES, ITEM_TYPES, LINK_KINDS, LOG_RESULTS, SEVERITIES, WAIT_KINDS } from "./model/vocab";
import { ACCESS_LEVELS } from "./people/types";
import { REMINDER_LANGUAGES, REMINDER_TONES } from "./reminder/text";
import {
    ROUTINE_READS,
    ROUTINE_TARGETS,
    routineClockSchema,
    routineDaysSchema,
    routineMinutesSchema,
    routineReadSchema,
    routineSetResultSchema,
    routinesResultSchema,
    routinesRunResultSchema,
} from "./routines/shapes";
import { NOTIFY_ACTIONS, NOTIFY_LEVELS, NOTIFY_SURFACES, notifyRuleSchema } from "./rules/config";
import { MACHINE_SETTING_PATHS, TRIGGER_EFFECTS } from "./triggers/types";
import { weekAcceptResultSchema, weekResultSchema } from "./week/shapes";
import {
    aboutSchema,
    changesResultSchema,
    configResultSchema,
    configSetResultSchema,
    connectorCheckSchema,
    connectorShownSchema,
    countResultSchema,
    facetsSchema,
    listRowSchema,
    machineSetResultSchema,
    machineSettingValueSchema,
    openersResultSchema,
    outlineResultSchema,
    outsideResultSchema,
    peopleResultSchema,
    personResultSchema,
    personWaitsSchema,
    reminderDraftResultSchema,
    reminderWriteResultSchema,
    sessionsResultSchema,
    sprintDeleteResultSchema,
    sprintSetResultSchema,
    sprintsResultSchema,
    tagDeleteResultSchema,
    tagRenameResultSchema,
    tagSetResultSchema,
    tagsResultSchema,
    treeResultSchema,
    triageRowSchema,
    triggerRunReportSchema,
    triggersInstallResultSchema,
    triggersResultSchema,
    triggersUninstallResultSchema,
    uiGetResultSchema,
    uiSetResultSchema,
    watchingResultSchema,
    watchResultSchema,
} from "./wire";

const ref = z.string().min(1).describe("an id (w_…, h_…) or <handoff>:<slot>");
const refs = z.array(z.string().min(1)).min(1).describe("ids or <handoff>:<slot>, comma-separated on the CLI");
const type = z.enum(ITEM_TYPES);
const severity = z.enum(SEVERITIES);
const reply = "Reply<T>: { v, verb, ok, data, diagnostics, next, receipt?, dryRun? }";
/** The words of a proof, for `finish --proof` and `proof-edit`: an agent reads them as the help of the field. */
const proofHelp =
    "markdown: the command, where it ran, the commit. Name MRs, commits and files as links ([!12](url), [abc1234](url), [File.ts:12](url)); a bare !12, #12, commit SHA or File.ts:12 is linked by the web only when it resolves";

const planParams = {
    start: z.string().optional().describe("the day the work starts, YYYY-MM-DD"),
    due: z.string().optional().describe("the day it is due, YYYY-MM-DD"),
    estimate: z.number().nonnegative().optional().describe("hours"),
};

/**
 * The plan of the tasks a handoff takes (w_otrhv5dg): each task without a value of its own gets this one, so the doors
 * that make a handoff give its tasks hours and days as add does.
 */
const taskPlanParams = {
    start: planParams.start.describe("the day each task starts, YYYY-MM-DD; a task with its own start keeps it"),
    due: planParams.due.describe("the day each task is due, YYYY-MM-DD; a task with its own due day keeps it"),
    estimate: planParams.estimate.describe("hours of each task; a task with its own estimate keeps it"),
};

const fieldParams = {
    where: z.string().optional().describe("where you saw it, path:line"),
    why: z.string().optional().describe("why it is wrong or matters"),
    userSees: z.string().optional().describe("what a user sees because of it"),
    cost: z.string().optional().describe("what it costs to do now; only when judged"),
};

/** The spotted fields of an add: the same names as spot. */
const spottedParams = {
    ...fieldParams,
    measured: z.string().optional().describe('"<number, unit, target>"'),
    production: z.boolean().optional().describe("a live user can hit it"),
};

/** The spotted fields of an edit; null clears one (--no-where on the CLI). */
const spottedPatch = {
    where: fieldParams.where
        .unwrap()
        .nullable()
        .optional()
        .describe("where you saw it, path:line; --no-where clears it"),
    why: fieldParams.why.unwrap().nullable().optional().describe("why it is wrong or matters; --no-why clears it"),
    userSees: fieldParams.userSees
        .unwrap()
        .nullable()
        .optional()
        .describe("what a user sees; --no-user-sees clears it"),
    cost: fieldParams.cost.unwrap().nullable().optional().describe("what it costs to do now; --no-cost clears it"),
    measured: z.string().nullable().optional().describe('"<number, unit, target>"; --no-measured clears it'),
    production: z.boolean().nullable().optional().describe("a live user can hit it"),
};

/** The wait and the close check of an add (spec WorkWaitsTriggers P2): six flat params, one CLI flag each. */
const waitParams = {
    waitingFor: z
        .string()
        .min(1)
        .optional()
        .describe("whom it waits for: a person, a role or a team (UX, alice), matched without case"),
    waitingWhat: z
        .enum(WAIT_KINDS)
        .optional()
        .describe("what it waits for: answer (default), review, decision, merge, deploy, other"),
    waitingNote: z.string().optional().describe("what exactly it waits for"),
    waitingLink: z.string().optional().describe("what it waits on, as a URL: the MR or PR of a review"),
    closeCheck: z.string().optional().describe("how to verify it can be closed, markdown"),
    closeCheckCommand: z
        .string()
        .optional()
        .describe("shell text that verifies it; only the CLI runs it (finish --run-check, on a terminal)"),
};

/** The same six of an edit; null clears one (--no-waiting-for clears the whole wait). */
const waitPatch = {
    waitingFor: waitParams.waitingFor
        .unwrap()
        .nullable()
        .optional()
        .describe("whom it waits for; --no-waiting-for clears the wait"),
    waitingWhat: waitParams.waitingWhat
        .unwrap()
        .nullable()
        .optional()
        .describe("what it waits for: answer, review, decision, merge, deploy, other"),
    waitingNote: z.string().nullable().optional().describe("what exactly it waits for; --no-waiting-note clears it"),
    waitingLink: z.string().nullable().optional().describe("what it waits on, as a URL; --no-waiting-link clears it"),
    closeCheck: z.string().nullable().optional().describe("how to verify it can be closed; --no-close-check clears it"),
    closeCheckCommand: z
        .string()
        .nullable()
        .optional()
        .describe("shell text that verifies it; --no-close-check-command clears only the command"),
};

// Assignee (w_vzmvwho2): who should do it, distinct from the worker who claimed it.
const assigneeParam = z
    .string()
    .min(1)
    .optional()
    .describe(
        "who should do it: a person, a role, a team, or me (the owner, or this session); the worker is who claims it"
    );
const assigneePatch = z.string().nullable().optional().describe("who should do it, or me; --no-assignee clears it");
/**
 * Tell a session given the item (w_avqbr4be): on by default, so a session that becomes the assignee hears of it once.
 */
const tellParam = z
    .boolean()
    .optional()
    .describe(
        "tell a session that becomes the assignee, once, with the item's title and ref (default true); false sets it without a message"
    );

const ifRev = z
    .number()
    .int()
    .nonnegative()
    .optional()
    .describe("the revision you read; a change since then refuses the write with REV_CONFLICT and writes nothing");

/** Each value of a filter is one bound value of the query, and SQLite limits how many one query binds. */
const MAX_FILTER_VALUES = 500;
const manyValues = z.array(z.string()).max(MAX_FILTER_VALUES);
const oneOrMany = z.union([z.string(), manyValues]);

/** The filters list and outline share (UX round P3); a string of one value or a comma list, or an array. */
const readFilters = {
    projects: manyValues.optional().describe("any of these projects"),
    tag: oneOrMany.optional().describe("a tag, without case; several: any of them (all with --tag-mode all)"),
    tagMode: z.enum(["any", "all"]).optional(),
    notTag: manyValues.optional().describe("none of these tags"),
    worker: oneOrMany
        .optional()
        .describe(
            "the last worker: me (for an owner: every item an owner worked last), none, or a session id; several: any"
        ),
    ready: z.boolean().optional().describe("open or reopened, unclaimed, not blocked, no open item below it"),
    blocked: z
        .boolean()
        .optional()
        .describe("an open item blocks it (a blocks link from it), or an MR, PR or ADO item does (block)"),
    createdAfter: z.string().optional().describe("created at or after this day or time (ISO)"),
    createdBefore: z.string().optional().describe("created before this day or time (ISO)"),
    createdBy: oneOrMany
        .optional()
        .describe("who created it: me, owner (any owner), agent (any agent) or a session id; several: any"),
    waitingFor: oneOrMany
        .optional()
        .describe("whom it waits for, without case: any (every waiting item), none (no wait) or a who; several: any"),
    waitingWhat: z.array(z.enum(WAIT_KINDS)).optional().describe("what it waits for: answer, review, decision, …"),
    assignee: oneOrMany
        .optional()
        .describe(
            "who should do it, without case: me, any (every assigned item), none (no assignee) or a name; several: any"
        ),
    // About a person (w_o3zg6wel): what a person mention opens.
    about: oneOrMany
        .optional()
        .describe(
            "a person, without case: given to them, for them, waiting for them, or named by @name in its text or a comment; me; several: any"
        ),
    // Snooze (w_5ijkz4x5).
    snoozed: z
        .enum(["hide", "show", "only"])
        .optional()
        .describe("hide (default): leave out items snoozed until a later day; show: list them too; only: only those"),
    // Old waits (w_uaw57n2p): the list of the waits a nudge is about.
    waitingDays: z
        .number()
        .int()
        .min(0)
        .optional()
        .describe("only waits open at least this many days, e.g. 7 for the waits older than a week"),
};

/**
 * What list matches (w_5spr2xrb): count takes the same filters, so a count counts the rows a list with them gives.
 */
const listMatch = {
    project: z.string().optional().describe("the main checkout folder name"),
    under: z.string().optional().describe("members of a handoff, or children of an item"),
    deep: z.boolean().optional().describe("with under: every level below it"),
    top: z.boolean().optional().describe("only the tops of the tree: no parent, in no handoff"),
    q: z.string().optional().describe("words of the title or the body, or a part of a ref"),
    spottedIn: z.string().optional().describe("items spotted during this handoff or one of its tasks"),
    state: z.array(z.enum(ITEM_STATES)).optional(),
    type: z.array(type).optional(),
    severity: z.array(severity).optional(),
    due: z.enum(["none", "any"]).optional().describe("none: only items with no due day; any: only items with one"),
    start: z.enum(["none", "any"]).optional().describe("none: only items with no start day; any: only items with one"),
    since: z.string().optional().describe("last changed at or after this time (ISO)"),
    until: z.string().optional().describe("last changed at or before this time (ISO)"),
    ...readFilters,
};

const pairingFilter = z.array(z.enum(PAIRING_STATES)).optional();

export const workMethods = {
    list: defineMethod({
        name: "list",
        params: z.object({
            ...listMatch,
            fields: z
                .array(z.string())
                .optional()
                .describe(
                    "columns: ref,state,type,severity,worker,assignee,title,project,slot,parent,children,rank,due,tags,updated,created,waiting,rev"
                ),
            limit: z.number().int().positive().max(5000).optional(),
            after: z
                .string()
                .min(1)
                .optional()
                .describe(
                    "start after this item ref in the order of the list (creation order by default); incompatible with under and with order updated"
                ),
            byEvent: z
                .boolean()
                .optional()
                .describe(
                    "only the done items that an outside event ended (a merge, a given review); with since, only those ended at or after that time"
                ),
            order: z
                .enum(["created", "updated", "rank", "due"])
                .optional()
                .describe(
                    "created (default): oldest first, paged by after; updated: the last change first, each row with updated; rank: the manual order; due: the nearest due day first"
                ),
            pairing: pairingFilter.describe(
                "only items with a connector pairing in one of these states; each row carries those pairings"
            ),
        }),
        result: z.array(listRowSchema),
        resultName: `${reply}, data: { ref, state, type, severity?, worker?, title, project, slot?, updated?, pairings? }[]`,
        effect: "read",
        doc: "List items, one short row each, no bodies. count answers how many match the same filters.",
    }),
    count: defineMethod({
        name: "count",
        params: z.object({
            ...listMatch,
            pairing: pairingFilter.describe("only items with a connector pairing in one of these states"),
        }),
        result: countResultSchema,
        resultName: `${reply}, data: { count }`,
        effect: "read",
        doc: "How many items list gives for the same filters, without reading the rows and without the 5000 rows a list page holds at most.",
    }),
    projects: defineMethod({
        name: "projects",
        params: z.object({}),
        result: z.array(z.string()),
        resultName: `${reply}, data: string[]`,
        effect: "read",
        doc: "List the distinct projects that have work items.",
    }),
    openers: defineMethod({
        name: "openers",
        params: z.object({}),
        result: openersResultSchema,
        resultName: `${reply}, data: { home, openers: { id, label, opens, open?, openAtLine?, off? }[], defaults: { note, code, folder, file }, roots }`,
        effect: "read",
        doc: "How a path of this Mac opens from a link: every opener (Genesis Markdown, an editor, Finder, no link) with the kinds of path it opens and its link template ({path}, {line}) or why it opens nothing here, and the opener of each kind of path (machine.links.paths in the machine file, else the built-in one). The dashboard builds its file links from it.",
    }),
    show: defineMethod({
        name: "show",
        params: z.object({ ref, section: z.enum(["all", "body", "log", "refs", "context"]).optional() }),
        result: z.unknown(),
        resultName: `${reply}, data: { item, titleOutside?, refs: { out, in }, pointers, log, members?, ancestors, children, rollup? }`,
        effect: "read",
        doc: "One item with its references, pointers and work log.",
    }),
    tree: defineMethod({
        name: "tree",
        params: z.object({
            project: z.string().optional(),
            all: z.boolean().optional().describe("also finished containers"),
        }),
        result: treeResultSchema,
        resultName: `${reply}, data: { project, containers: { ref, type, state, title, open, total, pairings?, members }[], spotted: number }`,
        effect: "read",
        doc: "The open handoffs and epics of a project, their members and connector pairings, and the count of spotted items.",
    }),
    outline: defineMethod({
        name: "outline",
        params: z.object({
            project: z
                .string()
                .optional()
                .describe("one project; with none, every project (or --projects), each under a node of type project"),
            all: z.boolean().optional().describe("every project, each under a node of type project"),
            root: z.string().optional().describe("only this item and what is below it"),
            depth: z.number().int().positive().max(32).optional().describe("how many levels; default 8"),
            state: z.array(z.enum(ITEM_STATES)).optional(),
            type: z.array(type).optional(),
            severity: z.array(severity).optional(),
            ...readFilters,
            q: z.string().optional().describe("words of the title or the body, or a part of a ref"),
            closed: z.boolean().optional().describe("also done and dropped items"),
            order: z
                .enum(["rank", "created", "updated", "due"])
                .optional()
                .describe("the order of siblings: rank (default, the manual order), created, updated, due"),
            limit: z.number().int().positive().max(20000).optional(),
        }),
        result: outlineResultSchema,
        resultName: `${reply}, data: { project?, nodes: { ref, state, type, title, project, assignee?, key, above, via, depth, children, rollup: { total, open, states }, match, rank?, tags, for?, start?, due?, estimate?, updatedTs, createdTs, stateSinceTs, blockedBy, blocks, outsideBlockers?, ready, hours? }[], truncated, deeper? }`,
        effect: "read",
        doc: "The whole tree of a project, of every project (one node of type project above each), or of one item: every level in order, each node with its depth, the counts below it, blockers and readiness.",
    }),
    facets: defineMethod({
        name: "facets",
        params: z.object({
            project: z.string().optional().describe("one project; with none, every project"),
            projects: manyValues.optional().describe("these projects"),
            all: z.boolean().optional().describe("every project"),
            root: z.string().optional().describe("count this item and what is below it"),
        }),
        result: facetsSchema,
        resultName: `${reply}, data: { projects, states, types, severities, tags: { tag, count }[], workers: { worker, count }[], waiting, assignees }`,
        effect: "read",
        doc: "What the items of a project, or of one subtree, count per state, type, severity, tag and worker.",
    }),
    sessions: defineMethod({
        name: "sessions",
        params: z.object({
            project: z
                .string()
                .optional()
                .describe("only the sessions of this project: its items name them, or they ran in it"),
            q: z.string().optional().describe("a part of the title, the session id, the harness or the project"),
            live: z.boolean().optional().describe("only the sessions a live place answers for"),
            hours: z
                .number()
                .int()
                .positive()
                .max(720)
                .optional()
                .describe(
                    "how recent a session of the machine counts, and which ones are asked whether they live; default 24"
                ),
            limit: z.number().int().positive().max(500).optional().describe("default 100"),
        }),
        result: sessionsResultSchema,
        resultName: `${reply}, data: { sessions: { sessionId, harness, harnessLabel, title, project, model, lastAt, live, items, projects }[], truncated }`,
        effect: "read",
        doc: "The agent sessions by name, live ones first: the ones the store names (worker, maker, assignee) and the machine's recent ones, each with its title (for a session T3 Code runs, the title of its T3 thread), project, model, last activity and whether a live place answers for it. Bounded: never the whole history.",
    }),
    changes: defineMethod({
        name: "changes",
        params: z.object({
            project: z.string().optional(),
            projects: manyValues.optional(),
            item: z.string().optional().describe("only the changes of this item"),
            actor: z.string().optional().describe("owner, a session id, a session title or a harness"),
            kinds: manyValues.optional().describe("created, edited, moved, claimed, commented, logged, …"),
            since: z
                .union([
                    z.number().int().nonnegative(),
                    z
                        .string()
                        .refine((text) => /^\d+$/.test(text) || !Number.isNaN(Date.parse(text)), {
                            error: "neither a sequence number nor a time",
                        })
                        .meta({ examples: ["2026-11-17T12:00:00.000Z"] }),
                ])
                .optional()
                .describe("after this seq (a number), or at or after this time (ISO)"),
            before: z.number().int().positive().optional().describe("before this seq: the next page"),
            limit: z.number().int().positive().max(500).optional().describe("default 100"),
            follow: z
                .boolean()
                .optional()
                .describe("with since and no before: the oldest matches first, to read on from head"),
        }),
        result: changesResultSchema,
        resultName: `${reply}, data: { changes: { seq, ts, item, project, kind, actor, surface?, request?, summary, data?, title?, outside?, toTitle?, session? }[], head }`,
        effect: "read",
        doc: "The journal across projects, newest first, with one summary line per change; head is the cursor for the next since. A since read cut at its limit gives the newest matches; with follow it gives the oldest matches after since, so reading on from head skips nothing.",
    }),
    triage: defineMethod({
        name: "triage",
        params: z.object({ project: z.string().optional() }),
        result: z.array(triageRowSchema),
        resultName: `${reply}, data: { ref, group, type, title, where?, why?, userSees?, spottedIn?, spottedBy?, spottedHarness?, createdTs, pairings?, next }[]`,
        effect: "read",
        doc: "The dangling check: what nobody owns and what waits for the owner, in six groups, with next actions per row. The group found-untouched holds what an integration found and nobody changed for 7 days; it is only offered for a drop, never dropped.",
    }),
    context: defineMethod({
        name: "context",
        params: z.object({ network: z.boolean().optional().describe("ask the forge, not the local cache") }),
        result: z.unknown(),
        resultName: `${reply}, data: { current: Record<path, fact>, candidates: fact[] }`,
        effect: "read",
        doc: "What this session works on, with how each fact was found (given, read, inferred).",
    }),
    config: defineMethod({
        name: "config",
        params: z.object({ project: z.string().optional(), type: z.array(type).optional() }),
        result: configResultSchema,
        resultName: `${reply}, data: { project, rows: { type, fields, writes, overrides, notify }[] }`,
        effect: "read",
        doc: "The effective rules of a project; each value names the layer that set it.",
    }),
    configSet: defineMethod({
        name: "configSet",
        params: z.object({
            scope: z.enum(["project", "global"]),
            project: z.string().min(1).optional(),
            /** With scope project: write the surface's override (`projects.<p>.surfaces.<surface>.notify`). */
            surface: z.enum(NOTIFY_SURFACES).optional(),
            notify: z
                .object({
                    type: z.enum([...ITEM_TYPES, "*"]),
                    action: z.enum([...NOTIFY_ACTIONS, "*"]),
                    level: z.enum(NOTIFY_LEVELS).nullable(),
                })
                .optional(),
            restore: z
                .array(
                    z.object({
                        type,
                        action: z.enum(NOTIFY_ACTIONS),
                        from: notifyRuleSchema.nullable(),
                        to: notifyRuleSchema.nullable(),
                    })
                )
                .min(1)
                .max(Math.max(ITEM_TYPES.length, NOTIFY_ACTIONS.length))
                .optional(),
        }),
        result: configSetResultSchema,
        resultName: `${reply}, data: { changed: { path, type, action, from, to }[], file }`,
        effect: "reversible",
        doc: "Change notification rules for one cell, a row or a column, or restore a previous change. Supply exactly one of notify or restore. With scope project, surface (hub or widget) writes that surface's override instead of the project rule; a null level removes it, so the surface inherits again. Request ids are not persisted; repeating a level change is a no-op.",
    }),
    spot: defineMethod({
        name: "spot",
        params: z.object({
            title: z.string().min(1),
            type,
            ...fieldParams,
            severity: severity.optional().describe("only when you judged it"),
            existedBefore: z.boolean().optional(),
            production: z.boolean().optional().describe("a live user can hit it"),
            during: z.string().optional().describe("the task or handoff you worked on; default: your live claim"),
            ...planParams,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "File a thing you saw and did not fix; it pairs with your live claim and goes to the inbox.",
    }),
    add: defineMethod({
        name: "add",
        params: z.object({
            title: z.string().min(1),
            type: type.optional().describe("the item's type; a template names one when this is left out"),
            template: z
                .string()
                .min(1)
                .optional()
                .describe(
                    "a template of work.templates by id or name (built-in: bug-report, feature-acceptance, test-case); it fills the fields the call leaves out"
                ),
            parent: z.string().optional(),
            under: z.string().optional().describe("add it as a member of this handoff"),
            for: z.string().optional(),
            body: z.string().optional(),
            acceptance: z.string().optional(),
            tags: z
                .array(z.string())
                .optional()
                .describe("tags, comma-separated on the CLI; a known tag takes its registry spelling"),
            severity: severity.optional(),
            ...spottedParams,
            ...planParams,
            ...waitParams,
            assignee: assigneeParam,
            tell: tellParam,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: `Add a work item; under a handoff it becomes a new task of it. --template starts it from a template of the dashboard (\`${workTemplatesCommand()}\` lists the saved ones).`,
    }),
    edit: defineMethod({
        name: "edit",
        params: z.object({
            ref,
            type: type.optional(),
            severity: severity.nullable().optional().describe("--no-severity clears it"),
            parent: z.string().nullable().optional().describe("the new parent; --no-parent takes the item out"),
            for: z.string().optional(),
            title: z.string().optional(),
            body: z.string().nullable().optional().describe("the text, markdown; --no-body clears it"),
            acceptance: z
                .string()
                .nullable()
                .optional()
                .describe("what done means, markdown; --no-acceptance clears it"),
            tags: z.array(z.string()).optional().describe("the whole new list of tags, comma-separated on the CLI"),
            ...spottedPatch,
            start: planParams.start.nullable().describe("the day the work starts, YYYY-MM-DD; --no-start clears it"),
            due: planParams.due.nullable().describe("the day it is due, YYYY-MM-DD; --no-due clears it"),
            estimate: planParams.estimate.nullable().describe("hours; --no-estimate clears it"),
            ...waitPatch,
            assignee: assigneePatch,
            tell: tellParam,
            during: z.string().optional().describe("pair a spotted item with the task it was seen in"),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Change the type, severity, parent, owner, title, text, acceptance, tags, dates, fields, wait or close check of an item.",
    }),
    move: defineMethod({
        name: "move",
        params: z.object({
            ref,
            parent: z.string().nullable().optional().describe("the new parent; --no-parent takes the item out"),
            before: z.string().optional().describe("place it before this item in the manual order"),
            after: z.string().optional().describe("place it after this item in the manual order"),
            project: z.string().min(1).optional().describe("move it and everything below it to this project"),
            ifParent: z
                .string()
                .nullable()
                .optional()
                .describe("the parent the caller saw it and its neighbours under; a stale move is refused"),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Put an item under another parent, at a place in the manual order of the tree and the board, or with its whole subtree into another project.",
    }),
    link: defineMethod({
        name: "link",
        params: z.object({ ref, kind: z.enum(LINK_KINDS), to: ref }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Point one item at another.",
    }),
    unlink: defineMethod({
        name: "unlink",
        params: z.object({ ref, kind: z.enum(LINK_KINDS), to: ref }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Remove a reference.",
    }),
    accept: defineMethod({
        name: "accept",
        params: z.object({ refs, type: type.optional(), severity: severity.optional(), ifRev }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Accept spotted items: spotted becomes open.",
    }),
    unaccept: defineMethod({
        name: "unaccept",
        params: z.object({ refs, ifRev }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Take an accept back: an open item whose last state step was the accept becomes spotted again.",
    }),
    claim: defineMethod({
        name: "claim",
        params: z.object({ ref, ifRev }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Take an item; a member of a handoff claims the handoff.",
    }),
    release: defineMethod({
        name: "release",
        params: z.object({ ref, ifRev }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Give an item back: active becomes open.",
    }),
    finish: defineMethod({
        name: "finish",
        params: z.object({
            ref,
            proof: z.string().min(1).optional().describe(`${proofHelp}. Without it the finish refuses PROOF_REQUIRED`),
            commits: z.array(z.string()).optional(),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Finish an item with its proof (markdown, with MRs, commits and files as links); a task of a handoff is ticked there too. Without a proof it refuses PROOF_REQUIRED and names the item's close check. When the role rule refuses the finish and no override is given, the item waits for the owner as fixed.",
    }),
    confirm: defineMethod({
        name: "confirm",
        params: z.object({
            refs,
            note: z
                .string()
                .optional()
                .describe(
                    "what you checked before you confirmed, markdown; the journal keeps it with the confirm, and show and the web give it as the note of that close"
                ),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Confirm items that wait for the owner (state fixed): each becomes done and keeps the agent's proof; --note says what you checked. Reject one with reopen and the reason.",
    }),
    drop: defineMethod({
        name: "drop",
        params: z.object({ refs, why: z.string().min(1), ifRev }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Drop items nobody will do, with the reason.",
    }),
    comment: defineMethod({
        name: "comment",
        params: z.object({
            ref,
            text: z.string().min(1),
            mentions: z
                .array(z.string().min(1))
                .optional()
                .describe("people to mention beside the ones the text names with @ (owner, worker, a session title)"),
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[], told?: { worker, receipt: { outcome: delivered|queued|nobody-alive|unknown }, key } }`,
        effect: "reversible",
        reaches: ["user"],
        doc: "Add a comment to an item. The people it names are kept with it; naming the session that holds the item (@worker or its title) sends it the comment, with a delivery receipt.",
    }),
    commentEdit: defineMethod({
        name: "commentEdit",
        params: z.object({
            ref,
            comment: z.string().min(1).describe("the comment's id, as show lists it"),
            text: z.string().min(1),
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Change the text of a comment. Only its writer or the owner may; the journal keeps the old text.",
    }),
    commentDelete: defineMethod({
        name: "commentDelete",
        params: z.object({ ref, comment: z.string().min(1).describe("the comment's id, as show lists it") }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Take back a comment: show marks it deleted with no text. Only its writer or the owner may; the journal keeps the text.",
    }),
    proofEdit: defineMethod({
        name: "proofEdit",
        params: z.object({
            ref,
            text: z.string().min(1).describe(`the new proof, ${proofHelp}`),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Change the text of the proof of an item's newest finish. Only the session that finished it or the owner may; the journal keeps the old text.",
    }),
    point: defineMethod({
        name: "point",
        params: z.object({
            ref,
            kind: z
                .string()
                .regex(/^[a-z][a-z0-9-]{0,30}$/)
                .describe("url (a link), file (a path, or a file the dashboard stored), pr, commit, …"),
            target: z.string().min(1).max(4000),
            label: z.string().max(200).optional().describe("what it is, shown beside it"),
            mime: z.string().max(100).optional().describe("the media type of a stored file"),
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Attach a pointer to an item: a link (kind url), a file path (kind file), a PR or a commit. The same kind and target again updates its label.",
    }),
    unpoint: defineMethod({
        name: "unpoint",
        params: z.object({ ref, kind: z.string().min(1), target: z.string().min(1) }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Take a pointer off an item; the journal keeps it. A stored file stays in the store's folder.",
    }),
    watch: defineMethod({
        name: "watch",
        params: z.object({ ref, on: z.boolean().optional().describe("false stops watching; default true") }),
        result: watchResultSchema,
        resultName: `${reply}, data: { item, watching }`,
        effect: "reversible",
        doc: "Watch an item or an epic (the owner on every surface, else this session), or stop with on: false. It makes no journal entry.",
    }),
    watching: defineMethod({
        name: "watching",
        params: z.object({
            who: z.string().optional().describe("me (default), owner, or a session id"),
        }),
        result: watchingResultSchema,
        resultName: `${reply}, data: { items: string[] }`,
        effect: "read",
        doc: "The ids of the items a watcher watches, the newest watch first.",
    }),
    log: defineMethod({
        name: "log",
        params: z.object({
            ref,
            result: z.enum(LOG_RESULTS),
            note: z.string().optional(),
            measured: z.string().optional().describe('"<number, unit, target>"'),
            hours: z.number().positive().optional().describe("hours this attempt took; the outline sums them as spent"),
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Record one attempt on an item: fixed, partly, failed, or a limit with its number.",
    }),
    reopen: defineMethod({
        name: "reopen",
        params: z.object({
            ref,
            why: z.string().min(1).describe("what is still wrong, with the evidence"),
            deliver: z.enum(["auto", "never"]).optional(),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { item, worker, place, receipt: { outcome: delivered|queued|nobody-alive|unknown }, key }`,
        effect: "reversible",
        reaches: ["user"],
        doc: "Reopen a done, dropped or fixed item and tell its worker, with a delivery receipt.",
    }),
    pair: defineMethod({
        name: "pair",
        params: z.object({
            ref,
            connector: z.string().min(1).describe("a connector id: reminders, tracker"),
            key: z.string().min(1).describe("the outside item's key"),
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { pairing, push: { pushed, held, failed } }`,
        effect: "reversible",
        reaches: ["user"],
        doc: "Pair a local item with an outside one; the label is pushed at once. Nothing moves.",
    }),
    unpair: defineMethod({
        name: "unpair",
        params: z.object({ ref, connector: z.string().min(1) }),
        result: z.unknown(),
        resultName: `${reply}, data: { removed }`,
        effect: "reversible",
        doc: "Remove the pairing of an item with one connector; the outside item stays as it is.",
    }),
    pull: defineMethod({
        name: "pull",
        params: z.object({
            connector: z.string().min(1),
            keys: z.array(z.string().min(1)).min(1).describe("outside keys, comma-separated on the CLI"),
            project: z.string().optional().describe("the project a new item goes into; default the current one"),
            tree: z.boolean().optional().describe("also read every item below the keys, level by level"),
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { made, updated, drift, notes?, preview? }`,
        effect: "reversible",
        doc: "Read outside items: an unknown one becomes a local item born outside, a known one brings its facts; an item born outside goes under its outside parent when that one is paired here.",
    }),
    sync: defineMethod({
        name: "sync",
        params: z.object({
            release: z.string().optional().describe("push this item's held change now"),
            all: z.boolean().optional().describe("push every paired item again, not only the changed ones"),
            resolve: z
                .string()
                .optional()
                .describe("an item that differs outside and here, or all: keep one side (with --take)"),
            take: z
                .enum(["ours", "theirs"])
                .optional()
                .describe("ours writes this side outside; theirs copies the outside here"),
            connector: z
                .string()
                .optional()
                .describe(
                    "the pairing --resolve settles, for an item paired with several; default: the one that differs"
                ),
            facts: z
                .array(z.enum(SYNCED_FACTS))
                .optional()
                .describe(
                    "the facts --resolve settles when supported by the connector; unsupported outside facts fail explicitly; default: the ones its drift note names"
                ),
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { pushed, held, failed, drift, skipped?, cursor, problems?, notes?, preview? }`,
        effect: "reversible",
        reaches: ["user"],
        doc: "One pass of the sync consumer under its lease, --release <ref> for a held change, or --resolve <ref> --take ours|theirs for an item that differs outside and here; --dry-run lists what a pass would push.",
    }),
    addMember: defineMethod({
        name: "addMember",
        params: z.object({ refs, to: ref.describe("the open handoff that takes them") }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Add items to an open handoff as its tasks; nothing moves, the items stay where they are.",
    }),
    handoff: defineMethod({
        name: "handoff",
        params: z.object({
            title: z.string().min(1),
            from: refs,
            target: z.string().optional().describe("claude|codex|grok|copilot"),
            body: z.string().optional(),
            ...taskPlanParams,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[], handoff }`,
        effect: "reversible",
        doc: "Make a handoff from items: one write accepts them and adds them as its tasks. --start, --due and --estimate go to each task that has none of its own.",
    }),
    tags: defineMethod({
        name: "tags",
        params: z.object({
            project: z.string().optional().describe("only this project's tags and counts; default every project"),
            q: z.string().optional().describe("a part of the name: every tag that holds it, saved ones first"),
            all: z.boolean().optional().describe("every tag, saved and ad hoc"),
            limit: z.number().int().positive().max(5000).optional(),
        }),
        result: tagsResultSchema,
        resultName: `${reply}, data: { tags: { name, saved, scope, color?, note?, usages, open, variants, projects }[] }`,
        effect: "read",
        doc: "The tag registry: saved tags by default, every match with q, every tag with all; each with its usage counts. Tags compare case-insensitively.",
    }),
    tagSet: defineMethod({
        name: "tagSet",
        params: z.object({
            name: z.string().min(1),
            scope: z.string().optional().describe("a project name: that project only; default every project"),
            saved: z.boolean().optional().describe("a saved tag shows in the default list and on top of the picker"),
            color: z.string().nullable().optional().describe("a CSS colour; --no-color clears it"),
            note: z.string().nullable().optional().describe("what the tag means; --no-note clears it"),
        }),
        result: tagSetResultSchema,
        resultName: `${reply}, data: { tag: { name, saved, scope, color?, note?, usages, open, variants, projects } }`,
        effect: "reversible",
        doc: "Save a tag, or set its colour, note or spelling in the registry. Items are not changed.",
    }),
    tagRename: defineMethod({
        name: "tagRename",
        params: z.object({
            from: z.string().min(1).describe("the tag in any spelling"),
            to: z.string().min(1).describe("the new name; an existing tag merges"),
            project: z.string().optional().describe("only the items and the registry row of this project"),
        }),
        result: tagRenameResultSchema,
        resultName: `${reply}, data: { items, merged }`,
        effect: "reversible",
        doc: "Rename a tag on every item and in the registry, in one write of one edit per item. A name that exists merges the two.",
    }),
    tagDelete: defineMethod({
        name: "tagDelete",
        params: z.object({
            name: z.string().min(1).describe("the tag in any spelling"),
            project: z.string().optional().describe("only the items and the registry row of this project"),
        }),
        result: tagDeleteResultSchema,
        resultName: `${reply}, data: { items }`,
        effect: "reversible",
        doc: "Remove a tag from every item and from the registry, in one write of one edit per item.",
    }),
    uiGet: defineMethod({
        name: "uiGet",
        params: z.object({
            keys: z.array(z.string().min(1)).min(1).max(50).describe("namespaced keys: web.settings, web.views, …"),
        }),
        result: uiGetResultSchema,
        resultName: `${reply}, data: { values: Record<key, { value, rev } | null> }`,
        effect: "read",
        doc: "Durable UI state by key (web.settings, web.views, web.favorites, web.recents, web.searches, web.labels, work.templates), each value read up to its newest shape; null for a key nobody wrote.",
    }),
    uiSet: defineMethod({
        name: "uiSet",
        params: z.object({
            key: z.string().min(1).describe("a namespaced key: web.settings, work.templates, …"),
            value: z.unknown().describe("the whole value as JSON; it carries its own v"),
            ifRev: z
                .number()
                .int()
                .nonnegative()
                .optional()
                .describe(
                    "the revision you read (0: you found none); another write since refuses it with REV_CONFLICT"
                ),
        }),
        result: uiSetResultSchema,
        resultName: `${reply}, data: { rev }`,
        effect: "reversible",
        doc: "Write one key of durable UI state. It makes no journal entry and starts no sync.",
    }),
    trigger: defineMethod({
        name: "trigger",
        params: z.object({
            ref,
            target: z
                .string()
                .min(1)
                .describe(
                    "what to watch: an MR or PR URL (or group/project!17, owner/repo#42), an ADO work item (URL or id), or a day YYYY-MM-DD[THH:mm]"
                ),
            kind: z
                .string()
                .min(1)
                .optional()
                .describe(
                    "the trigger kind (gitlab-mr, github-pr, gitlab-issue, github-issue, ado-item, mail, date); default: the kind that accepts the target"
                ),
            on: z
                .string()
                .min(1)
                .optional()
                .describe(
                    "the event: merged, approved, new-commit, closed, ended, review-done, pipeline-passed, pipeline-failed, state-changed, state-is, reached; default the kind's first"
                ),
            arg: z
                .string()
                .min(1)
                .optional()
                .describe("the event's argument: the user of approved or review-done, the state of state-is"),
            effect: z
                .enum(TRIGGER_EFFECTS)
                .optional()
                .describe(
                    "ready (default): the firing clears the wait; note: it only tells the inbox; finish: the event ends the item and is its proof"
                ),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Arm a one-shot trigger on an item: when the MR, PR, ADO item or day says so, it fires once, clears the item's wait (effect ready) and tells the inbox. The daemon task of triggers-install runs the checks.",
    }),
    untrigger: defineMethod({
        name: "untrigger",
        params: z.object({
            ref,
            id: z.string().min(1).describe("the trigger's id (r<n>), as show and triggers list it"),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Remove a trigger from an item before it fires; the journal keeps it.",
    }),
    triggers: defineMethod({
        name: "triggers",
        params: z.object({
            project: z.string().optional().describe("only the items of this project"),
            item: z.string().optional().describe("only this item's triggers"),
            failing: z.boolean().optional().describe("only triggers whose last check failed"),
        }),
        result: triggersResultSchema,
        resultName: `${reply}, data: { rows: { item, project, title, def, label, url?, state: { lastCheckTs, nextCheckTs, failures, lastError } }[], kinds, scheduled, settings }`,
        effect: "read",
        doc: "The armed triggers with their last check, next check and last error, the trigger kinds with their events, whether the daemon task runs them, the machine's cadence, and its reminder settings.",
    }),
    triggersRun: defineMethod({
        name: "triggersRun",
        params: z.object({
            item: z.string().optional().describe("only this item's triggers"),
            force: z
                .boolean()
                .optional()
                .describe("check now, also a trigger that is not due (never one that battery skips)"),
        }),
        result: triggerRunReportSchema,
        resultName: `${reply}, data: { at, power, dryRun, checked, fired: { item, trigger, text }[], failed: { item, trigger, error }[], skipped: { reason, count }[] }`,
        effect: "reversible",
        reaches: ["user"],
        doc: "One pass over the due triggers: each fires at most once, clears the wait and tells the inbox. The same pass tells the reminders of due days and old waits, each once (machine.reminders). --dry-run reads the forge and the clock and writes nothing, not even the run state.",
    }),
    triggersInstall: defineMethod({
        name: "triggersInstall",
        params: z.object({}),
        result: triggersInstallResultSchema,
        resultName: `${reply}, data: { task, installed, every, command }`,
        effect: "reversible",
        doc: "Install the daemon task work-triggers on this Mac: it runs triggersRun every 5 minutes, and until then a trigger fires only on a manual run. It writes the daemon config and replaces an older task of that name; triggersUninstall removes it. --dry-run names the task and writes nothing.",
    }),
    triggersUninstall: defineMethod({
        name: "triggersUninstall",
        params: z.object({}),
        result: triggersUninstallResultSchema,
        resultName: `${reply}, data: { task, installed, removed }`,
        effect: "reversible",
        doc: "Remove the daemon task work-triggers from this Mac: the trigger checks and the reminders stop here until triggersInstall puts it back, and the saved triggers stay. It writes the daemon config; a Mac without the task is left as it is. --dry-run says whether the task is installed and writes nothing.",
    }),
    integrations: defineMethod({
        name: "integrations",
        params: z.object({}),
        result: integrationsResultSchema,
        resultName: `${reply}, data: { scheduled, integrations: { id, label, privacy, enabled, project, from, scopes, settings, lastRun, outcome, problem, failures, since, lastRead }[] }`,
        effect: "read",
        doc: "The integrations of this Mac: which are on, what each may read and where its items go, the last run with its problem, and how many facts were filed or left out, by reason. It only reads.",
    }),
    readers: defineMethod({
        name: "readers",
        params: z.object({}),
        result: readersResultSchema,
        resultName: `${reply}, data: { readers: { reader, title, costs, note }[] }`,
        effect: "read",
        doc: "The models that can read for an integration on this Mac: no model, a subscription, a model of the ai-proxy, or Jev. costs says which ones cost money for each call. It only reads.",
    }),
    integrationUse: defineMethod({
        name: "integrationUse",
        params: z.object({
            integration: z.string().min(1).describe("the id of an integration, for example meetings"),
            enabled: z.boolean().optional().describe("turn it on or off"),
            project: z
                .string()
                .min(1)
                .optional()
                .describe("the project of its items; it must be in the store of this Mac"),
            scopes: z
                .record(z.string(), z.string().min(1))
                .optional()
                .describe('the whole map of what it may read, as JSON: {"<name in the source>": "<work project>"}'),
            settings: z
                .record(z.string(), z.unknown())
                .optional()
                .describe("its own settings, as JSON, laid over the ones that are there"),
            ai: z
                .strictObject({
                    reader: readerSchema.nullable().optional(),
                    callsPerDay: aiSchema.shape.callsPerDay.unwrap().optional(),
                    about: aiSchema.shape.about.unwrap().optional(),
                    notes: aiSchema.shape.notes.unwrap().optional(),
                })
                .optional()
                .describe(
                    'which model reads for it, as JSON: {"reader": {"by": "off"}}, {"by": "account"} asks once which subscription, {"by": "account", "account": "<id>"}, {"by": "proxy", "model": "<id>"}, {"by": "jev", "paid": true}. The method readers lists them. A reader that costs money for each call needs "paid": true. Also callsPerDay, about: what matters to the owner, in his words, and notes: false keeps his notes about himself from it'
                ),
            approvals: z
                .record(z.string(), z.enum(APPROVAL_LEVELS))
                .optional()
                .describe('what it may send outside, as JSON: {"comment": "ask"}. allow: at once, off: never'),
        }),
        result: integrationUseResultSchema,
        resultName: `${reply}, data: { integration, file }`,
        effect: "reversible",
        doc: "Set one integration up: turn it on or off, name the project of its items, name what it may read, or change its settings. It writes one section of integrations.json. A new scope is read from 14 days back, and an integration that is turned on again starts at most 14 days back. Ask the owner which places may be read before you name one.",
    }),
    reply: defineMethod({
        name: "reply",
        params: z.object({
            ref,
            text: z.string().min(1).describe("what the comment says, word for word"),
        }),
        result: replyResultSchema,
        resultName: `${reply}, data: { dryRun, text, out: { id, integration, action, item, place, state, note, ts } | null }`,
        effect: "destructive",
        reaches: ["user"],
        doc: "Send a comment to the outside page that an item came from (GitHub, GitLab, Azure DevOps). Other people read it, and it cannot be taken back here. For an agent a window asks the owner first and shows the exact text; it goes out after his yes. The same text for the same item goes out once.",
    }),
    outbox: defineMethod({
        name: "outbox",
        params: z.object({ ref: ref.optional() }),
        result: outboxResultSchema,
        resultName: `${reply}, data: { rows: { id, integration, action, item, place, state, note, ts }[] }`,
        effect: "read",
        doc: "What went out or waits for the owner's yes, the newest first, without the texts. A row in sending with no address: nobody knows whether it arrived.",
    }),
    agents: defineMethod({
        name: "agents",
        params: z.object({ ref }),
        result: agentsResultSchema,
        resultName: `${reply}, data: { item, folder, agents: { id, accounts: { name, ready, why }[] }[], brief, starts }`,
        effect: "read",
        doc: "Who can start on an item now: Claude, Codex and Grok with their accounts, the one with the most budget first, the checkout it would work in, the first prompt, and what was started on it before.",
    }),
    startAgent: defineMethod({
        name: "startAgent",
        params: z.object({
            ref,
            agent: z.string().optional().describe("claude, codex or grok; default: the first one that has budget"),
            account: z.string().optional().describe("the account's name; default: the one with the most budget"),
            model: z.string().optional().describe("the model id or alias; default: the agent's own"),
            note: z.string().optional().describe("what the owner adds to the first prompt"),
            folder: z
                .string()
                .optional()
                .describe("a project's name or a path; default: the checkout of the item's project"),
            again: z.boolean().optional().describe("start one more on an item that somebody works on"),
        }),
        result: startAgentResultSchema,
        resultName: `${reply}, data: { dryRun, brief, start: { item, agent, account, folder, name, error, ts } }`,
        effect: "reversible",
        reaches: ["user", "paid"],
        doc: "Start Claude, Codex or Grok on an item, in a workspace of its own in the background, with a first prompt that names the item and what to do with it. Only the owner starts one: an agent passes his words as ownerSaid. --dry-run shows the prompt, the folder and the account, and starts nothing.",
    }),
    outboxRun: defineMethod({
        name: "outboxRun",
        params: z.object({}),
        result: outboxResultSchema,
        resultName: `${reply}, data: { rows: { id, integration, action, item, place, state, note, ts }[] }`,
        effect: "destructive",
        doc: "Send now what the owner said yes to, and close what he refused or left for a week. The window of his answer starts it, and each intakeRun does it too. --dry-run shows what waits.",
    }),
    intakeRun: defineMethod({
        name: "intakeRun",
        params: z.object({
            integration: z.string().min(1).optional().describe("only this one"),
            since: z.iso
                .date()
                .optional()
                .describe("read again from this day (YYYY-MM-DD); what is filed already makes nothing")
                .meta({ examples: ["2026-12-01"] }),
            force: z.boolean().optional().describe("read now, also when it is not due"),
            rest: z
                .boolean()
                .optional()
                .describe("read now and go on to the end, until nothing waits or a model used its calls of today"),
        }),
        result: intakeRunResultSchema,
        resultName: `${reply}, data: { dryRun, reports: { integration, outcome, read, made, known, counts, unnamed, problem, fix, preview }[] }`,
        effect: "reversible",
        doc: "One pass: each integration that is on and due reads what is new and files it as spotted items, each fact once for ever. --dry-run shows what it would file and writes nothing. The daemon task of intake-install runs it.",
    }),
    intakeInstall: defineMethod({
        name: "intakeInstall",
        params: z.object({}),
        result: triggersInstallResultSchema,
        resultName: `${reply}, data: { task, installed, every, command }`,
        effect: "reversible",
        doc: "Install the daemon task work-intake on this Mac: it runs intakeRun every 5 minutes through the app. It writes the daemon config and replaces an older task of that name; intakeUninstall removes it. --dry-run names the task and writes nothing.",
    }),
    intakeUninstall: defineMethod({
        name: "intakeUninstall",
        params: z.object({}),
        result: triggersUninstallResultSchema,
        resultName: `${reply}, data: { task, installed, removed }`,
        effect: "reversible",
        doc: "Remove the daemon task work-intake from this Mac: nothing reads by itself until intakeInstall puts it back. The items, the settings and the saved positions stay. --dry-run says whether the task is installed and writes nothing.",
    }),
    routines: defineMethod({
        name: "routines",
        params: z.object({}),
        result: routinesResultSchema,
        resultName: `${reply}, data: { scheduled, routines: { id, label, enabled, at, days, minutesBefore, reads, deliver, lastRun, outcome, problem }[] }`,
        effect: "read",
        doc: "The routines of this Mac: a short list from the work store that is told at a time of the day or before a meeting, with where it is told, the last telling and its problem. All are off until the owner turns one on.",
    }),
    routineSet: defineMethod({
        name: "routineSet",
        params: z.object({
            routine: z
                .string()
                .regex(/^[a-z0-9][a-z0-9-]*$/)
                .describe("the id of a routine, for example morning; a new id makes a new routine"),
            label: z.string().min(1).optional().describe("the title of the message"),
            enabled: z.boolean().optional().describe("turn it on or off"),
            at: routineClockSchema.optional().describe("a local time of the day, HH:MM"),
            days: routineDaysSchema.optional().describe("the days it is told, 1 is Monday; all seven when not given"),
            minutesBefore: routineMinutesSchema
                .optional()
                .describe("tell it this many minutes before each meeting of the calendar, instead of at a time"),
            reads: z
                .array(routineReadSchema)
                .min(1)
                .optional()
                .describe(`what it tells: ${ROUTINE_READS.join(", ")}, or found:<integration>`),
            deliver: z.array(z.enum(ROUTINE_TARGETS)).min(1).optional().describe("where it is told"),
        }),
        result: routineSetResultSchema,
        resultName: `${reply}, data: { routine, file }`,
        effect: "reversible",
        doc: "Turn a routine on or off, or change its time, its lists and where it is told. It writes one row of integrations.json. An agent needs the owner's words (ownerSaid), except to turn one off, because phone and telegram carry titles of items off this Mac.",
    }),
    routinesRun: defineMethod({
        name: "routinesRun",
        params: z.object({
            routine: z.string().min(1).optional().describe("tell this one now, also when it is off or was told today"),
        }),
        result: routinesRunResultSchema,
        resultName: `${reply}, data: { dryRun, reports: { routine, outcome, to, problem, fix, text }[] }`,
        effect: "reversible",
        doc: "One pass: each routine that is on and due is told once. A list with nothing in it is not told. --dry-run shows the text and sends nothing.",
    }),
    routinesInstall: defineMethod({
        name: "routinesInstall",
        params: z.object({}),
        result: triggersInstallResultSchema,
        resultName: `${reply}, data: { task, installed, every, command }`,
        effect: "reversible",
        doc: "Install the daemon task work-routines on this Mac: it runs routinesRun every 5 minutes through the app. It writes the daemon config and replaces an older task of that name. --dry-run shows the task and writes nothing.",
    }),
    routinesUninstall: defineMethod({
        name: "routinesUninstall",
        params: z.object({}),
        result: triggersUninstallResultSchema,
        resultName: `${reply}, data: { task, installed, removed }`,
        effect: "reversible",
        doc: "Remove the daemon task work-routines from this Mac: nothing is told by itself until routinesInstall puts it back. The routines stay.",
    }),
    week: defineMethod({
        name: "week",
        params: z.object({
            from: z.string().optional().describe("any day of the week to plan, YYYY-MM-DD; today when not given"),
            projects: z.array(z.string()).optional().describe("only these projects, comma-separated on the CLI"),
            withoutCalendar: z.boolean().optional().describe("plan without reading the calendar of this Mac"),
        }),
        result: weekResultSchema,
        resultName: `${reply}, data: { today, monday, days, proposals, left, standing, unranked, calendar, settings }`,
        effect: "read",
        doc: "Propose a week: the free hours of each work day (working hours less meetings), and the open items of the owner with a severity or a due day placed into them, by due day, severity and manual order. No model. A due day that an item has never moves. A calendar that cannot be read is named with its fix. It writes nothing.",
    }),
    weekAccept: defineMethod({
        name: "weekAccept",
        params: z.object({
            items: z
                .array(z.object({ ref, start: z.string(), due: z.string() }))
                .min(1)
                .describe('the rows to take, as a JSON array of {"ref","start","due"} with days as YYYY-MM-DD'),
        }),
        result: weekAcceptResultSchema,
        resultName: `${reply}, data: { items: { ref, start, due, before: { start, due } }[] }`,
        effect: "reversible",
        doc: "Take rows of a week plan: each gets its start and due day. Only the owner calls it; an agent may propose with week and never accepts. Undo with edit and the days of before.",
    }),
    machineSet: defineMethod({
        name: "machineSet",
        params: z.object({
            path: z.enum(MACHINE_SETTING_PATHS).describe("the setting, under machine. in the machine file"),
            value: machineSettingValueSchema
                .nullable()
                .describe("the new value; null removes the key, so the built-in default applies"),
        }),
        result: machineSetResultSchema,
        resultName: `${reply}, data: { path, from, to, file }`,
        effect: "reversible",
        doc: "Set one setting of this Mac in the machine file (~/.genesis-tools/work/config.json): triggers.everyMinutes and triggers.batteryEveryMinutes (5 to 1440 minutes), triggers.onBattery (normal, slow or skip), reminders.due.enabled, reminders.due.hour (0 to 23), reminders.wait.enabled, reminders.wait.afterDays (1 to 365), reminders.calls.hold (a banner waits for the end of a call), week.from and week.to (HH:MM, the working hours), week.days (a JSON array, 1 is Monday), week.defaultHours (an item with no estimate), week.keepFree (percent of each day that stays free), week.calendars (a JSON array of calendar names; none: all). The same writer and bounds as the CLI's config set of machine.<path>; a value out of bounds is refused with CONFIG_REFUSED and nothing is written. machineSet with the reply's from undoes it.",
    }),
    aiUsage: defineMethod({
        name: "aiUsage",
        params: z.object({
            since: z.string().min(1).optional().describe("from when: 24h, 7d, today or a day YYYY-MM-DD; default 7d"),
            until: z.string().min(1).optional().describe("until when, in the same words; default now"),
            tz: z.string().min(1).optional().describe("the time zone of the days; default that of this Mac"),
            kind: z
                .enum(AI_RUN_KINDS)
                .optional()
                .describe(
                    "integration: a model read for it. agent: a coding agent. answer: a text for the owner. tool: the rest"
                ),
            source: z.string().min(1).optional().describe("only this one, by its id in sources, e.g. integration:mail"),
            account: z.string().min(1).optional().describe("only this account, by its id in accounts"),
            model: z.string().min(1).optional().describe("only this model"),
            outcome: z.enum(AI_RUN_OUTCOMES).optional().describe("only runs that ended so"),
            limit: z.number().int().min(1).max(200).optional().describe("how many runs; default 50"),
            before: z.string().min(1).optional().describe("the next of the last answer: the page after it"),
        }),
        result: aiUsageResultSchema,
        resultName: `${reply}, data: { window, pauses, held, sources, accounts, cells, runs, matching, next, notes }`,
        effect: "read",
        doc: "What the AI accounts of this Mac did for the work: the integrations that let a model read, the agents that touched an item, the texts that a model wrote, and the other tools. runs is the log, the newest first, each with its account, model, tokens, price, time, how it ended and the items that came out. cells holds the sums of the whole window by time, source, account and model, whatever the filters say. listUsd is the list price of what a subscription covers, and nobody was charged it; paidUsd is real money. pauses names each integration that stands still, since when, why, and what repairs it; held names one that a run reads now.",
    }),
    waits: defineMethod({
        name: "waits",
        params: z.object({
            days: z
                .number()
                .int()
                .min(0)
                .max(365)
                .optional()
                .describe(
                    "the age a wait needs and the rest time after a reminder; default machine.reminders.wait.afterDays (7)"
                ),
            who: z.string().min(1).optional().describe("only this person, role or team"),
        }),
        result: z.array(personWaitsSchema),
        resultName: `${reply}, data: { who, days, remindedAt, open?, items: { ref, title, what, since, days, link?, remindedAt?, unaccepted? }[] }[]`,
        effect: "read",
        doc: "Whom you wait for, by person, the longest wait first. It leaves out a wait for the owner, a snooze, and a person who was reminded less than days ago; --days 0 shows every wait. open is the newest page an item came from.",
    }),
    reminderDraft: defineMethod({
        name: "reminderDraft",
        params: z.object({
            who: z.string().min(1).describe("the person, as waits names them"),
            refs: refs.optional().describe("only these items; default everything the person owes"),
            tone: z.enum(REMINDER_TONES).optional().describe("default neutral"),
            language: z.enum(REMINDER_LANGUAGES).optional().describe("default: the language of the titles"),
        }),
        result: reminderDraftResultSchema,
        resultName: `${reply}, data: { who, tone, language, text, refs, open?, outside? }`,
        effect: "read",
        doc: "The fixed text of one reminder, Czech, Slovak or English, no model. Nothing is sent: the owner copies it.",
    }),
    reminderWrite: defineMethod({
        name: "reminderWrite",
        params: z.object({
            who: z.string().min(1).describe("the person, as waits names them"),
            refs: refs.optional().describe("only these items; default everything the person owes"),
            tone: z.enum(REMINDER_TONES).optional().describe("default neutral"),
            language: z.enum(REMINDER_LANGUAGES).optional().describe("default: the language of the titles"),
        }),
        result: reminderWriteResultSchema,
        resultName: `${reply}, data: { who, tone, language, text, by, refs }`,
        effect: "reversible",
        reaches: ["user", "paid"],
        doc: "Let a subscription model write the same reminder, with your writing style and your note about the person when your notes are open to models. It gets only the titles, days and tone, changes nothing and sends nothing. Only the owner asks: an agent passes his words as ownerSaid.",
    }),
    reminded: defineMethod({
        name: "reminded",
        params: z.object({
            who: z.string().min(1).describe("the person that got the reminder"),
            refs: refs.optional().describe("only these items; default everything the person owes"),
            at: z.string().min(1).optional().describe("when it was sent (ISO), default now; none takes the note back"),
            expect: z
                .string()
                .min(1)
                .optional()
                .describe(
                    "for an undo or redo: the time, or none, that each note must still hold; another one stays and is named in kept"
                ),
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[], marks: { ref, from, to }[], kept?: ref[] }`,
        effect: "reversible",
        doc: "Note that you reminded a person: each wait keeps the time (waitingFor.remindedAt), in one write, and the person rests for the wait days. The start of the wait stays. Undo writes each mark's from back (none). Only the owner says that he sent it: an agent passes his words as ownerSaid.",
    }),
    // Snooze (w_5ijkz4x5): a wait on "me" until a day, and a date trigger that clears it then.
    snooze: defineMethod({
        name: "snooze",
        params: z.object({
            ref,
            until: z
                .string()
                .min(1)
                .describe("the local day it comes back, YYYY-MM-DD (or a local time YYYY-MM-DDTHH:mm)"),
            note: z.string().optional().describe("why it waits until then"),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: 'Put an item away until a day: a wait on "me" with that day (waitingFor.until) and a date trigger that clears the wait then. list and outline leave it out until the day (--snoozed show lists it); READY leaves it out until the trigger fires. An item that waits for somebody refuses it; a second snooze moves the day.',
    }),
    unsnooze: defineMethod({
        name: "unsnooze",
        params: z.object({ ref, ifRev }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "End a snooze now: its wait and its date trigger go. A real wait stays (NOT_SNOOZED).",
    }),
    // Outside blockers (w_v164gb6b): an MR, a PR or an ADO item that blocks an item until it merges or closes.
    block: defineMethod({
        name: "block",
        params: z.object({
            ref,
            target: z
                .string()
                .min(1)
                .describe(
                    "what blocks it: an MR or PR URL (or group/project!17, owner/repo#42), an ADO work item (URL or id), or any text that only unblock clears"
                ),
            kind: z
                .string()
                .min(1)
                .optional()
                .describe(
                    "the trigger kind (gitlab-mr, github-pr, gitlab-issue, github-issue, ado-item, mail); default: the kind that accepts the target"
                ),
            on: z
                .string()
                .min(1)
                .optional()
                .describe(
                    "the one event that clears it; default merged and closed (ADO needs --on state-is --arg Closed)"
                ),
            arg: z.string().min(1).optional().describe("the event's argument: the state of state-is"),
            note: z.string().optional().describe("why it blocks the item"),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Record an MR, a PR or an ADO work item that blocks an item (fields.blockers). READY and --blocked count it, and outline nodes carry outsideBlockers. A trigger (effect note) per event clears it when the MR or PR merges or closes; a target no kind reads stays until unblock.",
    }),
    unblock: defineMethod({
        name: "unblock",
        params: z.object({
            ref,
            blocker: z.string().min(1).describe("the outside blocker: its id (b12), its target or its label"),
            ifRev,
        }),
        result: z.unknown(),
        resultName: `${reply}, data: { items: Item[] }`,
        effect: "reversible",
        doc: "Remove an outside blocker now, with the triggers it armed.",
    }),
    // Sprints (w_jdvvcrif): a named span of local days per project; the current one is the band the UI draws.
    sprints: defineMethod({
        name: "sprints",
        params: z.object({
            project: z.string().min(1).optional().describe("only this project's sprints; default every project"),
            projects: oneOrMany.optional().describe("any of these projects"),
            current: z.boolean().optional().describe("only the sprint that holds today: at most one per project"),
        }),
        result: sprintsResultSchema,
        resultName: `${reply}, data: { today, sprints: { id, project, name, start, end, current, createdTs, updatedTs }[] }`,
        effect: "read",
        doc: "The sprints by project and first day; current marks the one that holds today (local). Within a project no two sprints share a day, so --current gives one per project or none.",
    }),
    sprintSet: defineMethod({
        name: "sprintSet",
        params: z.object({
            name: z
                .string()
                .min(1)
                .optional()
                .describe("the sprint's name; a sprint of the project with this name (without case) is changed"),
            id: z
                .string()
                .min(1)
                .optional()
                .describe("the sprint to change (s_…): rename it, move its days or its project"),
            project: z.string().min(1).optional().describe("its project; default the project of this folder"),
            start: z.string().optional().describe("the first day, YYYY-MM-DD"),
            end: z.string().optional().describe("the last day, YYYY-MM-DD; the sprint holds it"),
        }),
        result: sprintSetResultSchema,
        resultName: `${reply}, data: { sprint: { id, project, name, start, end, current, createdTs, updatedTs } }`,
        effect: "reversible",
        doc: "Create a sprint (a name, --start and --end), or change one by its name or --id. A sprint that shares a day with another sprint of the project is refused (SPRINT_OVERLAP). Items are not changed.",
    }),
    sprintDelete: defineMethod({
        name: "sprintDelete",
        params: z.object({
            sprint: z.string().min(1).describe("the sprint: its id (s_…), or its name in the project"),
            project: z
                .string()
                .min(1)
                .optional()
                .describe("the project of a sprint named by name; default this folder's"),
        }),
        result: sprintDeleteResultSchema,
        resultName: `${reply}, data: { sprint: { id, project, name, start, end, current, createdTs, updatedTs } }`,
        effect: "reversible",
        doc: "Delete a sprint; sprintSet makes it again. Items are not changed.",
    }),
    batch: defineMethod({
        name: "batch",
        params: z.object({
            calls: z
                .array(z.object({ method: z.string(), params: z.record(z.string(), z.unknown()) }))
                .min(1)
                .describe(
                    'JSON array of {"method": "<verb>", "params": {…}} calls, run in order; "$2" in a ref param (ref, refs, parent, to, under, after, before, during, from) is the first item call 2 made'
                ),
        }),
        result: z.unknown(),
        resultName: `${reply}, data: Reply[] (one per call, in order; it stops at the first failure)`,
        effect: "reversible",
        reaches: ["user"],
        doc: 'Run several writes in order; it stops at the first one that fails. A ref param of "$<n>" names the item call n made, so one batch builds a tree (a dry run cannot follow such a ref, because the earlier item is not kept).',
    }),
    // Hosted mode (w_ht2rt8jm): the store's host, its people, its connections and the caller's own UI state.
    about: defineMethod({
        name: "about",
        params: z.object({}),
        result: aboutSchema,
        resultName: `${reply}, data: { api, store, person, cannot, refused }`,
        effect: "read",
        doc: "What this store is and what the caller may do here: local or a server, the calling person and access (null without people), each capability the host lacks with its sentence, and each method the caller would be refused (NO_CAPABILITY, NO_ACCESS, HUMAN_ONLY).",
    }),
    people: defineMethod({
        name: "people",
        params: z.object({}),
        result: peopleResultSchema,
        resultName: `${reply}, data: { people: Person[] }`,
        effect: "read",
        doc: "The people of this store, revoked ones too. A store without people answers PEOPLE_MISSING.",
    }),
    peopleAdd: defineMethod({
        name: "peopleAdd",
        params: z.object({
            handle: z.string().min(1).describe("the name mentions and assignees use, unique without case"),
            name: z.string().min(1).optional().describe("the full name; default the handle"),
            access: z.enum(ACCESS_LEVELS).optional().describe("reader, member (default) or admin"),
        }),
        result: personResultSchema,
        resultName: `${reply}, data: { person }`,
        effect: "reversible",
        doc: "Add a person to this store (an admin, in person). They join with an invite code the server makes; no code is in this reply.",
    }),
    peopleSet: defineMethod({
        name: "peopleSet",
        params: z.object({
            person: z.string().min(1).describe("the person's id (p_…) or handle"),
            name: z.string().min(1).optional(),
            access: z.enum(ACCESS_LEVELS).optional().describe("reader, member or admin"),
            revoked: z.boolean().optional().describe("true revokes the person and ends every device of theirs"),
        }),
        result: personResultSchema,
        resultName: `${reply}, data: { person }`,
        effect: "reversible",
        doc: "Change a person's name or access, or revoke them (an admin, in person). The last admin cannot be lowered or revoked (LAST_ADMIN).",
    }),
    connectorShow: defineMethod({
        name: "connectorShow",
        params: z.object({
            connector: z.string().min(1).describe("a connector id: reminders, tracker"),
            project: z.string().min(1),
        }),
        result: connectorShownSchema,
        resultName: `${reply}, data: { enabled, status, ways, settings }`,
        effect: "read",
        doc: 'A connector\'s setup for a project: on or off, where its calls go, its ways with ready and in use, and its settings; a secret is { type: "secure", saved }, never its value.',
    }),
    connectorCheck: defineMethod({
        name: "connectorCheck",
        params: z.object({
            connector: z.string().min(1).describe("a connector id: reminders, tracker"),
            project: z.string().min(1),
        }),
        result: connectorCheckSchema,
        resultName: `${reply}, data: { way, enabled, status, reached? }`,
        effect: "read",
        mcp: { openWorld: true },
        doc: "Make one read of the connector's outside system from the machine that runs the store, and say what it answered. Writes nothing.",
    }),
    connectorUse: defineMethod({
        name: "connectorUse",
        params: z.object({
            connector: z.string().min(1).describe("a connector id: reminders, tracker"),
            project: z.string().min(1),
            way: z.string().min(1).optional().describe("the way to use, as connectorShow lists it"),
            enabled: z.boolean().optional().describe("turn the connector on or off for the project"),
        }),
        result: connectorShownSchema,
        resultName: `${reply}, data: { enabled, status, ways, settings }`,
        effect: "reversible",
        doc: "Switch a connector's way or turn it on or off for a project (an admin). The API way without a saved token is refused with NO_TOKEN; the token enters through a deposit, never a param.",
    }),
    outside: defineMethod({
        name: "outside",
        params: z.object({ ref }),
        result: outsideResultSchema,
        resultName: `${reply}, data: { pairings: { connector, remoteKey, url, fetchedTs, remote, problem? }[] }`,
        effect: "read",
        mcp: { openWorld: true },
        doc: "Read each pairing of an item in its outside system now (the tracker's item as it is there). Writes nothing.",
    }),
    myGet: defineMethod({
        name: "myGet",
        params: z.object({
            keys: z.array(z.string().min(1)).min(1).max(50).describe("namespaced keys: web.settings, web.views, …"),
        }),
        result: uiGetResultSchema,
        resultName: `${reply}, data: { values: Record<key, { value, rev } | null> }`,
        effect: "read",
        doc: "uiGet on the calling person's own rows. A store without people answers PEOPLE_MISSING.",
    }),
    mySet: defineMethod({
        name: "mySet",
        params: z.object({
            key: z.string().min(1).describe("a namespaced key: web.settings, …"),
            value: z.unknown().describe("the whole value as JSON; it carries its own v"),
            ifRev: z
                .number()
                .int()
                .nonnegative()
                .optional()
                .describe(
                    "the revision you read (0: you found none); another write since refuses it with REV_CONFLICT"
                ),
        }),
        result: uiSetResultSchema,
        resultName: `${reply}, data: { rev }`,
        effect: "reversible",
        doc: "uiSet on the calling person's own rows. It makes no journal entry. A store without people answers PEOPLE_MISSING.",
    }),
} as const;

export type WorkMethodName = keyof typeof workMethods;
export type WorkParams<M extends WorkMethodName> = z.output<(typeof workMethods)[M]["params"]>;

export const workApi = defineApi({
    id: "work",
    global: "work",
    title: "Work items",
    summary: "One store of handoffs, tasks, spotted items, epics and todos, with references between them.",
    methods: Object.values(workMethods),
    notes: [
        "A ref is an id (w_…, h_…) or <handoff>:<slot>.",
        "Every write takes a request id (a repeat answers the stored reply) and a dry run.",
        "While shadow mode lasts, a tick, claim or text of a handoff task goes through the old handoff store.",
    ],
});

/** The words a CLI takes as arguments, in order; every other key is a flag. */
export const WORK_CLI_POSITIONAL: Partial<Record<WorkMethodName, readonly string[]>> = {
    show: ["ref"],
    spot: ["title"],
    add: ["title"],
    edit: ["ref"],
    move: ["ref"],
    link: ["ref", "kind", "to"],
    unlink: ["ref", "kind", "to"],
    accept: ["refs"],
    unaccept: ["refs"],
    claim: ["ref"],
    release: ["ref"],
    finish: ["ref"],
    confirm: ["refs"],
    drop: ["refs"],
    comment: ["ref", "text"],
    log: ["ref"],
    reopen: ["ref"],
    handoff: ["title"],
    addMember: ["refs"],
    pair: ["ref", "connector", "key"],
    unpair: ["ref", "connector"],
    pull: ["connector", "keys"],
    integrationUse: ["integration"],
    reply: ["ref", "text"],
    agents: ["ref"],
    startAgent: ["ref"],
    reminderDraft: ["who"],
    reminderWrite: ["who"],
    reminded: ["who"],
    outbox: ["ref"],
    routineSet: ["routine"],
    tagSet: ["name"],
    uiGet: ["keys"],
    uiSet: ["key", "value"],
    commentEdit: ["ref", "comment", "text"],
    commentDelete: ["ref", "comment"],
    proofEdit: ["ref", "text"],
    point: ["ref", "kind", "target"],
    unpoint: ["ref", "kind", "target"],
    watch: ["ref"],
    tagRename: ["from", "to"],
    tagDelete: ["name"],
    trigger: ["ref", "target"],
    untrigger: ["ref", "id"],
    // Snooze (w_5ijkz4x5).
    snooze: ["ref"],
    unsnooze: ["ref"],
    // Outside blockers (w_v164gb6b).
    block: ["ref", "target"],
    unblock: ["ref", "blocker"],
    // Sprints (w_jdvvcrif).
    sprintSet: ["name"],
    sprintDelete: ["sprint"],
    machineSet: ["path", "value"],
    peopleAdd: ["handle"],
    peopleSet: ["person"],
    outside: ["ref"],
    myGet: ["keys"],
    mySet: ["key", "value"],
};
