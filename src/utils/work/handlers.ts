/**
 * The handler of each method of `workApi`. Every door calls these: the CLI, the MCP tools, the REPL and the actions
 * area. A handler returns a `Reply`; it never prints.
 */

import type { PathLinkFacts } from "@genesiscz/utils/app-links/path-links";
import { pathLinkFacts } from "@genesiscz/utils/browser-router/path-openers";
import { isIsoDay } from "@genesiscz/utils/date";
import { errorMessage } from "@genesiscz/utils/error-message";
import { workTemplatesCommand, workTriggersInstallCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import {
    type Diagnostic,
    errorDiagnostic,
    failReply,
    infoDiagnostic,
    type NextAction,
    okReply,
    type Reply,
    type ReplyReceipt,
    warningDiagnostic,
} from "@genesiscz/utils/output/reply";
import { t3ThreadTitles } from "@genesiscz/utils/t3code/session-thread";
import { agents, startAgent } from "./agents/doors";
import type { AgentsResult, StartAgentResult } from "./agents/shapes";
import { aiUsage } from "./ai-usage/doors";
import type { AiUsageResult } from "./ai-usage/shapes";
import { type WorkMethodName, type WorkParams, workMethods } from "./api";
import { dropAttachment, isStoredAttachment } from "./attachments";
import { type ChangesResult, changesFeed } from "./changes";
import { type AssignData, commentAndTell, tellAssignee } from "./comment";
import { staysHere } from "./connectors/scope";
import {
    noteStandingDrift,
    type PullReport,
    pairItem,
    previewSync,
    pullRemote,
    pushPairing,
    pushRefusal,
    releaseHeld,
    resolveDrift,
    runSyncOnce,
    type SyncDeps,
    type SyncReport,
    unpairItem,
    waitingToSync,
} from "./connectors/sync";
import { originFor, type Pairing } from "./connectors/types";
import { type ContextReport, stampOf } from "./context";
import { type About, aboutOf, type HostFacts, MAC_HOST_FACTS, refusalOf } from "./hosting/needs";
import {
    intakeInstall,
    intakeRun,
    intakeUninstall,
    integrationOff,
    integrations,
    integrationUse,
    outbox,
    outboxRun,
    readers,
    replyOutside,
} from "./integrations/doors";
import type {
    IntakeRunResult,
    IntegrationsResult,
    IntegrationUseResult,
    OutboxResult,
    ReadersResult,
    ReplyResult,
} from "./integrations/shapes";
import { legacySessionTodoItem, SESSION_TODO_POINTER, type SessionTodoRow } from "./legacy/session-todos";
import { identityOf } from "./model/identity";
import { type Actor, type Item, type ItemPlan, waitingRowOf } from "./model/item";
import { OUTSIDE_TEXT } from "./model/origin";
import {
    ITEM_TYPES,
    type ItemType,
    isDerivedTag,
    isOpenState,
    OPEN_STATES,
    type Severity,
    type WaitKind,
} from "./model/vocab";
import { defaultNotify, type ResolvedNotify, resolveNotify } from "./notify";
import { pairingsForChanges, pairingsForRows, type RowPairings } from "./pairing-rows";
import { PeopleError, type PeopleErrorCode } from "./people/store";
import type { Access, Person, PersonId } from "./people/types";
import { type ConnectorCheck, type ConnectorShown, type OutsideFacts, type PeoplePort, PortRefusal } from "./ports";
import {
    countListItems,
    type ItemRow,
    itemEndedByEventAt,
    type ListQuery,
    type Liveness,
    listItems,
    membersByContainer,
    READ_CAP,
    reopenTells,
    type ShowResult,
    showItem,
    type TriageRow,
    triage,
} from "./read";
import { draftReply, marksOf, waitsReply, writeReply } from "./reminder/doors";
import { type ReopenData, reopen } from "./reopen";
import { projectCheckouts } from "./repository";
import { routineSet, routines, routinesInstall, routinesRun, routinesUninstall } from "./routines/doors";
import type { RoutineSetResult, RoutinesResult, RoutinesRunResult } from "./routines/shapes";
import type { FieldRule, NotifyLevel, NotifyRule, RoleRule } from "./rules/config";
import {
    NOTIFY_ACTIONS,
    type NotifyAction,
    RULE_FIELDS,
    type RuleField,
    WRITE_VERBS,
    type WriteVerb,
} from "./rules/config";
import {
    type LoadedRules,
    type LoadProjectRules,
    loadWorkRules,
    type NotifyConfigChange,
    readWorkConfig,
    setWorkNotifyConfig,
} from "./rules/load";
import { setMachineSetting } from "./rules/machine";
import type { Resolved } from "./rules/resolve";
import { type RoleAsk, roleAskOf } from "./rules/roles";
import { envOf, randomItemSuffix, type WorkContext, type WriteData, write } from "./service";
import { historySessionIndex, namedSessions, type SessionIndex, type SessionsResult, sessionHarness } from "./sessions";
import { isSnoozeUntil, localMinute } from "./snooze";
import {
    findSprint,
    listSprints,
    overlappingSprint,
    deleteSprint as removeSprint,
    type SprintRow,
    saveSprint,
    sprintNamed,
} from "./sprints";
import type { CloseCheckPatch, ReviewTarget, WaitPatch, WorkCommand } from "./store/decide";
import { newItemId } from "./store/decide";
import { foundUnaccepted, selectPairings } from "./store/rows";
import { replayOf, storeReply } from "./store/transact";
import {
    type AssigneeMatch,
    type CreatorMatch,
    countItems,
    type ListFilter,
    selectItems,
    sqlView,
    type WaitMatch,
} from "./store/view";
import {
    canonicalTags,
    deleteFromRegistry,
    findTag,
    listTags,
    renameInRegistry,
    setTag,
    type TagRow,
    taggedItems,
    tagKey,
} from "./tags";
import { findTemplate, parseTemplates, templatedAdd, WORK_TEMPLATES_KEY } from "./templates";
import { textLinksOf } from "./text-links";
import { type Facets, facets, familyOf, type OutlineResult, outline } from "./tree";
import { reminderSubjectCount, resolveReminderSettings, runRemindersOnce } from "./triggers/reminders";
import {
    armedItems,
    checkStateOf,
    resolveTriggerSettings,
    runTriggersOnce,
    TRIGGER_ACTOR,
    triggerStates,
} from "./triggers/run";
import type {
    MachineSettingPath,
    MachineSettingValue,
    ReminderSettings,
    TriggerDef,
    TriggerKind,
    TriggerPort,
    TriggerRunReport,
    TriggerSettings,
    TriggersResult,
    TriggerTask,
    TriggerTaskRemoval,
} from "./triggers/types";
import { personUiGet, personUiSet, type UiSetOutcome, type UiStateEntry, uiGet, uiSet } from "./ui-state";
import { setWatch, watchedItems, watcherOf } from "./watch";
import { weekAccept, weekPlan } from "./week/doors";
import { resolveWeekSettings, type WeekAcceptResult, type WeekResult } from "./week/shapes";
import type { PersonWaits, ReminderDraftResult, ReminderWriteResult } from "./wire";

export interface CallOptions {
    request?: string;
    dryRun?: boolean;
    ownerSaid?: string;
    /** Why this session does a write that a role rule refuses; the journal keeps it with the rule it passed. */
    override?: string;
}

/** What a door gives each call: the store context, the per-call options, and the tool-side lookups. */
export interface WorkSession {
    ctx: WorkContext;
    call: CallOptions;
    alive: Liveness;
    loadRules?: LoadProjectRules;
    /** The machine file this session edits; tests supply a temporary file. */
    configPath?: string;
    /** The machine's agent sessions for the `sessions` read; tests supply their own. Default: the history index. */
    sessionIndex?: SessionIndex;
    /** The titles of the T3 Code threads that run sessions; tests supply their own. Default: T3 Code's local state. */
    threadTitles?: (sessionIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
    /** Compatibility lookup for a ledger row that has yet to be imported. */
    legacySessionTodo?(ref: string): SessionTodoRow | undefined;
    /** The preflight context; the door builds it (git, the forge, T3 state). */
    context(network: boolean): Promise<ContextReport>;
    /**
     * The machine that runs the store. Absent (every caller of today): callWork refuses nothing, and about answers
     * the facts of a Mac.
     */
    host?: HostFacts;
    /** The caller's access in a store with people; absent or null in a store without people. */
    access?: Access | null;
}

export interface TreeContainer extends RowPairings {
    ref: string;
    type: ItemType;
    state: Item["state"];
    title: string;
    open: number;
    total: number;
    members: (ItemRow & RowPairings)[];
}

export interface TreeResult {
    project: string;
    containers: TreeContainer[];
    spotted: number;
}

export interface ContextResult extends ContextReport {
    session: string | null;
    harness: string;
}

export interface ConfigNotifyEditor extends ResolvedNotify {
    builtInLevel: NotifyLevel;
    minSeverity?: Severity;
    repoPath: string | null;
    layers: (ResolvedNotify["layers"][number] & {
        rule: NotifyRule | null;
        wildcard: boolean;
        fallback?: NotifyLevel;
    })[];
}

export interface ConfigRow {
    type: ItemType;
    fields: { field: RuleField; resolved: Resolved<FieldRule> }[];
    writes: { verb: WriteVerb; resolved: Resolved<RoleRule> }[];
    /** Who may override each refused write. */
    overrides: { verb: WriteVerb; resolved: Resolved<RoleRule> }[];
    /** Who hears about each action on this type (P8 decision 4): the level of each layer and the one that decides. */
    notify: { action: NotifyAction; resolved: ResolvedNotify; editor: ConfigNotifyEditor }[];
}

export interface ConfigResult {
    project: string;
    sources: { layer: string; path: string | null }[];
    rows: ConfigRow[];
}

export type ListResult = ((ItemRow & RowPairings) | Record<string, unknown>)[];

export interface WorkResults {
    list: ListResult;
    count: { count: number };
    projects: string[];
    openers: PathLinkFacts & { roots: Record<string, string> };
    changes: ChangesResult;
    show: ShowResult;
    tree: TreeResult;
    outline: OutlineResult;
    facets: Facets;
    sessions: SessionsResult;
    triage: (TriageRow & RowPairings)[];
    context: ContextResult;
    config: ConfigResult;
    configSet: { changed: NotifyConfigChange[]; file: string };
    spot: WriteData;
    add: AssignData;
    edit: AssignData;
    move: WriteData;
    link: WriteData;
    unlink: WriteData;
    accept: WriteData;
    unaccept: WriteData;
    claim: WriteData;
    release: WriteData;
    finish: WriteData;
    confirm: WriteData;
    drop: WriteData;
    comment: WriteData;
    commentEdit: WriteData;
    commentDelete: WriteData;
    proofEdit: WriteData;
    point: WriteData;
    unpoint: WriteData;
    watch: { item: string; watching: boolean };
    watching: { items: string[] };
    log: WriteData;
    reopen: ReopenData;
    handoff: WriteData;
    addMember: WriteData;
    pair: PairData;
    unpair: { removed: boolean };
    pull: PullReport;
    sync: SyncReport;
    tags: { tags: TagRow[] };
    tagSet: { tag: TagRow };
    tagRename: { items: number; merged: boolean };
    tagDelete: { items: number };
    uiGet: { values: Record<string, UiStateEntry | null> };
    uiSet: { rev: number };
    trigger: WriteData;
    untrigger: WriteData;
    waits: PersonWaits[];
    aiUsage: AiUsageResult;
    reminderDraft: ReminderDraftResult;
    reminderWrite: ReminderWriteResult;
    reminded: WriteData;
    week: WeekResult;
    weekAccept: WeekAcceptResult;
    // Snooze (w_5ijkz4x5).
    snooze: WriteData;
    unsnooze: WriteData;
    // Outside blockers (w_v164gb6b).
    block: WriteData;
    unblock: WriteData;
    // Sprints (w_jdvvcrif).
    sprints: { today: string; sprints: SprintRow[] };
    sprintSet: { sprint: SprintRow };
    sprintDelete: { sprint: SprintRow };
    triggers: TriggersResult;
    triggersRun: TriggerRunReport;
    triggersInstall: TriggerTask & { installed: boolean };
    triggersUninstall: TriggerTaskRemoval & { installed: boolean };
    integrations: IntegrationsResult;
    readers: ReadersResult;
    integrationUse: IntegrationUseResult;
    reply: ReplyResult;
    outbox: OutboxResult;
    outboxRun: OutboxResult;
    agents: AgentsResult;
    startAgent: StartAgentResult;
    intakeRun: IntakeRunResult;
    intakeInstall: TriggerTask & { installed: boolean };
    intakeUninstall: TriggerTaskRemoval & { installed: boolean };
    routines: RoutinesResult;
    routineSet: RoutineSetResult;
    routinesRun: RoutinesRunResult;
    routinesInstall: TriggerTask & { installed: boolean };
    routinesUninstall: TriggerTaskRemoval & { installed: boolean };
    machineSet: {
        path: MachineSettingPath;
        from: MachineSettingValue | null;
        to: MachineSettingValue | null;
        file: string;
    };
    batch: Reply<unknown>[];
    about: About;
    people: { people: Person[] };
    peopleAdd: { person: Person };
    peopleSet: { person: Person };
    connectorShow: ConnectorShown;
    connectorCheck: ConnectorCheck;
    connectorUse: ConnectorShown;
    outside: { pairings: OutsideFacts[] };
    myGet: { values: Record<string, UiStateEntry | null> };
    mySet: { rev: number };
}

export interface PairData {
    pairing: Pairing;
    push: SyncReport;
}

export type WorkHandlers = {
    [M in WorkMethodName]: (params: WorkParams<M>, session: WorkSession) => Promise<Reply<WorkResults[M]>>;
};

function fieldsOf<V extends string | null, B extends boolean | null>(p: {
    where?: V;
    why?: V;
    userSees?: V;
    cost?: V;
    measured?: V;
    existedBefore?: B;
    production?: B;
}) {
    return {
        ...(p.where !== undefined ? { where: p.where } : {}),
        ...(p.why !== undefined ? { why: p.why } : {}),
        ...(p.userSees !== undefined ? { userSees: p.userSees } : {}),
        ...(p.cost !== undefined ? { cost: p.cost } : {}),
        ...(p.measured !== undefined ? { measured: p.measured } : {}),
        ...(p.existedBefore !== undefined ? { existedBefore: p.existedBefore } : {}),
        ...(p.production !== undefined ? { production: p.production } : {}),
    };
}

/** The six wait params of add and edit as the store's wait patch: null clears the whole wait. */
function waitPatchOf(p: {
    waitingFor?: string | null;
    waitingWhat?: WaitKind | null;
    waitingNote?: string | null;
    waitingLink?: string | null;
}): WaitPatch | null | undefined {
    if (p.waitingFor === null) {
        return null;
    }

    const patch = strip({ who: p.waitingFor, what: p.waitingWhat, note: p.waitingNote, link: p.waitingLink });
    return Object.keys(patch).length > 0 ? patch : undefined;
}

function closeCheckPatchOf(p: {
    closeCheck?: string | null;
    closeCheckCommand?: string | null;
}): CloseCheckPatch | null | undefined {
    if (p.closeCheck === null) {
        return null;
    }

    const patch = strip({ text: p.closeCheck, command: p.closeCheckCommand });
    return Object.keys(patch).length > 0 ? patch : undefined;
}

/**
 * The time by which the last observe of a triggersRun call must end (each may take OBSERVE_TIMEOUT_MS), leaving 30 s
 * of the daemon task's 120 s for the firings, the reminders and the notify pass.
 */
const TRIGGERS_RUN_DEADLINE_MS = 90_000;

function triggersMissing(verb: string): Reply<never> {
    return failReply(verb, [
        errorDiagnostic(
            "TRIGGERS_MISSING",
            "This door has no trigger kinds; the work CLI and the work_write MCP tool have them."
        ),
    ]);
}

function triggerSettingsOf(session: WorkSession): TriggerSettings {
    return resolveTriggerSettings(readWorkConfig(session.configPath).value.machine?.triggers);
}

/** The machine's reminder settings (w_q6oyrv10, w_uaw57n2p). */
function reminderSettingsOf(session: WorkSession): ReminderSettings {
    return resolveReminderSettings(readWorkConfig(session.configPath).value.machine?.reminders);
}

/** "GitLab merge request · approved alice", or "Date 2026-12-15 · reached" for a target that is no link. */
function triggerLabel(kind: TriggerKind | undefined, def: TriggerDef): string {
    const event = kind?.events.find((spec) => spec.id === def.on)?.label ?? def.on;
    const target = /^https?:\/\//.test(def.target) ? "" : ` ${def.target}`;
    return `${kind?.label ?? def.kind}${target} · ${event}${def.arg !== undefined ? ` ${def.arg}` : ""}`;
}

/**
 * The forge item a review wait's link names, read by the kind that accepts it (P3 decision 8). A link no kind reads
 * keeps the wait and warns NO_TRIGGER_KIND: nothing will clear that wait by itself.
 */
async function reviewTargetOf(
    session: WorkSession,
    wait: { what?: string; link?: string },
    warnings: Diagnostic[]
): Promise<ReviewTarget | undefined> {
    const link = wait.link?.trim();

    if (wait.what !== "review" || link === undefined || link.length === 0) {
        return undefined;
    }

    const port = session.ctx.ports.triggers;

    if (port === undefined) {
        warnings.push(
            infoDiagnostic("TRIGGERS_MISSING", "This door has no trigger kinds; no trigger watches the review link.")
        );
        return undefined;
    }

    const kinds = port.kinds();
    const kind = kinds.find((candidate) => candidate.accepts(link));
    const normalized = kind === undefined ? undefined : await kind.normalize(link);

    if (kind === undefined || normalized === undefined || !normalized.ok) {
        const why = normalized !== undefined && !normalized.ok ? ` (${normalized.error})` : "";
        warnings.push(
            warningDiagnostic(
                "NO_TRIGGER_KIND",
                `No trigger kind reads ${link}${why}; the wait stays and nothing clears it by itself. Kinds: ${kinds.map((k) => k.id).join(", ")}.`,
                "waitingLink"
            )
        );
        return undefined;
    }

    return { kind: kind.id, target: normalized.target };
}

/** A trigger that no daemon task runs never fires by itself: while the task is missing, the reply names its install. */
async function scheduleHint(port: TriggerPort): Promise<NextAction[]> {
    return (await port.scheduled()) === false
        ? [{ do: `no daemon task runs the triggers yet; install it with ${workTriggersInstallCommand()}` }]
        : [];
}

/** The waiting-for filter of list and outline: `any` and `none` are reserved words, as `me` and `none` are for the worker. */
function waitingFilter(values: string | string[] | undefined): WaitMatch[] | undefined {
    return listOf(values)?.map((value): WaitMatch => {
        const lower = value.toLowerCase();
        return lower === "any" ? { any: true } : lower === "none" ? { none: true } : { who: value };
    });
}

// Assignee (w_vzmvwho2).
/** The caller as an assignee: the owner is "owner" (a person: the handle), an agent its session id; null for neither. */
function selfAssignee(actor: Actor): string | null {
    return identityOf(actor).assignee;
}

/** The assignee filter of list and outline: `me`, `any` and `none` are reserved words, as they are for the worker. */
function assigneeFilter(values: string | string[] | undefined, actor: Actor): AssigneeMatch[] | undefined {
    return listOf(values)?.map((value): AssigneeMatch => {
        const lower = value.toLowerCase();

        if (lower === "me") {
            return { who: selfAssignee(actor) ?? "-" };
        }

        return lower === "any" ? { any: true } : lower === "none" ? { none: true } : { who: value };
    });
}

/** The about filter (w_o3zg6wel): names as typed; `me` is the caller, the owner by the words a mention names it with. */
function aboutFilter(values: string | string[] | undefined, actor: Actor): string[] | undefined {
    return listOf(values)?.flatMap((value) => {
        if (value.toLowerCase() !== "me") {
            return [value];
        }

        return [...identityOf(actor).names];
    });
}

/**
 * The assignee an add or an edit stores: "me" is the caller (the owner, or this session), `null` clears it. `any` and
 * `none` are words of the filter, so they are refused as a name.
 */
function assigneeOf(
    verb: string,
    value: string | null | undefined,
    actor: Actor
): { value: string | null | undefined } | { refused: Reply<never> } {
    if (value === undefined || value === null) {
        return { value };
    }

    const typed = value.trim();
    const lower = typed.toLowerCase();

    if (typed.length === 0) {
        return { value: undefined };
    }

    if (lower === "any" || lower === "none") {
        return {
            refused: failReply(verb, [
                errorDiagnostic(
                    "BAD_ASSIGNEE",
                    `"${typed}" is a word of the --assignee filter, not a name; give a person, a role, a team or me (--no-assignee clears it).`,
                    "assignee"
                ),
            ]),
        };
    }

    if (lower !== "me") {
        return { value: typed };
    }

    const self = selfAssignee(actor);
    return self !== null
        ? { value: self }
        : {
              refused: failReply(verb, [
                  errorDiagnostic(
                      "BAD_ASSIGNEE",
                      "This caller has no session, so me names nobody; give a name.",
                      "assignee"
                  ),
              ]),
          };
}

// Snooze (w_5ijkz4x5).
/** The note of a default list that left snoozed items out: how many, and how to list them; none when it left none. */
function snoozedHidden(db: WorkContext["db"], query: ListQuery): Diagnostic[] {
    const hidden = countListItems(db, { ...query, snoozed: "only" });
    const count = hidden.ok ? hidden.count : 0;
    return count > 0
        ? [
              infoDiagnostic(
                  "SNOOZED_HIDDEN",
                  `${count} snoozed item${count === 1 ? " is" : "s are"} left out until the day; --snoozed show lists ${count === 1 ? "it" : "them"}.`
              ),
          ]
        : [];
}

// Outside blockers (w_v164gb6b).
/** The events that clear an outside blocker when none is given: it merged, or it was closed without a merge. */
const BLOCKER_EVENTS: readonly string[] = ["merged", "closed"];

/** Today as a local day YYYY-MM-DD, by the session's clock. */
function localDay(session: WorkSession): string {
    return localMinute(new Date(nowOf(session))).slice(0, 10);
}

function strip<T extends Record<string, unknown>>(value: T): T {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as T;
}

/** The columns of `list --fields` that a plain row does not carry; each kind is read only when a caller asks for it. */
const FAMILY_COLUMNS = ["parent", "children"];
const ITEM_COLUMNS = ["rank", "due", "tags", "updated", "created", "waiting", "rev"];
/** The row of `list --order updated` without `--fields`: the plain row and when the item changed last. */
const UPDATED_LIST_COLUMNS = [
    "ref",
    "state",
    "type",
    "severity",
    "worker",
    "title",
    "project",
    "slot",
    "origin",
    "updated",
];

/**
 * The worker filter of list and outline. "me" is this session. An owner at the hub or the widget has no session, so
 * "me" for an owner is every item whose last worker was an owner, at any surface.
 */
function workerFilter(worker: string | string[] | undefined, actor: Actor): Pick<ListFilter, "workers"> {
    const values = listOf(worker);

    if (values === undefined) {
        return {};
    }

    return {
        workers: values.map((value) => {
            if (value === "none") {
                return { none: true };
            }

            if (value !== "me") {
                return { session: value };
            }

            return selfWorker(actor);
        }),
    };
}

/** "me" as a worker: an owner at any surface (a person: their own human writes), else this session. */
function selfWorker(actor: Actor): { kind: "owner"; person?: string } | { session: string; person?: string } {
    const person = actor.person === undefined ? {} : { person: actor.person.id };
    return identityOf(actor).ownerKind ? { kind: "owner", ...person } : { session: actor.sessionId ?? "-", ...person };
}

/** One value or a comma list, or an array of them, as a list; absent stays absent. */
function listOf(value: string | string[] | undefined): string[] | undefined {
    if (value === undefined) {
        return undefined;
    }

    return (Array.isArray(value) ? value : [value])
        .flatMap((entry) => entry.split(","))
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
}

/** The filters list and outline share, from the method table's params to the store's filter. */
function readFilterOf(
    p: {
        projects?: string[];
        tag?: string | string[];
        tagMode?: "any" | "all";
        notTag?: string[];
        worker?: string | string[];
        ready?: boolean;
        blocked?: boolean;
        createdAfter?: string;
        createdBefore?: string;
        createdBy?: string | string[];
        waitingFor?: string | string[];
        waitingWhat?: WaitKind[];
        assignee?: string | string[];
        about?: string | string[];
        snoozed?: "hide" | "show" | "only";
        waitingDays?: number;
    },
    actor: Actor,
    now: string
): Partial<ListFilter> {
    return strip({
        projects: p.projects,
        tags: listOf(p.tag),
        tagMode: p.tagMode,
        notTags: p.notTag,
        ...workerFilter(p.worker, actor),
        ready: p.ready,
        blocked: p.blocked,
        createdAfter: p.createdAfter,
        createdBefore: p.createdBefore,
        waiting: waitingFilter(p.waitingFor),
        waitingWhat: p.waitingWhat,
        assignees: assigneeFilter(p.assignee, actor),
        about: aboutFilter(p.about, actor),
        // Snooze (w_5ijkz4x5): list and outline leave out a snoozed item unless asked.
        snoozed: p.snoozed ?? "hide",
        // Old waits (w_uaw57n2p): the cutoff is the caller's clock less the days.
        waitingSinceBefore:
            p.waitingDays === undefined
                ? undefined
                : new Date(Date.parse(now) - p.waitingDays * 86_400_000).toISOString(),
        creators: listOf(p.createdBy)?.map((value): CreatorMatch => {
            if (value === "owner" || value === "agent") {
                return { kind: value };
            }

            if (value !== "me") {
                return { session: value };
            }

            return selfWorker(actor);
        }),
    });
}

const LIST_ORDER = { created: undefined, updated: "updated", rank: "manual", due: "due" } as const;

/** The store query of the filters list and count share (w_5spr2xrb), so a count counts the rows a list gives. */
function listQueryOf(p: WorkParams<"count">, session: WorkSession): ListQuery {
    return strip({
        project: p.project,
        under: p.under,
        spottedIn: p.spottedIn,
        states: p.state,
        types: p.type,
        severities: p.severity,
        ...readFilterOf(p, session.ctx.actor, nowOf(session)),
        pairingStates: p.pairing,
        due: p.due,
        start: p.start,
        deep: p.deep,
        top: p.top,
        q: p.q,
        updatedSince: p.since,
        updatedUntil: p.until,
        localNow: localMinute(new Date(nowOf(session))),
    });
}

function pickColumns(db: WorkContext["db"], rows: ItemRow[], fields: readonly string[]): Record<string, unknown>[] {
    const refs = rows.map((row) => row.ref);
    const family = fields.some((field) => FAMILY_COLUMNS.includes(field)) ? familyOf(db, refs) : null;
    const items =
        refs.length > 0 && fields.some((field) => ITEM_COLUMNS.includes(field))
            ? new Map(selectItems(db, { ids: refs, limit: 5000 }).map((item) => [item.id as string, item]))
            : null;
    return rows.map((row) => {
        const item = items?.get(row.ref);
        const all: Record<string, unknown> = {
            ...row,
            ...family?.get(row.ref),
            ...(item !== undefined
                ? {
                      rank: item.rank,
                      due: item.fields.due,
                      tags: item.tags,
                      updated: item.updatedTs,
                      created: item.createdTs,
                      waiting: waitingRowOf(item.fields.waitingFor),
                      rev: item.rev,
                  }
                : {}),
        };
        const picked = Object.fromEntries(fields.map((field) => [field, all[field]]));
        // The whole row says it in its origin line. A picked title or origin must not lose the warning.
        const outside =
            fields.includes("origin") && row.origin !== undefined
                ? true
                : fields.includes("title") && foundUnaccepted(db, row.ref, row.origin !== undefined);
        return outside ? { ...picked, outside: OUTSIDE_TEXT } : picked;
    });
}

/**
 * After an add or an edit that gave the item to an agent session, that session is told once (w_avqbr4be), unless the
 * call says tell false or it is a dry run. A name no session of this machine carries (a person, a team) tells nobody.
 */
async function toldAssignee(
    session: WorkSession,
    reply: Reply<WriteData>,
    given: { assignee: string | null | undefined; before: string | undefined; tell: boolean | undefined }
): Promise<Reply<AssignData>> {
    if (!reply.ok || given.tell === false || session.call.dryRun === true) {
        return reply;
    }

    const { assignee } = given;
    const item = reply.data.items[0];
    const seq = reply.data.changes.at(-1);

    if (typeof assignee !== "string" || assignee === given.before || item === undefined || seq === undefined) {
        return reply;
    }

    const harness = sessionHarness(session.ctx.db, session.sessionIndex ?? historySessionIndex(), assignee);

    if (harness === null) {
        return reply;
    }

    const told = await tellAssignee(callContext(session), { item, seq, sessionId: assignee, harness });

    if (told === null) {
        return reply;
    }

    return {
        ...reply,
        data: { ...reply.data, told: told.told },
        diagnostics: [...reply.diagnostics, ...told.diagnostics],
    };
}

/** The start, due day and estimate a call gives, or undefined when it gives none. */
function planOf(p: { start?: string; due?: string; estimate?: number }): ItemPlan | undefined {
    const plan = strip({ start: p.start, due: p.due, estimate: p.estimate });
    return Object.keys(plan).length > 0 ? plan : undefined;
}
/** A planning date must be a real day. The check is here and not in the schema, so the reply names the flag. */
function planRefusal(verb: string, p: { start?: string | null; due?: string | null }): Reply<never> | null {
    for (const key of ["start", "due"] as const) {
        const value = p[key];

        if (typeof value === "string" && !isIsoDay(value)) {
            return failReply(verb, [
                errorDiagnostic("INVALID_DATE", `--${key} takes a day as YYYY-MM-DD, not "${value}".`, key),
            ]);
        }
    }

    return null;
}

/**
 * The params of an add with its template's fields filled in (M1-15): the template is looked up by id or name among
 * the saved "work.templates" and the built-ins, in the project the item lands in.
 */
/**
 * The session an add runs in: a child lives in its parent's project, whatever project the caller stands in (a web
 * call without one, a CLI in another checkout), so it never lands in "unknown" beside its parent (W3-9). The rules
 * the caller's project carried do not apply there, so they are left for the write to resolve.
 */
function inParentProject(session: WorkSession, parent: string | undefined): WorkSession {
    const project = parent === undefined ? undefined : sqlView(session.ctx.db).resolve(parent)?.item.project;

    if (project === undefined || project === session.ctx.project) {
        return session;
    }

    const { rules: _callerRules, ...ctx } = session.ctx;
    return { ...session, ctx: { ...ctx, project } };
}

function withTemplate(session: WorkSession, p: WorkParams<"add">): WorkParams<"add"> | Reply<never> {
    if (p.template === undefined) {
        return p;
    }

    const db = session.ctx.db;
    const parentProject = p.parent === undefined ? undefined : sqlView(db).resolve(p.parent)?.item.project;
    const project = parentProject ?? session.ctx.project;
    const saved = parseTemplates(uiGet(db, [WORK_TEMPLATES_KEY])[WORK_TEMPLATES_KEY]?.value);
    const template = findTemplate(saved, project, p.template);

    if (template === undefined) {
        return failReply("add", [
            errorDiagnostic(
                "NOT_FOUND",
                `No template "${p.template}" in ${project}; \`${workTemplatesCommand()}\` lists the saved ones, and bug-report, feature-acceptance and test-case are built in.`,
                "template"
            ),
        ]);
    }

    return { ...p, ...templatedAdd(template, p) };
}

/** The session's context with this call's owner words and override. */
function callContext(session: WorkSession): WorkContext {
    return {
        ...session.ctx,
        ...(session.call.ownerSaid !== undefined ? { ownerSaid: session.call.ownerSaid } : {}),
        ...(session.call.override !== undefined ? { override: session.call.override } : {}),
    };
}

function intakeAsk(session: WorkSession): { ctx: WorkContext; dryRun: boolean } {
    return { ctx: callContext(session), dryRun: session.call.dryRun === true };
}

function run(session: WorkSession, command: WorkCommand): Promise<Reply<WriteData>> {
    const ctx = callContext(session);
    return write(ctx, command, strip({ request: session.call.request, dryRun: session.call.dryRun }));
}

/** The sync's view of this call's project, or a refusal when the door has no connectors or the ref is unknown. */
function syncOf(session: WorkSession, verb: string): { deps: SyncDeps } | { refused: Reply<never> } {
    const port = session.ctx.ports.connectors;

    if (port === undefined) {
        return {
            refused: failReply(verb, [
                errorDiagnostic(
                    "CONNECTORS_MISSING",
                    "This door has no connectors; the work CLI and the work_write MCP tool have them."
                ),
            ]),
        };
    }

    return { deps: port.syncDeps() };
}

/** The caller's roles question for a hand push: its own session, its leads and whether it is the owner. */
async function callerAsk(session: WorkSession): Promise<RoleAsk> {
    const env = await envOf(session.ctx);
    return roleAskOf(env.actor, env.lineage);
}

function itemOf(session: WorkSession, verb: string, ref: string): { item: Item } | { refused: Reply<never> } {
    const shown = showItem(session.ctx.db, ref);

    if (shown === null) {
        return { refused: failReply(verb, [errorDiagnostic("NOT_FOUND", `No item ${ref}.`, "ref")]) };
    }

    return { item: shown.item };
}

function knownConnector(deps: SyncDeps, verb: string, id: string): Reply<never> | null {
    if (Object.hasOwn(deps.connectors, id)) {
        return null;
    }

    return failReply(verb, [
        errorDiagnostic(
            "UNKNOWN_CONNECTOR",
            `No connector ${id}. Connectors: ${Object.keys(deps.connectors).join(", ") || "none"}.`,
            "connector"
        ),
    ]);
}

/** A rule editor shows the stored level and threshold, rather than testing an event with no severity. */
function notifyForConfig({
    loaded,
    type,
    action,
}: {
    loaded: LoadedRules;
    type: ItemType;
    action: NotifyAction;
}): ConfigNotifyEditor {
    const builtInLevel = defaultNotify({ type, action });
    const result: ConfigNotifyEditor = {
        level: builtInLevel,
        from: "default",
        builtInLevel,
        repoPath: loaded.sources.find((source) => source.layer === "config.repo")?.path ?? null,
        layers: [{ layer: "default", value: builtInLevel, rule: null, wildcard: false }],
    };

    for (const entry of loaded.notifyLayers) {
        // The surface overrides come last, as resolveNotify applies them, so the grid shows what a surface delivers.
        if (
            entry.layer !== "config.global" &&
            entry.layer !== "config.repo" &&
            entry.layer !== "config.project" &&
            entry.layer !== "surface.hub" &&
            entry.layer !== "surface.widget"
        ) {
            continue;
        }

        const concrete = entry.rules?.notify?.[type]?.[action];
        const fallback = entry.rules?.notify?.["*"]?.[action];
        const rule = concrete ?? fallback;
        const level = typeof rule === "string" ? rule : rule?.level;
        result.layers.push({
            layer: entry.layer,
            ...(level !== undefined ? { value: level } : {}),
            rule: rule ?? null,
            wildcard: concrete === undefined && rule !== undefined,
            ...(concrete && fallback ? { fallback: typeof fallback === "string" ? fallback : fallback.level } : {}),
        });

        if (level !== undefined) {
            result.level = level;
            result.from = entry.layer;
            result.minSeverity = typeof rule === "object" ? rule.minSeverity : undefined;
        }
    }

    return result;
}

function rulesForConfig(session: WorkSession, project: string): Promise<LoadedRules> {
    const repoRoot = project === session.ctx.project ? session.ctx.actor.repoRoot : null;
    const itemRoots = repoRoot
        ? []
        : session.ctx.db
              .query<{ root: string }, [string]>(
                  `SELECT json_extract(created_by, '$.repoRoot') AS root
                   FROM items WHERE project = ?1 AND json_extract(created_by, '$.project') = ?1
                     AND typeof(json_extract(created_by, '$.repoRoot')) = 'text'
                   GROUP BY root ORDER BY MAX(updated_ts) DESC, root`
              )
              .all(project)
              .map(({ root }) => root);
    const location = {
        project,
        repoRoot,
        itemRoots,
    };
    return session.loadRules
        ? session.loadRules(location)
        : loadWorkRules({ ...location, configPath: session.configPath });
}

/** A tag that a state gives is the store's: it has no registry row, and a rename or a delete never touches it. */
function tagRefusal(verb: string, name: string, field: string): Reply<never> | null {
    if (name === "") {
        return failReply(verb, [errorDiagnostic("FIELD_REQUIRED", "A tag name is required.", field)]);
    }

    return isDerivedTag(name)
        ? failReply(verb, [
              errorDiagnostic("TAG_DERIVED", `The store sets ${name} from the state; it cannot be changed.`, field),
          ])
        : null;
}

function nowOf(session: WorkSession): string {
    return session.ctx.now?.() ?? new Date().toISOString();
}

/** One write lock around a registry change; a dry run rolls it back after reading the result. */
function inTransaction<T>(db: WorkContext["db"], dryRun: boolean, body: () => T): T {
    db.run("BEGIN IMMEDIATE");

    try {
        const result = body();
        db.run(dryRun ? "ROLLBACK" : "COMMIT");
        return result;
    } catch (error) {
        db.run("ROLLBACK");
        throw error;
    }
}

/** The items side of a tag rename or delete: one write of one edit per item that carries the tag in any spelling. */
async function retagItems(
    session: WorkSession,
    input: { verb: string; from: string; to: string | null; project?: string }
): Promise<
    | { ok: true; items: number; extra: { diagnostics?: Diagnostic[]; receipt?: ReplyReceipt; dryRun?: boolean } }
    | { ok: false; reply: Reply<never> }
> {
    const refs = taggedItems(session.ctx.db, input.from, input.project);

    if (refs.length === 0) {
        return { ok: true, items: 0, extra: session.call.dryRun === true ? { dryRun: true } : {} };
    }

    const reply = await run(session, { verb: "retag", refs, from: input.from, to: input.to });

    if (!reply.ok) {
        return { ok: false, reply: failReply(input.verb, reply.diagnostics, reply.next) };
    }

    return {
        ok: true,
        items: reply.data.items.length,
        extra: strip({ diagnostics: reply.diagnostics, receipt: reply.receipt, dryRun: reply.dryRun }),
    };
}

/** The tags of an add or an edit in the registry's spelling, one per case-insensitive name. */
function tagsOf(session: WorkSession, tags: string[] | undefined, ref?: string): string[] | undefined {
    if (tags === undefined) {
        return undefined;
    }

    const project = ref === undefined ? session.ctx.project : sqlView(session.ctx.db).resolve(ref)?.item.project;
    return canonicalTags(session.ctx.db, tags, project);
}

/**
 * Soft checks of an add or an edit that the store accepts: a start after the due day, a title that belongs in the
 * text. They ride the reply (and a dry run's reply) as warnings on the field.
 */
function planWarnings(p: { title?: string; start?: string | null; due?: string | null }, item?: Item): Diagnostic[] {
    const start = p.start === undefined ? item?.fields.start : (p.start ?? undefined);
    const due = p.due === undefined ? item?.fields.due : (p.due ?? undefined);
    const title = p.title?.trim() ?? "";
    const out: Diagnostic[] = [];

    if (start !== undefined && due !== undefined && start > due) {
        out.push(warningDiagnostic("START_AFTER_DUE", `The start ${start} is after the due day ${due}.`, "start"));
    }

    if (title.length > TITLE_SOFT_LIMIT) {
        out.push(
            warningDiagnostic(
                "TITLE_LONG",
                `The title has ${title.length} characters; over ${TITLE_SOFT_LIMIT}, move the rest into the text.`,
                "title"
            )
        );
    }

    return out;
}

/**
 * A finish without a proof: the refusal names the item's close check (in `data.closeCheck`), so every door shows how
 * to verify it before the caller finishes it. The next action is the finish call, which each door prints in its own
 * form (the CLI as `tools work finish <ref> --proof …`).
 */
function proofRequired(session: WorkSession, ref: string): Reply<never> {
    const item = sqlView(session.ctx.db).resolve(ref)?.item;

    if (item === undefined) {
        return failReply("finish", [errorDiagnostic("NOT_FOUND", `No item ${ref}.`)]);
    }

    const check = item.fields.closeCheck;
    const how =
        check === undefined
            ? ""
            : ` How to verify it: ${check.text}${check.command !== undefined ? ` (run: ${check.command})` : ""}.`;
    return failReply(
        "finish",
        [
            {
                ...errorDiagnostic(
                    "PROOF_REQUIRED",
                    `--proof is required: the command, where it ran, the commit.${how}`,
                    "proof"
                ),
                data: { closeCheck: check ?? null },
            },
        ],
        [
            {
                do: "finish it with its proof",
                call: { method: "finish", params: { ref: item.id, proof: "<the command, where it ran, the commit>" } },
            },
        ]
    );
}

const TITLE_SOFT_LIMIT = 200;

function withWarnings<T>(reply: Reply<T>, warnings: readonly Diagnostic[]): Reply<T> {
    return warnings.length === 0 ? reply : { ...reply, diagnostics: [...reply.diagnostics, ...warnings] };
}

// Hosted mode (w_ht2rt8jm): a handler of a new method calls a port; a host without the port refuses.
const PEOPLE_FIELDS: Record<PeopleErrorCode, string> = {
    BAD_HANDLE: "handle",
    HANDLE_TAKEN: "handle",
    BAD_ACCESS: "access",
};

function peopleOf(session: WorkSession, verb: string): { port: PeoplePort } | { refused: Reply<never> } {
    const port = session.ctx.ports.people;

    if (port === undefined) {
        return { refused: failReply(verb, [peopleMissing()]) };
    }

    return { port };
}

function peopleMissing(): Diagnostic {
    return errorDiagnostic("PEOPLE_MISSING", "This store has no people: it is the store of one Mac.");
}

/** The refusal of a connector method whose port member this host lacks. */
function connectorsMissing(verb: string, member: string): Reply<never> {
    return failReply(verb, [
        errorDiagnostic("NO_CAPABILITY", `This store's connectors cannot ${member} a connector here.`),
    ]);
}

/** Runs a port call; a PortRefusal or a PeopleError becomes a failed reply with its code. */
async function viaPort<T>(verb: string, call: () => Promise<T> | T): Promise<{ value: T } | { refused: Reply<never> }> {
    try {
        return { value: await call() };
    } catch (error) {
        if (error instanceof PortRefusal) {
            return { refused: failReply(verb, [errorDiagnostic(error.code, error.message, error.field)]) };
        }

        if (error instanceof PeopleError) {
            return {
                refused: failReply(verb, [errorDiagnostic(error.code, error.message, PEOPLE_FIELDS[error.code])]),
            };
        }

        throw error;
    }
}

/** A write of a port has no rollback, so a dry run of it is refused before the port runs. */
function noDryRun(session: WorkSession, verb: string): Reply<never> | null {
    return session.call.dryRun === true
        ? failReply(verb, [errorDiagnostic("NO_DRY_RUN", `${verb} has no dry run; nothing was written.`)])
        : null;
}

/**
 * A write outside the journal (a person's row, a person's UI value) keeps its reply under the caller's request id,
 * as a journal write does, so a repeat of the id answers the stored reply instead of writing again. Only a reply
 * that wrote is kept: a refused one changed nothing, and its repeat runs again.
 */
async function onceByRequest<T>(session: WorkSession, run: () => Promise<Reply<T>>): Promise<Reply<T>> {
    const request = session.call.request;

    if (request === undefined || session.call.dryRun === true) {
        return run();
    }

    const principal = identityOf(session.ctx.actor).principal;
    const stored = replayOf(session.ctx.db, principal, request);

    if (stored !== null) {
        // The row was kept by this method under this principal and id, so it holds this method's reply.
        return stored as Reply<T>;
    }

    const reply = await run();

    if (reply.ok) {
        storeReply(session.ctx.db, principal, request, reply, nowOf(session));
    }

    return reply;
}

/**
 * The caller's access as the people rows hold it now: a call of a batch may have changed it or revoked the caller.
 * Undefined in a store without people; "revoked" when the row is gone or revoked.
 */
function currentAccessOf(session: WorkSession): Access | null | "revoked" | undefined {
    const person = session.ctx.actor.person;
    const port = session.ctx.ports.people;

    if (person === undefined || port === undefined || session.access === undefined || session.access === null) {
        return session.access;
    }

    const row = port.list().find((candidate) => candidate.id === person.id);
    return row === undefined || row.revokedTs !== null ? "revoked" : row.access;
}

function personNamed(people: readonly Person[], wanted: string): Person | undefined {
    const lower = wanted.toLowerCase();
    return people.find((person) => person.id === wanted || person.handle.toLowerCase() === lower);
}

/** The answer of uiSet and mySet. */
function uiSetReply(input: {
    verb: "uiSet" | "mySet";
    p: { key: string; ifRev?: number };
    outcome: UiSetOutcome;
    dryRun: boolean;
}): Reply<{ rev: number }> {
    const { verb, p, outcome, dryRun } = input;
    if (outcome.ok) {
        return okReply(verb, { rev: outcome.rev }, dryRun ? { dryRun } : {});
    }

    if (outcome.code !== "REV_CONFLICT") {
        return failReply(verb, [
            errorDiagnostic(outcome.code, outcome.message, outcome.code === "BAD_KEY" ? "key" : "value"),
        ]);
    }

    return failReply(verb, [
        {
            ...errorDiagnostic(
                "REV_CONFLICT",
                `${p.key} is at revision ${outcome.rev}, not ${p.ifRev}; read it again. Nothing was written.`,
                "ifRev"
            ),
            data: {
                rev: outcome.rev,
                ...(outcome.changedTs !== undefined ? { changedTs: outcome.changedTs } : {}),
                fields: ["value"],
            },
        },
    ]);
}

export const workHandlers: WorkHandlers = {
    async list(p, session) {
        if (p.after !== undefined && p.under !== undefined) {
            return failReply("list", [
                errorDiagnostic(
                    "INCOMPATIBLE_FILTERS",
                    "Page by creation order without the slot-ordered under filter."
                ),
            ]);
        }

        if (p.after !== undefined && p.order === "updated") {
            return failReply("list", [
                errorDiagnostic(
                    "INCOMPATIBLE_FILTERS",
                    "The after cursor pages by creation order; with order updated, ask for a limit instead."
                ),
            ]);
        }

        const query = {
            ...listQueryOf(p, session),
            ...strip({
                limit: p.byEvent === true ? (p.limit ?? READ_CAP) : p.limit,
                after: p.after,
                order: p.order === undefined ? undefined : LIST_ORDER[p.order],
                endedByEvent: p.byEvent === true ? strip({ since: p.since }) : undefined,
            }),
        };
        // One snapshot: a row must not carry the end of one moment and the revision of a later one, because an Undo
        // sends that revision back.
        const read = session.ctx.db.transaction(() => {
            const result = listItems(session.ctx.db, query);

            if (!result.ok) {
                return result;
            }

            if (p.byEvent === true) {
                result.rows = result.rows.map((row) => ({
                    ...row,
                    eventEnded: itemEndedByEventAt(session.ctx.db, row.ref) ?? undefined,
                    reopenTells: reopenTells(session.ctx.db, row.ref),
                }));
            }

            const fields = p.fields ?? (p.order === "updated" ? UPDATED_LIST_COLUMNS : undefined);
            const rows: ListResult = fields ? pickColumns(session.ctx.db, result.rows, fields) : result.rows;
            // Snooze (w_5ijkz4x5): the default list leaves snoozed items out and says how many.
            const notes = p.snoozed === undefined ? snoozedHidden(session.ctx.db, query) : [];
            return { ok: true as const, result, rows, notes };
        })();

        if (!read.ok) {
            return failReply("list", [errorDiagnostic("NOT_FOUND", `No item ${read.missing}.`)]);
        }

        const { result, rows, notes } = read;

        if (p.pairing === undefined) {
            return okReply("list", rows, { diagnostics: notes });
        }

        // A row carries only the pairings in the asked states, the ones the filter matched it by.
        const asked = new Set<string>(p.pairing);
        const withPairings = await pairingsForRows(
            session.ctx,
            result.rows.map((row) => row.ref)
        );
        return okReply(
            "list",
            rows.map((row, index) => {
                const pairings = withPairings(result.rows[index]).pairings?.filter((pairing) =>
                    asked.has(pairing.state)
                );
                return pairings !== undefined && pairings.length > 0 ? { ...row, pairings } : row;
            }),
            { diagnostics: notes }
        );
    },

    async count(p, session) {
        const query = listQueryOf(p, session);
        const result = countListItems(session.ctx.db, query);

        if (!result.ok) {
            return failReply("count", [errorDiagnostic("NOT_FOUND", `No item ${result.missing}.`)]);
        }

        // The same note as list: the default leaves snoozed items out and says how many.
        const notes = p.snoozed === undefined ? snoozedHidden(session.ctx.db, query) : [];
        return okReply("count", { count: result.count }, { diagnostics: notes });
    },

    async projects(_p, session) {
        const rows = session.ctx.db
            .query<{ project: string }, []>("SELECT DISTINCT project FROM items ORDER BY project")
            .all();
        return okReply(
            "projects",
            rows.map((row) => row.project)
        );
    },

    async openers(_p, session) {
        const config = readWorkConfig(session.configPath).value;
        // A path with no start ("src/a.ts:3") opens in the project's checkout: the one the machine file names, else the
        // one its changes were made in.
        const roots = projectCheckouts(session.ctx.db);

        for (const [project, entry] of Object.entries(config.projects ?? {})) {
            const root = entry.roots?.[0];

            if (root !== undefined) {
                roots[project] = root;
            }
        }

        return okReply("openers", { ...pathLinkFacts({ chosen: config.machine?.links?.paths ?? {} }), roots });
    },

    async show(p, session) {
        const db = session.ctx.db;
        const ref = p.ref.trim();
        const watcher = watcherOf(session.ctx.actor);
        let shown = showItem(db, ref, watcher);
        if (shown === null && ref.startsWith("t_")) {
            const imported = db
                .query<{ item: string }, [string, string]>(
                    "SELECT item FROM pointers WHERE kind = ? AND json_extract(meta, '$.id') = ? LIMIT 1"
                )
                .get(SESSION_TODO_POINTER, ref);
            if (imported) {
                shown = showItem(db, imported.item, watcher);
            } else {
                const row = session.legacySessionTodo?.(ref);
                if (row) {
                    shown = {
                        item: legacySessionTodoItem(row),
                        refs: { out: [], in: [] },
                        pointers: [],
                        log: [],
                        ancestors: [],
                        children: [],
                        watching: false,
                    };
                }
            }
        }
        if (shown === null) {
            return failReply("show", [errorDiagnostic("NOT_FOUND", `No item ${p.ref}.`)]);
        }

        // The pairings ride the read, so a detail view shows each outside copy with its state.
        const { pairings } = (await pairingsForRows(session.ctx, [shown.item.id]))({ ref: shown.item.id });
        // So do the pages of the bare references its proofs and comments name, so a reader can link them.
        const links = await textLinksOf(db, shown);
        return okReply("show", {
            ...shown,
            ...(pairings === undefined ? {} : { pairings }),
            ...(links === undefined ? {} : { links }),
        });
    },

    async tree(p, session) {
        const project = p.project ?? session.ctx.project;
        const containers = selectItems(session.ctx.db, {
            project,
            types: ["handoff", "epic"],
            ...(p.all === true ? {} : { states: [...OPEN_STATES] }),
            limit: 5000,
        });
        const grouped = membersByContainer(
            session.ctx.db,
            containers.map((item) => item.id)
        );
        const out: TreeContainer[] = containers.map((item) => {
            const members = grouped.get(item.id) ?? [];
            return {
                ref: item.id,
                type: item.type,
                state: item.state,
                title: item.title,
                open: members.filter((m) => isOpenState(m.state)).length,
                total: members.length,
                members,
            };
        });
        const spotted = countItems(session.ctx.db, { project, states: ["spotted"] });
        const withPairings = await pairingsForRows(
            session.ctx,
            out.flatMap((row) => [row.ref, ...row.members.map((member) => member.ref)])
        );
        return okReply("tree", {
            project,
            containers: out.map((row) => withPairings({ ...row, members: row.members.map(withPairings) })),
            spotted,
        });
    },

    async outline(p, session) {
        const result = outline(
            session.ctx.db,
            strip({
                project: p.project,
                // No project, no projects and no root: every project.
                all: p.all ?? (p.project === undefined && p.projects === undefined && p.root === undefined),
                root: p.root,
                depth: p.depth,
                states: p.state,
                types: p.type,
                severities: p.severity,
                ...readFilterOf(p, session.ctx.actor, nowOf(session)),
                localNow: localMinute(new Date(nowOf(session))),
                q: p.q,
                closed: p.closed,
                order: p.order,
                limit: p.limit,
            })
        );
        return "missing" in result
            ? failReply("outline", [errorDiagnostic("NOT_FOUND", `No item ${result.missing}.`)])
            : okReply("outline", result);
    },

    async facets(p, session) {
        const result = facets(
            session.ctx.db,
            strip({
                project: p.root === undefined ? p.project : undefined,
                projects: p.projects,
                all: p.all,
                root: p.root,
            })
        );
        return "missing" in result
            ? failReply("facets", [errorDiagnostic("NOT_FOUND", `No item ${result.missing}.`)])
            : okReply("facets", result);
    },

    async sessions(p, session) {
        return okReply(
            "sessions",
            await namedSessions({
                db: session.ctx.db,
                alive: session.alive,
                index: session.sessionIndex ?? historySessionIndex(),
                threadTitles: session.threadTitles ?? t3ThreadTitles,
                now: Date.parse(nowOf(session)),
                ...strip({ project: p.project, q: p.q, live: p.live, hours: p.hours, limit: p.limit }),
            })
        );
    },

    async changes(p, session) {
        const item = p.item === undefined ? undefined : (sqlView(session.ctx.db).resolve(p.item)?.item.id ?? p.item);
        // The CLI gives every value as text: a number there is a seq.
        const since = typeof p.since === "string" && /^\d+$/.test(p.since) ? Number(p.since) : p.since;
        const feed = changesFeed(
            session.ctx.db,
            strip({
                project: p.project,
                projects: p.projects,
                item,
                actor: p.actor,
                kinds: p.kinds,
                since,
                before: p.before,
                limit: p.limit,
            })
        );
        // A `paired` row names its outside item with the tracker's name and address, as the read of one item does.
        return okReply("changes", { ...feed, changes: await pairingsForChanges(session.ctx, feed.changes) });
    },

    async triage(p, session) {
        const rows = await triage(session.ctx.db, p.project, session.alive);
        const withPairings = await pairingsForRows(
            session.ctx,
            rows.map((row) => row.ref)
        );
        return okReply("triage", rows.map(withPairings));
    },

    async context(p, session) {
        const report = await session.context(p.network === true);
        return okReply("context", {
            session: session.ctx.actor.sessionId,
            harness: session.ctx.actor.harness,
            ...report,
        });
    },

    async config(p, session) {
        const project = p.project ?? session.ctx.project;
        const loaded = await rulesForConfig(session, project);
        const types = p.type ?? [...ITEM_TYPES];
        const rows: ConfigRow[] = types.map((type) => ({
            type,
            fields: RULE_FIELDS.map((field) => ({ field, resolved: loaded.rules.field(type, field) })).filter(
                (entry) => entry.resolved.value.level !== "optional"
            ),
            writes: WRITE_VERBS.map((verb) => ({ verb, resolved: loaded.rules.mayWrite(type, verb) })),
            overrides: WRITE_VERBS.map((verb) => ({ verb, resolved: loaded.rules.mayOverride(type, verb) })),
            notify: NOTIFY_ACTIONS.map((action) => ({
                action,
                resolved: resolveNotify(loaded.notifyLayers, { type, action }),
                editor: notifyForConfig({ loaded, type, action }),
            })),
        }));
        return okReply("config", { project, sources: loaded.sources, rows }, { diagnostics: loaded.problems });
    },

    async configSet(p, session) {
        const project = p.project ?? session.ctx.project;
        const loaded = await rulesForConfig(session, project);
        const lockedCells = new Set<string>();
        const repoNotify = loaded.notifyLayers.find((layer) => layer.layer === "config.repo")?.rules?.notify;

        for (const type of ITEM_TYPES) {
            for (const action of NOTIFY_ACTIONS) {
                if ((repoNotify?.[type]?.[action] ?? repoNotify?.["*"]?.[action]) !== undefined) {
                    lockedCells.add(`${type}:${action}`);
                }
            }
        }

        const result = await setWorkNotifyConfig({
            ...p,
            project,
            ...(session.configPath !== undefined ? { configPath: session.configPath } : {}),
            dryRun: session.call.dryRun === true,
            projectExists: selectItems(session.ctx.db, { project, limit: 1 }).length > 0,
            lockedCells,
        });
        return result.ok
            ? okReply("configSet", { changed: result.changed, file: result.file }, { dryRun: session.call.dryRun })
            : failReply("configSet", [errorDiagnostic(result.code, result.problem)]);
    },

    async spot(p, session) {
        const refused = planRefusal("spot", p);

        if (refused !== null) {
            return refused;
        }

        let ctx = session.ctx;

        if (p.during === undefined) {
            // Its stamp goes into the journal; a strong inferred handoff pairs the item when no claim names one.
            const report = await session.context(false);
            const handoff = report.current.handoff;
            ctx = {
                ...ctx,
                stamp: stampOf(report),
                ...(handoff !== undefined && handoff.how.method === "inferred"
                    ? { inferred: { during: handoff.value, evidence: handoff.how.evidence } }
                    : {}),
            };
        }

        const reply = await run(
            { ...session, ctx },
            strip({
                verb: "spot" as const,
                title: p.title,
                type: p.type,
                fields: { ...fieldsOf(p), ...strip({ start: p.start, due: p.due, estimate: p.estimate }) },
                severity: p.severity,
                during: p.during,
            })
        );
        return withWarnings(reply, planWarnings(p));
    },

    async add(given, session) {
        const refused = planRefusal("add", given);

        if (refused !== null) {
            return refused;
        }

        const p = withTemplate(session, given);

        if ("ok" in p) {
            return p;
        }

        if (p.type === undefined) {
            return failReply("add", [
                errorDiagnostic("MISSING_TYPE", "add needs --type, or a --template that names one.", "type"),
            ]);
        }

        const assignee = assigneeOf("add", p.assignee, session.ctx.actor);

        if ("refused" in assignee) {
            return assignee.refused;
        }

        const plan = {
            ...fieldsOf(p),
            ...strip({ start: p.start, due: p.due, estimate: p.estimate, assignee: assignee.value ?? undefined }),
        };
        const warnings = planWarnings(p);
        const reviewTarget = await reviewTargetOf(session, { what: p.waitingWhat, link: p.waitingLink }, warnings);
        const reply = await run(
            inParentProject(session, p.parent),
            strip({
                verb: "add" as const,
                severity: p.severity,
                title: p.title,
                type: p.type,
                parent: p.parent,
                under: p.under,
                for: p.for,
                body: p.body,
                acceptance: p.acceptance,
                tags: tagsOf(session, p.tags),
                fields: Object.keys(plan).length > 0 ? plan : undefined,
                wait: waitPatchOf(p) ?? undefined,
                closeCheck: closeCheckPatchOf(p) ?? undefined,
                reviewTarget,
            })
        );
        const told = await toldAssignee(session, reply, { assignee: assignee.value, before: undefined, tell: p.tell });
        return withWarnings(told, warnings);
    },

    async edit(p, session) {
        const refused = planRefusal("edit", p);

        if (refused !== null) {
            return refused;
        }

        const assignee = assigneeOf("edit", p.assignee, session.ctx.actor);

        if ("refused" in assignee) {
            return assignee.refused;
        }

        const current = sqlView(session.ctx.db).resolve(p.ref)?.item;
        const warnings = planWarnings(p, current);
        const held = current?.fields.waitingFor;
        const touchesWait =
            p.waitingFor !== null &&
            (p.waitingFor !== undefined || p.waitingWhat !== undefined || p.waitingLink !== undefined);
        const reviewTarget = touchesWait
            ? await reviewTargetOf(
                  session,
                  {
                      what: p.waitingWhat === null ? "answer" : (p.waitingWhat ?? held?.what),
                      link: p.waitingLink === null ? undefined : (p.waitingLink ?? held?.link),
                  },
                  warnings
              )
            : undefined;
        const reply = await run(
            session,
            strip({
                verb: "edit" as const,
                ref: p.ref,
                type: p.type,
                severity: p.severity,
                parent: p.parent,
                for: p.for,
                title: p.title,
                body: p.body,
                acceptance: p.acceptance,
                tags: tagsOf(session, p.tags, p.ref),
                during: p.during,
                fields: {
                    ...fieldsOf(p),
                    ...strip({ start: p.start, due: p.due, estimate: p.estimate, assignee: assignee.value }),
                },
                wait: waitPatchOf(p),
                closeCheck: closeCheckPatchOf(p),
                reviewTarget,
                ifRev: p.ifRev,
            })
        );
        const told = await toldAssignee(session, reply, {
            assignee: assignee.value,
            before: current?.fields.assignee,
            tell: p.tell,
        });
        return withWarnings(told, warnings);
    },

    async move(p, session) {
        return run(
            session,
            strip({
                verb: "move" as const,
                ref: p.ref,
                parent: p.parent,
                before: p.before,
                after: p.after,
                project: p.project,
                ifRev: p.ifRev,
            })
        );
    },

    async link(p, session) {
        return run(session, { verb: "link", ref: p.ref, kind: p.kind, to: p.to });
    },

    async unlink(p, session) {
        return run(session, { verb: "unlink", ref: p.ref, kind: p.kind, to: p.to });
    },

    async accept(p, session) {
        return run(
            session,
            strip({ verb: "accept" as const, refs: p.refs, type: p.type, severity: p.severity, ifRev: p.ifRev })
        );
    },

    async unaccept(p, session) {
        return run(session, strip({ verb: "unaccept" as const, refs: p.refs, ifRev: p.ifRev }));
    },

    async claim(p, session) {
        return run(session, strip({ verb: "claim" as const, ref: p.ref, ifRev: p.ifRev }));
    },

    async release(p, session) {
        return run(session, strip({ verb: "release" as const, ref: p.ref, ifRev: p.ifRev }));
    },

    async finish(p, session) {
        const proof = p.proof?.trim();

        if (proof === undefined || proof.length === 0) {
            return proofRequired(session, p.ref);
        }

        return run(
            session,
            strip({ verb: "finish" as const, ref: p.ref, proof: p.proof ?? proof, commits: p.commits, ifRev: p.ifRev })
        );
    },

    async confirm(p, session) {
        const note = p.note !== undefined && p.note.trim().length > 0 ? p.note : undefined;
        return run(session, strip({ verb: "confirm" as const, refs: p.refs, note, ifRev: p.ifRev }));
    },

    async drop(p, session) {
        return run(session, strip({ verb: "drop" as const, refs: p.refs, why: p.why, ifRev: p.ifRev }));
    },

    async comment(p, session) {
        return commentAndTell(
            callContext(session),
            strip({
                ref: p.ref,
                text: p.text,
                mentions: p.mentions,
                request: session.call.request,
                dryRun: session.call.dryRun,
            })
        );
    },

    async commentEdit(p, session) {
        return run(session, { verb: "comment-edit", ref: p.ref, comment: p.comment, text: p.text });
    },

    async commentDelete(p, session) {
        return run(session, { verb: "comment-delete", ref: p.ref, comment: p.comment });
    },

    async proofEdit(p, session) {
        return run(session, strip({ verb: "proof-edit" as const, ref: p.ref, text: p.text, ifRev: p.ifRev }));
    },

    async point(p, session) {
        const meta: Record<string, string> = {
            ...(p.label !== undefined ? { label: p.label } : {}),
            ...(p.mime !== undefined ? { mime: p.mime } : {}),
        };
        const pointer = { kind: p.kind, target: p.target, ...(Object.keys(meta).length > 0 ? { meta } : {}) };
        return run(session, { verb: "point", ref: p.ref, pointer });
    },

    async unpoint(p, session) {
        const reply = await run(session, { verb: "unpoint", ref: p.ref, kind: p.kind, target: p.target });

        // A stored copy goes with its last pointer, so the folder does not grow with removed screenshots (w_tgovp3em).
        if (reply.ok && session.call.dryRun !== true && isStoredAttachment(p.target)) {
            const named = session.ctx.db.query("SELECT 1 FROM pointers WHERE target = ? LIMIT 1").get(p.target);

            if (named === null) {
                dropAttachment(p.target);
            }
        }

        return reply;
    },

    async watch(p, session) {
        const db = session.ctx.db;
        const item = sqlView(db).resolve(p.ref)?.item.id;

        if (item === undefined) {
            return failReply("watch", [errorDiagnostic("NOT_FOUND", `No item ${p.ref}.`, "ref")]);
        }

        const watching = p.on !== false;
        const dryRun = session.call.dryRun === true;

        if (!dryRun) {
            setWatch(db, { item, who: watcherOf(session.ctx.actor), on: watching, now: nowOf(session) });
        }

        return okReply("watch", { item, watching }, dryRun ? { dryRun } : {});
    },

    async watching(p, session) {
        const who = p.who === undefined || p.who === "me" ? watcherOf(session.ctx.actor) : p.who;
        return okReply("watching", { items: watchedItems(session.ctx.db, who) });
    },

    async log(p, session) {
        return run(
            session,
            strip({
                verb: "log" as const,
                ref: p.ref,
                result: p.result,
                note: p.note,
                measured: p.measured,
                hours: p.hours,
            })
        );
    },

    async reopen(p, session) {
        const ctx = callContext(session);
        return reopen(
            ctx,
            strip({
                ref: p.ref,
                why: p.why,
                deliver: p.deliver,
                ifRev: p.ifRev,
                request: session.call.request,
                dryRun: session.call.dryRun,
            })
        );
    },

    async handoff(p, session) {
        return run(
            session,
            strip({
                verb: "handoff" as const,
                title: p.title,
                from: p.from,
                target: p.target,
                body: p.body,
                plan: planOf(p),
            })
        );
    },

    async pair(p, session) {
        const sync = syncOf(session, "pair");
        const found = itemOf(session, "pair", p.ref);

        if ("refused" in sync) {
            return sync.refused;
        }

        if ("refused" in found) {
            return found.refused;
        }

        const unknown = knownConnector(sync.deps, "pair", p.connector);

        if (unknown !== null) {
            return unknown;
        }

        // A pairing sends the item outside, and its outside state would come back as if somebody had accepted it.
        if (staysHere(sync.deps.db, found.item, false) === "not-accepted") {
            return failReply("pair", [
                errorDiagnostic(
                    "NOT_ACCEPTED",
                    `An integration filed ${found.item.id} and nobody accepted it. Accept it first: a pairing sends it outside.`,
                    "ref"
                ),
            ]);
        }

        if (session.call.dryRun === true) {
            return okReply("pair", {
                pairing: {
                    item: found.item.id,
                    connector: p.connector,
                    remoteKey: p.key,
                    born: "local",
                    origin: originFor("local"),
                    state: "pending",
                    updatedTs: sync.deps.now(),
                },
                push: { pushed: 0, held: 0, failed: 0, drift: 0, cursor: -1 },
            });
        }

        const pairing = pairItem(sync.deps, { item: found.item.id, connector: p.connector, remoteKey: p.key });
        const push = await pushPairing({ deps: sync.deps, item: found.item.id, connector: p.connector });
        return okReply("pair", { pairing, push });
    },

    async unpair(p, session) {
        const sync = syncOf(session, "unpair");
        const found = itemOf(session, "unpair", p.ref);

        if ("refused" in sync) {
            return sync.refused;
        }

        if ("refused" in found) {
            return found.refused;
        }

        if (session.call.dryRun === true) {
            return okReply("unpair", { removed: false });
        }

        return okReply("unpair", { removed: unpairItem(sync.deps, { item: found.item.id, connector: p.connector }) });
    },

    async pull(p, session) {
        const sync = syncOf(session, "pull");

        if ("refused" in sync) {
            return sync.refused;
        }

        const unknown = knownConnector(sync.deps, "pull", p.connector);

        if (unknown !== null) {
            return unknown;
        }

        const project = p.project ?? session.ctx.project;
        // A dry run reads the outside as a pull does, then throws its writes away.
        const dryRun = session.call.dryRun === true;
        const random = session.ctx.random ?? randomItemSuffix;
        try {
            const report = await pullRemote(
                { ...sync.deps, project, newId: () => newItemId(random) },
                { connector: p.connector, remoteKeys: p.keys, tree: p.tree === true, preview: dryRun }
            );

            if (!dryRun) {
                return okReply("pull", report);
            }

            const make = report.preview?.make.length ?? 0;
            const update = report.preview?.update.length ?? 0;
            return okReply("pull", report, {
                dryRun: true,
                diagnostics: [
                    infoDiagnostic(
                        "PREVIEW",
                        `Would make ${make} and change ${update} item(s) from ${p.connector} in ${project}; nothing was written.`
                    ),
                ],
            });
        } catch (error) {
            return failReply("pull", [errorDiagnostic("CONNECTOR_PULL_FAILED", String(error), "connector")]);
        }
    },

    async sync(p, session) {
        const sync = syncOf(session, "sync");

        if ("refused" in sync) {
            return sync.refused;
        }

        const preview = (message: string) =>
            okReply(
                "sync",
                {
                    pushed: 0,
                    held: 0,
                    failed: 0,
                    drift: 0,
                    cursor: -1,
                },
                { dryRun: true, diagnostics: [infoDiagnostic("PREVIEW", message)] }
            );

        if (p.resolve === undefined && (p.take !== undefined || p.facts !== undefined || p.connector !== undefined)) {
            return failReply("sync", [
                errorDiagnostic(
                    "RESOLVE_REQUIRED",
                    "--take, --facts and --connector only apply with --resolve <ref|all>.",
                    "resolve"
                ),
            ]);
        }

        if (p.resolve !== undefined && (p.release !== undefined || p.all === true)) {
            return failReply("sync", [
                errorDiagnostic("OPTIONS_CONFLICT", "--resolve cannot be combined with --release or --all.", "resolve"),
            ]);
        }

        if (p.resolve !== undefined) {
            if (p.take === undefined) {
                return failReply("sync", [
                    errorDiagnostic("TAKE_REQUIRED", "--resolve needs --take ours or --take theirs.", "take"),
                ]);
            }

            if (p.resolve === "all") {
                const drifted = selectPairings(sync.deps.db).filter(
                    (pairing) => pairing.state === "drift" || pairing.note?.includes("changed outside, owned here:")
                );

                if (session.call.dryRun === true) {
                    return preview(
                        `Would keep ${p.take === "ours" ? "this side" : "the outside"} for ${new Set(drifted.map(({ item }) => item)).size} item(s).`
                    );
                }

                const total: SyncReport = { pushed: 0, held: 0, failed: 0, drift: 0, cursor: -1 };
                const ask = await callerAsk(session);

                for (const pairing of drifted) {
                    const item = pairing.item;
                    try {
                        const refused = await pushRefusal(sync.deps, { item, ask, connector: pairing.connector });

                        if (refused !== null) {
                            throw new Error(refused);
                        }

                        const one = await resolveDrift(sync.deps, {
                            item,
                            connector: pairing.connector,
                            take: p.take,
                            ...(p.facts !== undefined ? { facts: p.facts } : {}),
                        });
                        total.pushed += one.pushed;
                        total.failed += one.failed;
                        total.drift += one.drift;
                        total.problems ??= [];
                        total.notes ??= [];
                        total.problems.push(...(one.problems ?? []));
                        total.notes.push(...(one.notes ?? []));
                    } catch (error) {
                        total.failed++;
                        total.problems ??= [];
                        total.notes ??= [];
                        total.problems.push({
                            item,
                            connector: pairing.connector,
                            state: "failed",
                            note: errorMessage(error),
                        });
                        total.notes.push(`${item}: ${errorMessage(error)}`);
                    }
                }

                return okReply("sync", noteStandingDrift(sync.deps.db, total));
            }

            const found = itemOf(session, "sync", p.resolve);

            if ("refused" in found) {
                return found.refused;
            }

            if (session.call.dryRun === true) {
                return preview(`Would keep ${p.take === "ours" ? "this side" : "the outside"} for ${found.item.id}.`);
            }

            const named = p.connector !== undefined ? { connector: p.connector } : {};
            const refused = await pushRefusal(sync.deps, {
                item: found.item.id,
                ask: await callerAsk(session),
                ...named,
            });

            if (refused !== null) {
                return failReply("sync", [errorDiagnostic("PUSH_REFUSED", refused, "resolve")]);
            }

            try {
                const options = {
                    item: found.item.id,
                    take: p.take,
                    ...named,
                    ...(p.facts !== undefined ? { facts: p.facts } : {}),
                };
                return okReply("sync", noteStandingDrift(sync.deps.db, await resolveDrift(sync.deps, options)));
            } catch (error) {
                return failReply("sync", [errorDiagnostic("RESOLVE_FAILED", errorMessage(error), "resolve")]);
            }
        }

        if (p.release === undefined) {
            const options = p.all === true ? { all: true } : {};
            return session.call.dryRun === true
                ? okReply("sync", noteStandingDrift(sync.deps.db, await previewSync(sync.deps, options)), {
                      dryRun: true,
                  })
                : okReply("sync", noteStandingDrift(sync.deps.db, await runSyncOnce(sync.deps, options)));
        }

        const found = itemOf(session, "sync", p.release);

        if ("refused" in found) {
            return found.refused;
        }

        const refused = await pushRefusal(sync.deps, { item: found.item.id, ask: await callerAsk(session) });

        if (refused !== null) {
            return failReply("sync", [errorDiagnostic("PUSH_REFUSED", refused, "release")]);
        }

        return session.call.dryRun === true
            ? preview(`Would release held connector changes for ${found.item.id}.`)
            : okReply("sync", await releaseHeld(sync.deps, found.item.id));
    },

    async addMember(p, session) {
        return run(session, { verb: "add-member", refs: p.refs, to: p.to });
    },

    async tags(p, session) {
        return okReply("tags", {
            tags: listTags(session.ctx.db, strip({ project: p.project, q: p.q, all: p.all, limit: p.limit })),
        });
    },

    async tagSet(p, session) {
        const name = p.name.trim();
        const refused = tagRefusal("tagSet", name, "name");

        if (refused !== null) {
            return refused;
        }

        const db = session.ctx.db;
        const scope = p.scope?.trim() ?? "";
        const dryRun = session.call.dryRun === true;
        const tag = inTransaction(db, dryRun, () => {
            setTag(db, strip({ name, scope, saved: p.saved, color: p.color, note: p.note }), nowOf(session));
            return findTag(db, name, scope === "" ? undefined : scope);
        });

        return tag === null
            ? failReply("tagSet", [errorDiagnostic("NOT_FOUND", `No tag ${name}.`, "name")])
            : okReply("tagSet", { tag }, dryRun ? { dryRun } : {});
    },

    async tagRename(p, session) {
        const from = p.from.trim();
        const to = p.to.trim();
        const refused = tagRefusal("tagRename", from, "from") ?? tagRefusal("tagRename", to, "to");

        if (refused !== null) {
            return refused;
        }

        const db = session.ctx.db;
        const source = findTag(db, from, p.project);

        if (source === null) {
            return failReply("tagRename", [errorDiagnostic("NOT_FOUND", `No tag ${from}.`, "from")]);
        }

        // A name that exists in any spelling merges, and the merge keeps that tag's spelling.
        const target = tagKey(from) === tagKey(to) ? null : findTag(db, to, p.project);
        const name = target?.name ?? to;
        const retag = await retagItems(session, { verb: "tagRename", from, to: name, project: p.project });

        if (!retag.ok) {
            return retag.reply;
        }

        if (session.call.dryRun !== true) {
            renameInRegistry(db, strip({ from, to: name, project: p.project, now: nowOf(session) }));
        }

        return okReply("tagRename", { items: retag.items, merged: target !== null }, retag.extra);
    },

    async tagDelete(p, session) {
        const name = p.name.trim();
        const refused = tagRefusal("tagDelete", name, "name");

        if (refused !== null) {
            return refused;
        }

        const db = session.ctx.db;

        if (findTag(db, name, p.project) === null) {
            return failReply("tagDelete", [errorDiagnostic("NOT_FOUND", `No tag ${name}.`, "name")]);
        }

        const retag = await retagItems(session, { verb: "tagDelete", from: name, to: null, project: p.project });

        if (!retag.ok) {
            return retag.reply;
        }

        if (session.call.dryRun !== true) {
            deleteFromRegistry(db, strip({ name, project: p.project }));
        }

        return okReply("tagDelete", { items: retag.items }, retag.extra);
    },

    async uiGet(p, session) {
        return okReply("uiGet", { values: uiGet(session.ctx.db, p.keys) });
    },

    async uiSet(p, session) {
        const dryRun = session.call.dryRun === true;
        return onceByRequest(session, async () => {
            const outcome = uiSet(session.ctx.db, {
                key: p.key,
                value: p.value,
                ifRev: p.ifRev,
                now: nowOf(session),
                dryRun,
            });
            return uiSetReply({ verb: "uiSet", p, outcome, dryRun });
        });
    },

    async trigger(p, session) {
        const port = session.ctx.ports.triggers;

        if (port === undefined) {
            return triggersMissing("trigger");
        }

        const kinds = port.kinds();
        const names = kinds.map((kind) => kind.id).join(", ");
        const kind =
            p.kind !== undefined
                ? kinds.find((candidate) => candidate.id === p.kind)
                : kinds.find((candidate) => candidate.accepts(p.target));

        if (kind === undefined) {
            return failReply("trigger", [
                p.kind !== undefined
                    ? errorDiagnostic("NO_TRIGGER_KIND", `No trigger kind ${p.kind}. Kinds: ${names}.`, "kind")
                    : errorDiagnostic(
                          "NO_TRIGGER_KIND",
                          `No trigger kind reads ${p.target}: give a GitLab MR or GitHub PR URL, an ADO work item, or a day YYYY-MM-DD. Kinds: ${names}.`,
                          "target"
                      ),
            ]);
        }

        const normalized = await kind.normalize(p.target);

        if (!normalized.ok) {
            return failReply("trigger", [errorDiagnostic("BAD_TARGET", normalized.error, "target")]);
        }

        const event = kind.events.find((spec) => spec.id === (p.on ?? kind.events[0]?.id));
        const events = kind.events.map((spec) => spec.id).join(", ");

        if (event === undefined) {
            return failReply("trigger", [
                errorDiagnostic("BAD_EVENT", `${kind.id} has no event ${p.on}; its events: ${events}.`, "on"),
            ]);
        }

        if (event.arg === "state" && p.arg === undefined) {
            return failReply("trigger", [
                errorDiagnostic("ARG_REQUIRED", `${event.id} needs --arg <state>, the state it waits for.`, "arg"),
            ]);
        }

        if (event.arg === undefined && p.arg !== undefined) {
            return failReply("trigger", [errorDiagnostic("BAD_ARG", `${event.id} takes no --arg.`, "arg")]);
        }

        const reply = await run(
            session,
            strip({
                verb: "trigger" as const,
                ref: p.ref,
                def: strip({
                    kind: kind.id,
                    target: normalized.target,
                    on: event.id,
                    arg: p.arg,
                    effect: p.effect ?? "ready",
                }),
                ifRev: p.ifRev,
            })
        );
        return reply.ok ? { ...reply, next: [...reply.next, ...(await scheduleHint(port))] } : reply;
    },

    async untrigger(p, session) {
        if (session.ctx.ports.triggers === undefined) {
            return triggersMissing("untrigger");
        }

        return run(session, strip({ verb: "untrigger" as const, ref: p.ref, id: p.id, ifRev: p.ifRev }));
    },

    async triggers(p, session) {
        const port = session.ctx.ports.triggers;

        if (port === undefined) {
            return triggersMissing("triggers");
        }

        const db = session.ctx.db;
        const item = p.item === undefined ? undefined : sqlView(db).resolve(p.item)?.item.id;

        if (p.item !== undefined && item === undefined) {
            return failReply("triggers", [errorDiagnostic("NOT_FOUND", `No item ${p.item}.`, "item")]);
        }

        const kinds = port.kinds();
        const byId = new Map(kinds.map((kind) => [kind.id, kind]));
        const states = triggerStates(db);
        const rows = armedItems(db, item)
            .filter((armed) => p.project === undefined || armed.project === p.project)
            .flatMap((armed) =>
                armed.defs.map((def) => ({
                    item: armed.id,
                    project: armed.project,
                    title: armed.title,
                    def,
                    label: triggerLabel(byId.get(def.kind), def),
                    ...(/^https?:\/\//.test(def.target) ? { url: def.target } : {}),
                    state: checkStateOf(states.get(`${armed.id} ${def.id}`)),
                }))
            )
            .filter((row) => p.failing !== true || row.state.failures > 0);
        const scheduled = await port.scheduled();
        // Reminders (w_q6oyrv10, w_uaw57n2p) run in the same daemon task, so an open item with a due day or a wait needs it.
        const reminders = reminderSettingsOf(session);
        const needsTask = rows.length > 0 || reminderSubjectCount(db, reminders) > 0;
        return okReply(
            "triggers",
            {
                rows,
                kinds: kinds.map((kind) => ({ id: kind.id, label: kind.label, events: [...kind.events] })),
                scheduled,
                settings: triggerSettingsOf(session),
                reminders,
            },
            { next: needsTask ? await scheduleHint(port) : [] }
        );
    },

    async machineSet(p, session) {
        const dryRun = session.call.dryRun === true;
        const result = await setMachineSetting({
            path: p.path,
            value: p.value,
            dryRun,
            ...(session.configPath !== undefined ? { configPath: session.configPath } : {}),
        });

        return result.ok
            ? okReply(
                  "machineSet",
                  { path: result.path, from: result.from, to: result.to, file: result.file },
                  dryRun ? { dryRun } : {}
              )
            : failReply("machineSet", [errorDiagnostic("CONFIG_REFUSED", result.problem, "value")]);
    },

    async week(p, session) {
        return weekPlan(p, {
            ctx: callContext(session),
            settings: resolveWeekSettings(readWorkConfig(session.configPath).value.machine?.week),
            busy: session.ctx.ports.routines?.busy,
            now: new Date(nowOf(session)),
        });
    },

    weekAccept: (p, session) =>
        onceByRequest(session, () =>
            weekAccept(p, {
                ctx: callContext(session),
                dryRun: session.call.dryRun === true,
                request: session.call.request,
            })
        ),

    integrations: (_p, session) => integrations(intakeAsk(session)),
    readers: (_p, session) => readers(intakeAsk(session)),
    integrationUse: (p, session) => onceByRequest(session, () => integrationUse(p, intakeAsk(session))),
    reply: (p, session) => replyOutside(p, intakeAsk(session)),
    outbox: (p, session) => outbox(p, intakeAsk(session)),
    outboxRun: (_p, session) => outboxRun(intakeAsk(session)),
    agents: (p, session) => agents(p, intakeAsk(session)),
    startAgent: (p, session) => onceByRequest(session, () => startAgent(p, intakeAsk(session))),
    intakeRun: (p, session) => onceByRequest(session, () => intakeRun(p, intakeAsk(session))),
    intakeInstall: (_p, session) => onceByRequest(session, () => intakeInstall(intakeAsk(session))),
    intakeUninstall: (_p, session) => onceByRequest(session, () => intakeUninstall(intakeAsk(session))),
    routines: (_p, session) => routines(intakeAsk(session)),
    routineSet: (p, session) => onceByRequest(session, () => routineSet(p, intakeAsk(session))),
    routinesRun: (p, session) =>
        onceByRequest(session, () => {
            const { days: weekDays } = resolveWeekSettings(readWorkConfig(session.configPath).value.machine?.week);
            return routinesRun(p, { ...intakeAsk(session), weekDays });
        }),
    routinesInstall: (_p, session) => onceByRequest(session, () => routinesInstall(intakeAsk(session))),
    routinesUninstall: (_p, session) => onceByRequest(session, () => routinesUninstall(intakeAsk(session))),

    async triggersInstall(_p, session) {
        const port = session.ctx.ports.triggers;

        if (port === undefined) {
            return triggersMissing("triggersInstall");
        }

        const dryRun = session.call.dryRun === true;

        try {
            const task = await port.install({ dryRun });
            const installed = dryRun ? (await port.scheduled()) === true : true;
            return okReply("triggersInstall", { ...task, installed }, dryRun ? { dryRun } : {});
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            return failReply("triggersInstall", [
                errorDiagnostic("TRIGGERS_INSTALL_FAILED", `The daemon config could not be written: ${reason}`),
            ]);
        }
    },

    async triggersUninstall(_p, session) {
        const port = session.ctx.ports.triggers;

        if (port === undefined) {
            return triggersMissing("triggersUninstall");
        }

        const dryRun = session.call.dryRun === true;

        try {
            const removal = await port.uninstall({ dryRun });
            const installed = dryRun ? (await port.scheduled()) === true : false;
            return okReply("triggersUninstall", { ...removal, installed }, dryRun ? { dryRun } : {});
        } catch (err) {
            const reason = err instanceof Error ? err.message : String(err);
            return failReply("triggersUninstall", [
                errorDiagnostic("TRIGGERS_UNINSTALL_FAILED", `The daemon config could not be written: ${reason}`),
            ]);
        }
    },

    async triggersRun(p, session) {
        const port = session.ctx.ports.triggers;

        if (port === undefined) {
            return triggersMissing("triggersRun");
        }

        const db = session.ctx.db;
        const item = p.item === undefined ? undefined : sqlView(db).resolve(p.item)?.item.id;

        if (p.item !== undefined && item === undefined) {
            return failReply("triggersRun", [errorDiagnostic("NOT_FOUND", `No item ${p.item}.`, "item")]);
        }

        const dryRun = session.call.dryRun === true;
        // A firing is the trigger's write, not the caller's: the journal names "Connector work-triggers".
        const firing: WorkContext = { ...callContext(session), actor: TRIGGER_ACTOR };
        const report = await runTriggersOnce({
            db,
            port,
            settings: triggerSettingsOf(session),
            now: new Date(nowOf(session)),
            dryRun,
            force: p.force === true,
            ...(item !== undefined ? { item } : {}),
            deadlineMs: TRIGGERS_RUN_DEADLINE_MS,
            integrationOff: integrationOff(session.ctx.ports.integrations),
            fire: async (f) => {
                const reply = await write(
                    firing,
                    strip({
                        verb: "trigger-fired" as const,
                        ref: f.item,
                        trigger: f.trigger,
                        event: f.event,
                        text: f.text,
                        url: f.url,
                    })
                );
                // A refused write is no firing: the run keeps the trigger's snapshot and tries again later.
                if (!reply.ok) {
                    const held = reply.diagnostics.some(
                        ({ code }) => code === "LEGACY_OWNED" || code === "LEGACY_REFUSED"
                    );
                    return held ? "held" : "failed";
                }

                return reply.data.noop !== true ? "fired" : "gone";
            },
        });
        // Reminders (w_q6oyrv10, w_uaw57n2p): the same pass tells due days and old waits, each once, as the trigger actor.
        const reminded = await runRemindersOnce({
            db,
            now: new Date(nowOf(session)),
            settings: reminderSettingsOf(session),
            dryRun,
            ...(item !== undefined ? { item } : {}),
            remind: async (owed) => {
                const reply = await write(firing, {
                    verb: "remind" as const,
                    ref: owed.item,
                    reminder: owed.reminder,
                    key: owed.key,
                    text: owed.text,
                });
                return reply.ok && reply.data.noop !== true ? "sent" : "gone";
            },
        });
        return okReply("triggersRun", { ...report, reminded }, { dryRun });
    },

    aiUsage: (p, session) => aiUsage(p, { ctx: callContext(session), now: new Date(nowOf(session)) }),

    async waits(p, session) {
        const days = p.days ?? reminderSettingsOf(session).wait.afterDays;
        return waitsReply({ ctx: callContext(session), now: new Date(nowOf(session)), days, who: p.who });
    },

    async reminderDraft(p, session) {
        return draftReply({
            ctx: callContext(session),
            now: new Date(nowOf(session)),
            who: p.who,
            refs: p.refs,
            tone: p.tone ?? "neutral",
            language: p.language,
        });
    },

    async reminderWrite(p, session) {
        return writeReply({
            ctx: callContext(session),
            now: new Date(nowOf(session)),
            who: p.who,
            refs: p.refs,
            tone: p.tone ?? "neutral",
            language: p.language,
            writer: session.ctx.ports.reminderWriter,
            dryRun: session.call.dryRun === true,
        });
    },

    // A repeat of a request id answers with the marks that the first write made, also when the wait is gone since.
    reminded: (p, session) =>
        onceByRequest(session, async () => {
            const asked = marksOf({
                ctx: callContext(session),
                now: new Date(nowOf(session)),
                who: p.who,
                refs: p.refs,
                at: p.at,
                expect: p.expect,
                dryRun: session.call.dryRun === true,
            });

            if ("refused" in asked) {
                return asked.refused;
            }

            return run(session, { verb: "reminded", marks: asked.marks, gone: asked.gone });
        }),

    // Snooze (w_5ijkz4x5): a wait on "me" until a day, and a date trigger of the kind that reads the day.
    async snooze(p, session) {
        const port = session.ctx.ports.triggers;

        if (port === undefined) {
            return triggersMissing("snooze");
        }

        const until = p.until.trim();

        if (!isSnoozeUntil(until)) {
            return failReply("snooze", [
                errorDiagnostic(
                    "INVALID_DATE",
                    `--until takes a local day YYYY-MM-DD or YYYY-MM-DDTHH:mm, not "${p.until}".`,
                    "until"
                ),
            ]);
        }

        const now = localMinute(new Date(nowOf(session)));

        if (until <= now) {
            return failReply("snooze", [
                errorDiagnostic(
                    "SNOOZE_PAST",
                    `${until.replace("T", " ")} has passed (it is ${now.replace("T", " ")}); give a later day.`,
                    "until"
                ),
            ]);
        }

        const kind = port.kinds().find((candidate) => candidate.accepts(until));
        const on = kind?.events[0]?.id;

        if (kind === undefined || on === undefined) {
            return failReply("snooze", [
                errorDiagnostic(
                    "NO_TRIGGER_KIND",
                    `No trigger kind reads the day ${until}; kinds: ${port
                        .kinds()
                        .map((k) => k.id)
                        .join(", ")}.`,
                    "until"
                ),
            ]);
        }

        const normalized = await kind.normalize(until);

        if (!normalized.ok) {
            return failReply("snooze", [errorDiagnostic("INVALID_DATE", normalized.error, "until")]);
        }

        const reply = await run(
            session,
            strip({
                verb: "snooze" as const,
                ref: p.ref,
                until,
                def: { kind: kind.id, target: normalized.target, on },
                note: p.note,
                ifRev: p.ifRev,
            })
        );
        return reply.ok && reply.data.noop !== true
            ? { ...reply, next: [...reply.next, ...(await scheduleHint(port))] }
            : reply;
    },

    async unsnooze(p, session) {
        return run(session, strip({ verb: "unsnooze" as const, ref: p.ref, ifRev: p.ifRev }));
    },

    // Outside blockers (w_v164gb6b): the kind that reads the target arms one note trigger per event that clears it.
    async block(p, session) {
        const port = session.ctx.ports.triggers;
        const kinds = port?.kinds() ?? [];
        const target = p.target.trim();
        const kind =
            p.kind !== undefined
                ? kinds.find((candidate) => candidate.id === p.kind)
                : kinds.find((candidate) => candidate.accepts(target));

        if (p.kind !== undefined && kind === undefined) {
            return port === undefined
                ? triggersMissing("block")
                : failReply("block", [
                      errorDiagnostic(
                          "NO_TRIGGER_KIND",
                          `No trigger kind ${p.kind}. Kinds: ${kinds.map((k) => k.id).join(", ")}.`,
                          "kind"
                      ),
                  ]);
        }

        if (kind?.network === false) {
            return failReply("block", [
                errorDiagnostic(
                    "NOT_OUTSIDE",
                    `${target} is a ${kind.label.toLowerCase()}, not an MR, a PR or a work item; snooze ${p.ref} --until ${target} puts the item away until then.`,
                    "target"
                ),
            ]);
        }

        if (kind === undefined) {
            if (p.on !== undefined || p.arg !== undefined) {
                return failReply("block", [
                    errorDiagnostic(
                        "BAD_EVENT",
                        `No trigger kind reads ${target}, so --on and --arg mean nothing.`,
                        "on"
                    ),
                ]);
            }

            const reply = await run(
                session,
                strip({
                    verb: "block" as const,
                    ref: p.ref,
                    blocker: strip({ target, label: target, note: p.note }),
                    clears: [],
                    ifRev: p.ifRev,
                })
            );
            return reply.ok && reply.data.noop !== true
                ? withWarnings(reply, [
                      warningDiagnostic(
                          "NO_TRIGGER_KIND",
                          `No trigger kind ${port === undefined ? "is at this door" : "reads it"}, so nothing clears ${target} by itself; unblock ${p.ref} "${target}" does. An MR or PR URL, or an ADO work item, clears itself.`,
                          "target"
                      ),
                  ])
                : reply;
        }

        const normalized = await kind.normalize(target);

        if (!normalized.ok) {
            return failReply("block", [errorDiagnostic("BAD_TARGET", normalized.error, "target")]);
        }

        const events = kind.events.map((spec) => spec.id).join(", ");
        const chosen =
            p.on !== undefined
                ? kind.events.filter((spec) => spec.id === p.on)
                : kind.events.filter((spec) => BLOCKER_EVENTS.includes(spec.id));

        if (chosen.length === 0) {
            return failReply("block", [
                p.on !== undefined
                    ? errorDiagnostic("BAD_EVENT", `${kind.id} has no event ${p.on}; its events: ${events}.`, "on")
                    : errorDiagnostic(
                          "EVENT_REQUIRED",
                          `${kind.id} has no merged or closed event; name the one that clears it with --on (${events}), for example --on state-is --arg Closed.`,
                          "on"
                      ),
            ]);
        }

        const [first] = chosen;

        if (p.on !== undefined && first.arg === "state" && p.arg === undefined) {
            return failReply("block", [
                errorDiagnostic("ARG_REQUIRED", `${first.id} needs --arg <state>, the state that clears it.`, "arg"),
            ]);
        }

        if (p.arg !== undefined && (p.on === undefined || first.arg === undefined)) {
            return failReply("block", [
                errorDiagnostic("BAD_ARG", `${p.on ?? "merged and closed"} take no --arg.`, "arg"),
            ]);
        }

        const reply = await run(
            session,
            strip({
                verb: "block" as const,
                ref: p.ref,
                blocker: strip({ kind: kind.id, target: normalized.target, label: normalized.label, note: p.note }),
                clears: chosen.map((spec) => strip({ on: spec.id, arg: p.arg })),
                ifRev: p.ifRev,
            })
        );
        return reply.ok && reply.data.noop !== true && port !== undefined
            ? { ...reply, next: [...reply.next, ...(await scheduleHint(port))] }
            : reply;
    },

    async unblock(p, session) {
        return run(session, strip({ verb: "unblock" as const, ref: p.ref, blocker: p.blocker, ifRev: p.ifRev }));
    },

    // Sprints (w_jdvvcrif): a named span of local days per project; the current one is the band the UI draws.
    async sprints(p, session) {
        const today = localDay(session);
        const projects = listOf(p.projects) ?? (p.project !== undefined ? [p.project] : undefined);
        return okReply("sprints", {
            today,
            sprints: listSprints(session.ctx.db, strip({ projects, today, current: p.current })),
        });
    },

    async sprintSet(p, session) {
        const db = session.ctx.db;
        const today = localDay(session);
        const byId = p.id !== undefined ? findSprint(db, p.id, today) : null;

        if (p.id !== undefined && byId === null) {
            return failReply("sprintSet", [errorDiagnostic("NOT_FOUND", `No sprint ${p.id}.`, "id")]);
        }

        const project = p.project?.trim() || byId?.project || session.ctx.project;
        const held = byId ?? (p.name !== undefined ? sprintNamed(db, project, p.name, today) : null);
        // Found by its name, the sprint keeps its spelling; --id renames it.
        const name = byId !== null ? p.name?.trim() || byId.name : (held?.name ?? p.name?.trim());
        const start = p.start?.trim() || held?.start;
        const end = p.end?.trim() || held?.end;

        if (name === undefined) {
            return failReply("sprintSet", [errorDiagnostic("NAME_REQUIRED", "A new sprint needs a name.", "name")]);
        }

        if (start === undefined || end === undefined) {
            return failReply("sprintSet", [
                errorDiagnostic(
                    "DATES_REQUIRED",
                    `The new sprint ${name} needs --start and --end, each a day YYYY-MM-DD.`,
                    start === undefined ? "start" : "end"
                ),
            ]);
        }

        for (const [field, day] of [
            ["start", start],
            ["end", end],
        ] as const) {
            if (!isIsoDay(day)) {
                return failReply("sprintSet", [
                    errorDiagnostic("INVALID_DATE", `--${field} takes a day YYYY-MM-DD, not "${day}".`, field),
                ]);
            }
        }

        if (end < start) {
            return failReply("sprintSet", [
                errorDiagnostic("SPRINT_DATES", `${name} would end on ${end}, before it starts on ${start}.`, "end"),
            ]);
        }

        const id = held?.id ?? `s_${(session.ctx.random ?? randomItemSuffix)()}`;
        const dryRun = session.call.dryRun === true;
        // The checks run under the write lock, so two writers cannot both take the same days.
        const outcome = inTransaction(db, dryRun, (): Reply<{ sprint: SprintRow }> => {
            const named = sprintNamed(db, project, name, today);

            if (named !== null && named.id !== id) {
                return failReply("sprintSet", [
                    errorDiagnostic(
                        "SPRINT_NAME_TAKEN",
                        `${project} has a sprint ${named.name} already (${named.id}); give another name, or change that one.`,
                        "name"
                    ),
                ]);
            }

            const other = overlappingSprint(db, { id, project, start, end }, today);

            if (other !== null) {
                return failReply("sprintSet", [
                    errorDiagnostic(
                        "SPRINT_OVERLAP",
                        `${name} (${start} to ${end}) shares days with ${other.name} (${other.start} to ${other.end}, ${other.id}) in ${project}; a project has one sprint a day.`,
                        "start"
                    ),
                ]);
            }

            saveSprint(db, { id, project, name, start, end }, nowOf(session));
            const sprint = findSprint(db, id, today);
            return sprint === null
                ? failReply("sprintSet", [errorDiagnostic("NOT_FOUND", `No sprint ${id}.`, "id")])
                : okReply("sprintSet", { sprint }, dryRun ? { dryRun } : {});
        });
        return outcome;
    },

    async sprintDelete(p, session) {
        const db = session.ctx.db;
        const today = localDay(session);
        const project = p.project?.trim() || session.ctx.project;
        const sprint = findSprint(db, p.sprint.trim(), today) ?? sprintNamed(db, project, p.sprint, today);

        if (sprint === null) {
            return failReply("sprintDelete", [
                errorDiagnostic("NOT_FOUND", `No sprint ${p.sprint} in ${project}.`, "sprint"),
            ]);
        }

        const dryRun = session.call.dryRun === true;
        inTransaction(db, dryRun, () => removeSprint(db, sprint.id));
        return okReply("sprintDelete", { sprint }, dryRun ? { dryRun } : {});
    },

    async batch(p, session) {
        const replies: Reply<unknown>[] = [];
        const forGood = p.calls.find(
            ({ method }) => isMethod(method) && workMethods[method].effect === "destructive"
        )?.method;

        if (forGood !== undefined) {
            const message = `${forGood} cannot be undone, so it is a call of its own; nothing of this batch ran.`;
            return failReply("batch", [errorDiagnostic("NOT_IN_A_BATCH", message, "calls")]);
        }

        for (const [index, call] of p.calls.entries()) {
            const resolved = resolveBatchRefs(call.params, replies);

            if ("missing" in resolved) {
                return failReply("batch", [
                    {
                        ...errorDiagnostic(
                            "BATCH_REF",
                            `Call ${index + 1} (${call.method}) names ${resolved.missing}, but no earlier call of this batch made an item; nothing after it ran.`,
                            "calls"
                        ),
                        // The earlier calls ran and stay: their ids and receipts go back, so a retry repeats none.
                        data: { completed: replies },
                    },
                ]);
            }

            const access = currentAccessOf(session);

            if (access === "revoked") {
                return failReply("batch", [
                    {
                        ...errorDiagnostic(
                            "BATCH_STOPPED",
                            `The caller was revoked before call ${index + 1} (${call.method}); the rest did not run.`
                        ),
                        data: { completed: replies },
                    },
                ]);
            }

            const reply = await callWork(call.method, resolved.params, {
                ...session,
                ...(access !== undefined ? { access } : {}),
                call: {
                    ...session.call,
                    ...(session.call.request !== undefined ? { request: `${session.call.request}#${index}` } : {}),
                },
            });
            replies.push(reply);

            if (!reply.ok) {
                return failReply("batch", [
                    {
                        ...errorDiagnostic(
                            "BATCH_STOPPED",
                            `Call ${index + 1} (${call.method}) failed; the rest did not run.`
                        ),
                        data: { completed: replies.slice(0, -1) },
                    },
                    ...reply.diagnostics,
                ]);
            }
        }

        return okReply("batch", replies);
    },

    async about(_p, session) {
        const person = session.ctx.actor.person;
        const access = session.access ?? null;
        return okReply(
            "about",
            aboutOf({
                host: session.host ?? MAC_HOST_FACTS,
                person: person !== undefined && access !== null ? { ...person, access } : null,
                human: identityOf(session.ctx.actor).ownerKind,
            })
        );
    },

    async people(_p, session) {
        const people = peopleOf(session, "people");

        if ("refused" in people) {
            return people.refused;
        }

        return okReply("people", { people: people.port.list() });
    },

    async peopleAdd(p, session) {
        const people = peopleOf(session, "peopleAdd");

        if ("refused" in people) {
            return people.refused;
        }

        const dry = noDryRun(session, "peopleAdd");

        if (dry !== null) {
            return dry;
        }

        return onceByRequest(session, async () => {
            const added = await viaPort("peopleAdd", () =>
                people.port.add({ handle: p.handle, name: p.name ?? p.handle, access: p.access ?? "member" })
            );
            return "refused" in added ? added.refused : okReply("peopleAdd", { person: added.value });
        });
    },

    async peopleSet(p, session) {
        const people = peopleOf(session, "peopleSet");

        if ("refused" in people) {
            return people.refused;
        }

        const dry = noDryRun(session, "peopleSet");

        if (dry !== null) {
            return dry;
        }

        const target = personNamed(people.port.list(), p.person);

        if (target === undefined) {
            return failReply("peopleSet", [errorDiagnostic("NOT_FOUND", `No person ${p.person}.`, "person")]);
        }

        const id: PersonId = target.id;
        return onceByRequest(session, async () => {
            const set = await viaPort("peopleSet", () =>
                people.port.set(id, strip({ name: p.name, access: p.access, revoked: p.revoked }))
            );

            if ("refused" in set) {
                return set.refused;
            }

            if (set.value === null) {
                return failReply("peopleSet", [errorDiagnostic("NOT_FOUND", `No person ${p.person}.`, "person")]);
            }

            if ("refused" in set.value) {
                return failReply("peopleSet", [
                    errorDiagnostic(
                        "LAST_ADMIN",
                        `${target.handle} is the last admin of this store; make another person admin first.`,
                        "person"
                    ),
                ]);
            }

            return okReply("peopleSet", { person: set.value });
        });
    },

    async connectorShow(p, session) {
        const port = session.ctx.ports.connectors;

        if (port?.show === undefined) {
            return connectorsMissing("connectorShow", "show");
        }

        const show = port.show.bind(port);
        const shown = await viaPort("connectorShow", () => show({ connector: p.connector, project: p.project }));

        if ("refused" in shown) {
            return shown.refused;
        }

        const { value } = shown;
        const waiting =
            value.enabled && p.project !== undefined
                ? waitingToSync(session.ctx.db, p.connector, p.project)
                : undefined;
        return okReply("connectorShow", { ...value, ...(waiting === undefined ? {} : { waiting }) });
    },

    async connectorCheck(p, session) {
        const port = session.ctx.ports.connectors;

        if (port?.check === undefined) {
            return connectorsMissing("connectorCheck", "check");
        }

        const check = port.check.bind(port);
        const checked = await viaPort("connectorCheck", () => check({ connector: p.connector, project: p.project }));
        return "refused" in checked ? checked.refused : okReply("connectorCheck", checked.value);
    },

    async connectorUse(p, session) {
        const port = session.ctx.ports.connectors;

        if (port?.use === undefined) {
            return connectorsMissing("connectorUse", "use");
        }

        const dry = noDryRun(session, "connectorUse");

        if (dry !== null) {
            return dry;
        }

        const use = port.use.bind(port);
        return onceByRequest(session, async () => {
            const used = await viaPort("connectorUse", () =>
                use(strip({ connector: p.connector, project: p.project, way: p.way, enabled: p.enabled }))
            );
            return "refused" in used ? used.refused : okReply("connectorUse", used.value);
        });
    },

    async outside(p, session) {
        const port = session.ctx.ports.connectors;

        if (port?.outside === undefined) {
            return connectorsMissing("outside", "read the outside of");
        }

        const found = itemOf(session, "outside", p.ref);

        if ("refused" in found) {
            return found.refused;
        }

        const outside = port.outside.bind(port);
        const read = await viaPort("outside", () => outside(found.item.id));
        return "refused" in read ? read.refused : okReply("outside", { pairings: read.value });
    },

    async myGet(p, session) {
        const person = session.ctx.actor.person;

        if (person === undefined) {
            return failReply("myGet", [peopleMissing()]);
        }

        return okReply("myGet", { values: personUiGet(session.ctx.db, person.id, p.keys) });
    },

    async mySet(p, session) {
        const person = session.ctx.actor.person;

        if (person === undefined) {
            return failReply("mySet", [peopleMissing()]);
        }

        const dryRun = session.call.dryRun === true;
        return onceByRequest(session, async () => {
            const outcome = personUiSet(session.ctx.db, person.id, {
                key: p.key,
                value: p.value,
                ifRev: p.ifRev,
                now: nowOf(session),
                dryRun,
            });
            return uiSetReply({ verb: "mySet", p, outcome, dryRun });
        });
    },
};

/** The params of a batch call that name items: there "$<n>" stands for the first item that call n (1-based) made. */
const BATCH_REF_PARAMS: ReadonlySet<string> = new Set([
    "ref",
    "refs",
    "from",
    "parent",
    "to",
    "under",
    "after",
    "before",
    "during",
]);
const BATCH_REF = /^\$(\d+)$/;

/** True when a batch call's reference params name an earlier call ("$2"); the same text elsewhere is literal. */
export function refersToEarlierCall(params: unknown): boolean {
    if (params === null || typeof params !== "object") {
        return false;
    }

    return Object.entries(params).some(
        ([key, value]) =>
            BATCH_REF_PARAMS.has(key) &&
            (Array.isArray(value) ? value : [value]).some((one) => typeof one === "string" && BATCH_REF.test(one))
    );
}

function firstItemId(data: unknown): string | undefined {
    if (typeof data !== "object" || data === null || !("items" in data) || !Array.isArray(data.items)) {
        return undefined;
    }

    const first: unknown = data.items[0];
    return typeof first === "object" && first !== null && "id" in first && typeof first.id === "string"
        ? first.id
        : undefined;
}

/**
 * Puts the ids of the items earlier calls made in place of their "$<n>" refs, so one batch can build a tree: an epic,
 * then a child with parent "$1", then a grandchild with parent "$2". A ref to a call that made no item is missing.
 */
export function resolveBatchRefs(
    params: Record<string, unknown>,
    replies: readonly Reply<unknown>[]
): { params: Record<string, unknown> } | { missing: string } {
    let missing: string | undefined;
    const one = (value: unknown): unknown => {
        const match = typeof value === "string" ? BATCH_REF.exec(value) : null;

        if (match === null) {
            return value;
        }

        const reply = replies[Number(match[1]) - 1];
        const id = reply?.ok === true ? firstItemId(reply.data) : undefined;
        missing ??= id === undefined ? String(value) : undefined;
        return id ?? value;
    };
    const out = Object.fromEntries(
        Object.entries(params).map(([key, value]) =>
            BATCH_REF_PARAMS.has(key) ? [key, Array.isArray(value) ? value.map(one) : one(value)] : [key, value]
        )
    );

    return missing === undefined ? { params: out } : { missing };
}

function isMethod(name: string): name is WorkMethodName {
    return Object.hasOwn(workMethods, name);
}

/** Calls one method by name with raw params: the params are parsed by the method's schema first. */
export async function callWork(method: string, params: unknown, session: WorkSession): Promise<Reply<unknown>> {
    if (!isMethod(method)) {
        return failReply(method, [
            errorDiagnostic("UNKNOWN_METHOD", `No method ${method}. Methods: ${Object.keys(workMethods).join(", ")}.`),
        ]);
    }

    // The session opened after a wait: a person's access is read again, right before the gate and the write.
    const access = currentAccessOf(session);

    if (access === "revoked") {
        return failReply(method, [errorDiagnostic("NO_ACCESS", "The caller was revoked; nothing ran.")]);
    }

    const current = access === undefined ? session : { ...session, access };

    if (current.host !== undefined) {
        const refused = refusalOf(method, current.host, standingOf(current));

        if (refused !== null) {
            return failReply(method, [refused]);
        }
    }

    const parsed = workMethods[method].params.safeParse(params ?? {});

    if (!parsed.success) {
        const detail = parsed.error.issues.map((i) => `${i.path.join(".") || "params"}: ${i.message}`).join("; ");
        return failReply(method, [errorDiagnostic("BAD_PARAMS", `${method}: ${detail}`)]);
    }

    const handler = workHandlers[method] as (p: unknown, s: WorkSession) => Promise<Reply<unknown>>;
    const reply = await handler(parsed.data, current);
    const ignored = ignoredKeys(params, Object.keys(workMethods[method].params.shape));

    if (ignored.length === 0) {
        return reply;
    }

    // An older caller keeps working: the key is dropped, and the reply says so instead of refusing.
    const warning: Diagnostic = {
        ...warningDiagnostic(
            "PARAM_IGNORED",
            `${method} has no param ${ignored.join(", ")}; ${ignored.length === 1 ? "it was" : "they were"} ignored.`
        ),
        data: { keys: ignored },
    };
    return { ...reply, diagnostics: [...reply.diagnostics, warning] };
}

/** The caller's standing for the gate: null in a store without people, where only the capability check runs. */
function standingOf(session: WorkSession): { access: Access; human: boolean } | null {
    const access = session.access ?? null;

    if (access === null || session.ctx.actor.person === undefined) {
        return null;
    }

    return { access, human: identityOf(session.ctx.actor).ownerKind };
}

function ignoredKeys(params: unknown, known: readonly string[]): string[] {
    if (params === null || typeof params !== "object" || Array.isArray(params)) {
        return [];
    }

    return Object.keys(params).filter((key) => !known.includes(key));
}
