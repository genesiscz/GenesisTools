/**
 * One run of a tool's work with an AI account of the person: find the yes, ask when there is none, go through the
 * allowed accounts in turn, and tell what was used. Nothing binds or opens a credential and nothing asks a provider
 * before the yes: until then only what is already written on this Mac is used.
 */
import { randomBytes } from "node:crypto";
import { catalogKeysFor } from "@genesiscz/utils/ai/catalog/keys";
import { byProvider } from "@genesiscz/utils/ai/catalog/static";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { type AutoCandidate, runWithAutoAccount } from "@genesiscz/utils/ai/core/auto-account";
import { isSubscriptionTarget } from "@genesiscz/utils/ai/core/model-access";
import { resolveModelTarget } from "@genesiscz/utils/ai/core/resolve";
import type { ResolvedBinding, ResolvedTarget } from "@genesiscz/utils/ai/core/types";
import type { AccountUsageSnapshot, LimitWindow } from "@genesiscz/utils/ai/providers/account-features";
import { queryCalls } from "@genesiscz/utils/ai/usage/calls";
import { queryUsage } from "@genesiscz/utils/ai/usage/query";
import { catalogCostUsd } from "@genesiscz/utils/ai/usage/record";
import type { UsageTag } from "@genesiscz/utils/ai/usage/types";
import { readSnapshotsCache } from "@genesiscz/utils/ai/usage-poll/legacy-cache";
import { snapshotsFromCache } from "@genesiscz/utils/ai/usage-poll/limits-now";
import { pollAccounts } from "@genesiscz/utils/ai/usage-poll/poll";
import { appendGateAudit } from "@genesiscz/utils/audit/gates";
import { agentHere } from "@genesiscz/utils/cli/person";
import { gt } from "@genesiscz/utils/genesis-tools";
import { createRequestJournal, type RequestJournal } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import type { RequestOutcome } from "@genesiscz/utils/genesis-tools/areas/person/request";
import { logger } from "@genesiscz/utils/logger";
import type { NotificationEvent } from "@genesiscz/utils/notifications/types";
import { APICallError, RetryError } from "ai";
import { usageTagOf } from "./facts";
import { guessTokens } from "./guess";
import { unusableAccounts } from "./health";
import { currentChatModels } from "./models";
import { clockTime, providerWord } from "./notice";
import { sendsKeyOf, sweepSendsFiles, writeSendsFile } from "./sends-file";
import {
    endYes,
    isFor,
    QuestionGone,
    readConsent,
    saveAnswer,
    saveOpen,
    stateOf,
    stillHolds,
    takeOnce,
    type Yes,
} from "./store";
import { limitEvent, usedEvent } from "./tell";
import {
    type Asker,
    type AskWhy,
    type ConsentAccount,
    type ConsentAsk,
    type ConsentRequest,
    HOW_LONG,
    type HowLong,
    type ModelChoice,
    type StartedBy,
    type StoppedAccount,
    type TokenGuess,
} from "./types";

const { log } = logger.scoped("ai-use");

/** The dialog counts 170 seconds: the area keeps 5 of the call's time for the app. */
const ASK_TIMEOUT_MS = 175_000;
const WINDOW_MS = 170_000;
/** No read of a limit is waited for longer than this. */
const ROOM_WAIT_MS = 1_500;
const MAX_QUESTIONS = 3;
/** A full limit with no known end stops an account only while its reading is this young. */
const FULL_WITHOUT_END_MS = 3_600_000;
/** The most one yes for an account that costs money may spend. */
const MONEY_CAP_USD = 1;

export type AiUseStopCode = "refused" | "waiting" | "limit" | "no-person" | "no-account";

export class AiUseStopped extends Error {
    constructor(
        readonly code: AiUseStopCode,
        message: string,
        readonly until: Date | null = null
    ) {
        super(message);
        this.name = "AiUseStopped";
    }
}

export interface AiUseSession {
    readonly run: string;
    /** Who answers now. */
    account(): { id: string; name: string } | null;
    call<T>(work: (resolved: ResolvedBinding, tag: UsageTag) => Promise<T>): Promise<T>;
    /** Tells what was used, once. */
    close(): Promise<void>;
}

export interface AiUseDeps {
    accounts(): Promise<readonly AccountEntry[]>;
    /** Resolves only, it reads no credential; null when the account cannot serve the model. */
    target(account: AccountEntry, model: string): Promise<ResolvedTarget | null>;
    /** The limits as last written on this Mac: no token, no network, no vault. The only read before a yes. */
    lastKnown(): Promise<readonly AccountUsageSnapshot[]>;
    /** A fresh read from the provider. It can open a saved token, so only for an account a yes holds. */
    snapshots(accounts: readonly AccountEntry[]): Promise<readonly AccountUsageSnapshot[]>;
    ask(request: ConsentRequest, asker: Asker, signal?: AbortSignal): Promise<RequestOutcome>;
    journal(): Pick<RequestJournal, "get" | "wait" | "withdraw" | "pending">;
    /** The current chat models of a provider, offered after the ones a use recommends. */
    otherModels(provider: string): readonly ModelChoice[];
    notify(event: NotificationEvent): Promise<unknown>;
    now(): Date;
}

function liveDeps(): AiUseDeps {
    let store: Promise<AiConfigStore> | null = null;
    const config = () => {
        store ??= AiConfigStore.readOnly();
        return store;
    };

    return {
        accounts: async () => (await config()).accounts().filter((account) => account.enabled),
        target: async (account, model) => {
            try {
                return await resolveModelTarget(`@account/${account.id}:${model}`, {
                    task: "chat",
                    store: await config(),
                });
            } catch (error) {
                log.debug({ error, account: account.id }, "the account cannot serve the model");
                return null;
            }
        },
        lastKnown: async () => snapshotsFromCache(await readSnapshotsCache()),
        // probe: a look at the limits never rotates or spends a refresh token.
        snapshots: (accounts) =>
            pollAccounts({
                providers: [...new Set(accounts.map((account) => account.provider))],
                accountFilter: accounts.map((account) => account.name),
                probe: true,
            }),
        ask: async (request, asker, signal) => {
            // Only a process an agent started gets the worker that shows the window while the agent goes on.
            const later = asker === "background" || (asker === "agent" && agentHere() === null);
            const action = later ? gt.aiUse.askLater : gt.aiUse.ask;
            const outcome = await action(request, { timeoutMs: ASK_TIMEOUT_MS, signal });
            return outcome.status === "ran"
                ? outcome.value
                : {
                      id: request.id,
                      status: "unreachable",
                      reason: outcome.skipped.map((skip) => skip.reason).join("; "),
                  };
        },
        journal: () => createRequestJournal(),
        otherModels: currentChatModels,
        notify: async (event) => {
            const { dispatchNotification } = await import("@genesiscz/utils/notifications");
            return dispatchNotification(event);
        },
        now: () => new Date(),
    };
}

/** One model an account may answer with, and its price when the account costs money. */
interface OfferedModel extends ModelChoice {
    target: ResolvedTarget;
    usd: { about: number; cap: number } | null;
}

/** An account that may answer this work, with its models, the default first. */
interface Offered {
    account: AccountEntry;
    models: [OfferedModel, ...OfferedModel[]];
}

/** The model a yes names for this account, else the default (also when the named one is not offered any more). */
function modelOf(entry: Offered, yes: Yes): OfferedModel {
    const named = yes.models?.[entry.account.id];
    return entry.models.find((model) => model.id === named) ?? entry.models[0];
}

/** When a limit ends, for a sort: an end that is not known comes last. */
function endsAt(until: string | null | undefined): number {
    return until ? Date.parse(until) : Number.MAX_SAFE_INTEGER;
}

function nextMidnight(from: Date): string {
    return new Date(from.getFullYear(), from.getMonth(), from.getDate() + 1).toISOString();
}

function appliesTo(window: LimitWindow, modelId: string): boolean {
    return (
        window.kind !== "credit" &&
        (!window.scopeModel || modelId.toLowerCase().includes(window.scopeModel.toLowerCase()))
    );
}

/** Said only of a reading older than an hour: a younger one is as good as now. */
function ageOf(ms: number): string | null {
    const hours = Math.floor(ms / 3_600_000);
    if (hours < 1) {
        return null;
    }

    return hours < 48 ? `read ${hours} h ago` : `read ${Math.floor(hours / 24)} days ago`;
}

const WINDOW_WORDS: Partial<Record<LimitWindow["kind"], string>> = { session: "5 h", weekly: "week", monthly: "month" };

function windowWord(window: LimitWindow): string {
    if (window.scopeModel) {
        return `${window.scopeModel[0].toUpperCase()}${window.scopeModel.slice(1)} week`;
    }

    return WINDOW_WORDS[window.kind] ?? window.label;
}

/** Who may be asked: a person now, an agent while it goes on, nobody who waits for a task or cannot wait. */
function askerOf(startedBy: StartedBy, wait: false | undefined): Asker {
    if (wait === false || startedBy.kind === "schedule") {
        return "background";
    }

    return startedBy.kind === "agent" ? "agent" : "person";
}

/** The catalog id of a model a use names by its family ("sonnet"), so the menu does not list one model twice. */
function catalogIdOf(provider: string, model: string): string {
    const found = catalogKeysFor(provider)
        .flatMap(byProvider)
        .find((entry) => entry.id === model || entry.aliases?.includes(model));
    return found?.id ?? model;
}

function howLongOf(remember: string): HowLong {
    return HOW_LONG.find((entry) => entry === remember) ?? "once";
}

async function within<T>(work: Promise<T>, ms: number, otherwise: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            work,
            new Promise<T>((resolve) => {
                timer = setTimeout(() => resolve(otherwise), ms);
            }),
        ]);
    } catch (error) {
        log.warn({ error }, "the limits are not known");
        return otherwise;
    } finally {
        clearTimeout(timer);
    }
}

export async function openAiUse(
    ask: ConsentAsk,
    options: {
        signal?: AbortSignal;
        fetch?: typeof fetch;
        onWait?: (say: string) => void;
        deps?: Partial<AiUseDeps>;
    } = {}
): Promise<AiUseSession> {
    const deps: AiUseDeps = { ...liveDeps(), ...options.deps };
    const { use } = ask;
    const asker = askerOf(ask.startedBy, ask.wait);
    const run = randomBytes(6).toString("hex");
    const startedAt = deps.now();
    const tag: UsageTag = usageTagOf(ask, run);
    const sends = sendsKeyOf(ask);
    sweepSendsFiles({
        open: new Set(
            deps
                .journal()
                .pending()
                .flatMap((view) => (view.request.textFile ? [view.request.textFile.file] : []))
        ),
    });
    const guess: TokenGuess | null = guessTokens({
        // A caller without types can leave it out; that is the same as "not counted".
        counted: ask.counted ?? null,
        tool: use.tool,
        use: use.use,
        now: startedAt,
    });
    const stopped = new Map<string, StoppedAccount>();
    let questions = 0;
    let answeredBy: AccountEntry | null = null;

    const offered: Offered[] = [];
    const configured = await deps.accounts();
    for (const account of configured) {
        const models: OfferedModel[] = [];
        const recommended = use.offers.filter((offer) => offer.provider === account.provider);
        const named = new Set(recommended.map((offer) => catalogIdOf(account.provider, offer.model)));
        // A provider that the use does not offer gets nothing from the catalog either.
        const extras = recommended.length
            ? deps.otherModels(account.provider).filter((model) => !named.has(model.id))
            : [];
        const offers = [
            ...recommended,
            ...extras.map(({ id, title }) => ({ provider: account.provider, model: id, modelTitle: title })),
        ];
        for (const offer of offers) {
            if (models.some((model) => model.id === offer.model)) {
                continue;
            }

            const target = await deps.target(account, offer.model);
            if (!target) {
                continue;
            }

            const choice = { id: offer.model, title: offer.modelTitle, target };
            if (isSubscriptionTarget(target)) {
                models.push({ ...choice, usd: null });
                continue;
            }

            const about = guess
                ? catalogCostUsd({
                      at: startedAt.toISOString(),
                      app: use.tool,
                      accountId: account.id,
                      provider: account.provider,
                      modelId: target.model.id,
                      inputTokens: Math.round(guess.tokens * 0.75),
                      outputTokens: Math.round(guess.tokens * 0.25),
                  })
                : undefined;
            // A model whose price nobody knows is not offered: the dialog never invents one.
            if (about !== undefined) {
                models.push({ ...choice, usd: { about, cap: MONEY_CAP_USD } });
            }
        }

        const [first, ...others] = models;
        if (first) {
            offered.push({ account, models: [first, ...others] });
        }
    }

    if (offered.length === 0) {
        throw new AiUseStopped("no-account", "No account can do this work.");
    }

    const isMoney = (id: string) => offered.some((entry) => entry.account.id === id && entry.models[0].usd !== null);
    const known = (ids: readonly string[]) => ids.filter((id) => offered.some((entry) => entry.account.id === id));
    const byId = (id: string) => offered.find((entry) => entry.account.id === id);
    const readings = () => within(deps.lastKnown(), ROOM_WAIT_MS, [] as readonly AccountUsageSnapshot[]);
    // Plan or login gone by the last reading: never used and never ticked, also when a saved yes holds it.
    const unusable = unusableAccounts(await readings());
    const dead = new Map<string, StoppedAccount>(
        offered.flatMap(({ account }) => {
            const why = unusable.get(account.id);
            return why ? [[account.id, { id: account.id, why, until: null }] as const] : [];
        })
    );
    const blocked = (id: string) => stopped.get(id) ?? dead.get(id);
    /** Why accounts of the yes cannot answer: refused in this run, or dead before it. */
    const reasonsOf = (ids: readonly string[]) => [
        ...stopped.values(),
        ...ids.flatMap((id) => (stopped.has(id) ? [] : (dead.get(id) ?? []))),
    ];

    async function limitEnd(entry: Offered, model: OfferedModel) {
        const snapshots = await within(deps.snapshots([entry.account]), ROOM_WAIT_MS, []);
        return limitsOf(entry, model, snapshots);
    }

    function limitsOf(entry: Offered, model: OfferedModel, snapshots: readonly AccountUsageSnapshot[]) {
        const snapshot = snapshots.find((candidate) => candidate.accountId === entry.account.id);
        const now = deps.now().getTime();
        const age = snapshot ? Math.max(0, now - Date.parse(snapshot.fetchedAt)) : 0;
        // A window that has started anew since the reading says nothing about now.
        const windows = (snapshot?.limits ?? []).filter(
            (window) =>
                appliesTo(window, model.target.model.id) && !(window.resetsAt && Date.parse(window.resetsAt) <= now)
        );
        const readAt = ageOf(age);
        const full = windows.filter(
            (window) => window.percentUsed >= 100 && (window.resetsAt || age < FULL_WITHOUT_END_MS)
        );
        const ends = full.flatMap((window) => (window.resetsAt ? [window.resetsAt] : []));
        return {
            full: full.length > 0,
            until: ends.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null,
            used: windows.length ? Math.max(...windows.map((window) => window.percentUsed)) : 100,
            room: windows.length
                ? [
                      ...windows.map((window) => `${windowWord(window)} ${Math.round(window.percentUsed)}% used`),
                      ...(readAt ? [readAt] : []),
                  ].join(", ")
                : null,
        };
    }

    async function buildRequest(why: AskWhy): Promise<ConsentRequest> {
        // Never a fresh read here: a question stands before the yes for the accounts it offers.
        const snapshots = await readings();
        const accounts: (ConsentAccount & { used: number })[] = offered.map((entry) => {
            const now = deps.now();
            // Models with room first, in their declared order; then the full ones, the soonest free first. So the
            // first one is full only when all are, and then it says when the account is free again.
            const shown = entry.models
                .map((model) => ({ model, limits: limitsOf(entry, model, snapshots) }))
                .sort((a, b) => {
                    if (a.limits.full && b.limits.full) {
                        return endsAt(a.limits.until) - endsAt(b.limits.until);
                    }

                    return Number(a.limits.full) - Number(b.limits.full);
                });
            const limits = shown[0].limits;
            // An account with one model says its limit in the row itself.
            const titleOf = ({ model, limits: own }: (typeof shown)[number]) => {
                if (shown.length < 2) {
                    return model.title;
                }

                const title = model === entry.models[0] ? `${model.title}, recommended` : model.title;
                const until = own.until ? ` until ${clockTime(own.until, now)}` : "";
                return (own.full ? `${title}, at its limit${until}` : title).slice(0, 100);
            };
            // The highest estimate of its models, so a pick never costs more than the row said.
            const usd = entry.models.flatMap((model) => (model.usd ? [model.usd] : []));
            const dearest = usd.sort((a, b) => b.about - a.about)[0] ?? null;
            return {
                id: entry.account.id,
                name: entry.account.name,
                provider: entry.account.provider,
                costs: dearest ? "money" : "plan",
                room: limits.room ?? "Its limits are not known yet",
                stopped:
                    blocked(entry.account.id) ??
                    (limits.full ? { id: entry.account.id, why: "limit", until: limits.until } : null),
                usd: dearest,
                models: shown.map((offer) => ({ id: offer.model.id, title: titleOf(offer) })),
                used: limits.used,
            };
        });
        // Free ones by their room, then the ones at a limit by when it ends, then the ones that cannot work.
        const group = (account: ConsentAccount) => (account.stopped ? (account.stopped.why === "limit" ? 1 : 2) : 0);
        accounts.sort(
            (a, b) =>
                group(a) - group(b) ||
                endsAt(a.stopped?.until) - endsAt(b.stopped?.until) ||
                (group(a) === 0 ? a.used - b.used : 0)
        );

        const usable = accounts.filter((account) => !account.stopped && account.costs === "plan");
        const pool = readConsent().tools[use.tool]?.pool ?? [];
        const wanted = [...(ask.prefer ?? []), ...pool].filter((id) => usable.some((account) => account.id === id));
        const ticked = [...new Set(wanted.length ? wanted : usable.slice(0, 1).map((account) => account.id))];

        const id = `ai-use:${use.tool}:${use.use}:${randomBytes(6).toString("hex")}`;
        const { sources, text } = ask.sends;
        const { offers: _offers, ...asked } = use;

        return {
            id,
            use: { ...asked, notCovered: [...use.notCovered] },
            purpose: ask.purpose,
            startedBy: ask.startedBy,
            // The text holds mails and notes, so it travels as a file and never through the journal.
            sends: { sources, text: typeof text === "string" ? writeSendsFile(id, text) : text },
            guess,
            why,
            accounts: accounts.map(({ used: _used, ...account }) => account),
            ticked,
        };
    }

    /** What an answer allows. Without "how long" the surface had no menu: a "once", for what was sent with a tick. */
    function chosenIn(outcome: RequestOutcome, ticked: readonly string[]): string[] {
        return known(outcome.remember ? (outcome.picked ?? [...ticked]) : [...ticked]);
    }

    /** The model of each account that offered a pick: what the person picked, else the first one the question showed. */
    function pickedModels(outcome: RequestOutcome, ids: readonly string[], request: string): Record<string, string> {
        const rows = deps.journal().get(request)?.request.rows ?? [];

        return Object.fromEntries(
            ids.flatMap((id) => {
                const entry = byId(id);
                if (!entry || entry.models.length < 2) {
                    return [];
                }

                const offer = (model: string | undefined) => entry.models.find((candidate) => candidate.id === model);
                const shownFirst = rows.find((row) => row.id === id)?.choice?.options[0]?.id;
                const picked = offer(outcome.chosen?.[id]) ?? offer(shownFirst) ?? entry.models[0];
                return [[id, picked.id] as const];
            })
        );
    }

    /** Writes an answer down. Returns the yes; null when it was a no or no answer at all. */
    async function record(
        outcome: RequestOutcome,
        ticked: readonly string[],
        answeredAt: string | undefined,
        request: string
    ): Promise<Yes | null> {
        if (outcome.status === "done") {
            const ids = chosenIn(outcome, ticked);
            if (ids.length === 0) {
                await saveAnswer(use, { no: { until: null } }, request);
                return null;
            }

            const money = ids.some(isMoney);
            const howLong = howLongOf(outcome.remember ?? "once");
            const yes = await saveAnswer(
                use,
                {
                    yes: {
                        accounts: ids,
                        howLong,
                        capUsd: money ? MONEY_CAP_USD : null,
                        via: outcome.via ?? "dialog",
                        at: answeredAt,
                        models: pickedModels(outcome, ids, request),
                    },
                },
                request
            );
            // The shared trail keeps who may use what and how long, never the text of the work.
            appendGateAudit({ gate: "ai-use", event: "allowed", tool: use.tool, use: use.use, accounts: ids, howLong });
            return yes;
        }

        if (outcome.status === "declined") {
            appendGateAudit({ gate: "ai-use", event: "denied", tool: use.tool, use: use.use });
        }

        const declinedAt = answeredAt ? new Date(answeredAt) : deps.now();
        const until = outcome.status === "declined" ? nextMidnight(declinedAt) : null;
        await saveAnswer(use, { no: { until } }, request);
        return null;
    }

    /** The answer to a question asked before, when one came in meanwhile. */
    async function takeLateAnswer(): Promise<void> {
        const open = readConsent().tools[use.tool]?.uses[use.use]?.open;
        if (!open) {
            return;
        }

        const view = deps.journal().get(open.request);
        if (!view) {
            await unlessGone(saveAnswer(use, { no: { until: null } }, open.request));
            return;
        }

        if (view.outcome.status === "pending") {
            return;
        }

        const ticked = (view.request.rows ?? []).filter((row) => row.ticked !== false).map((row) => row.id);
        const answered = view.events.findLast((event) => event.type === "accepted" || event.type === "declined");
        await unlessGone(record(view.outcome, ticked, answered?.at, open.request));
    }

    /** Another run or a take back was first: its word stands, and this answer is dropped. */
    async function unlessGone<T>(work: Promise<T>): Promise<T | null> {
        try {
            return await work;
        } catch (error) {
            if (!(error instanceof QuestionGone)) {
                throw error;
            }

            log.debug({ use: use.use }, "an answer to a question that is gone was dropped");
            return null;
        }
    }

    /** Takes what came back from a question, or stops the run with why. */
    async function answered(outcome: RequestOutcome, ticked: readonly string[], request: string): Promise<Yes> {
        if (outcome.status === "pending") {
            throw new AiUseStopped("waiting", "The question about the AI account is not answered yet.");
        }

        let yes: Yes | null = null;
        try {
            yes = await record(outcome, ticked, undefined, request);
        } catch (error) {
            if (!(error instanceof QuestionGone)) {
                throw error;
            }

            // Another run that waited for the same question can have written its yes already. Only an answer that
            // allows an account looks for it; every other one ends below with its own words.
            const state = stateOf(readConsent(), use.tool, use.use, deps.now(), sends);
            if (outcome.status === "done" && chosenIn(outcome, ticked).length > 0) {
                if (state.kind === "yes") {
                    return state.yes;
                }

                throw new AiUseStopped("waiting", "The question was withdrawn. Start the work again.");
            }
        }

        if (yes) {
            return yes;
        }

        if (outcome.status === "declined") {
            throw new AiUseStopped("refused", "You did not allow this.");
        }

        if (outcome.status === "done") {
            throw new AiUseStopped("no-account", "No account was chosen.");
        }

        throw outcome.status === "obsolete"
            ? new AiUseStopped("waiting", "The question was withdrawn. Start the work again.")
            : new AiUseStopped("no-person", `Nobody can be asked here: ${outcome.reason ?? "no surface"}.`);
    }

    async function question(why: AskWhy): Promise<Yes> {
        questions += 1;
        const request = await buildRequest(why);
        await saveOpen(use, request.id, sends);
        if (asker === "person") {
            options.onWait?.(`Waiting for your answer: may ${use.toolTitle} use your AI account?`);
        }

        return answered(await deps.ask(request, asker, options.signal), request.ticked, request.id);
    }

    /** A "once" goes to one run only, and only for what its question showed. */
    async function take(yes: Yes): Promise<boolean> {
        return yes.howLong !== "once" || (isFor(yes, sends) && (await takeOnce(yes.id, run)));
    }

    async function fresh(why: AskWhy): Promise<Yes> {
        const yes = await question(why);
        if (await take(yes)) {
            return yes;
        }

        throw new AiUseStopped("waiting", "Another run took that yes. Start the work again.");
    }

    /** An account that was named and cannot answer is said, never replaced by the accounts of the yes. */
    function refuseNamed(held: Yes): void {
        for (const id of ask.prefer ?? []) {
            const named = configured.find((account) => account.id === id);
            if (!named || held.accounts.includes(id) || (byId(id) && !dead.has(id))) {
                continue;
            }

            const why = dead.get(id)?.why;
            const reason =
                why === "plan"
                    ? "its plan is expired"
                    : why === "login"
                      ? "it needs a new login"
                      : "it has no model for this work";
            throw new AiUseStopped(
                "no-account",
                `"${named.name}" cannot do this work: ${reason}. Without naming it, the accounts you allowed do it.`
            );
        }
    }

    async function findYes(): Promise<Yes> {
        await takeLateAnswer();
        const now = deps.now();
        const state = stateOf(readConsent(), use.tool, use.use, now, sends);
        if (state.kind === "yes") {
            refuseNamed(state.yes);
            const held = known(state.yes.accounts);
            const ids = held.filter((id) => !dead.has(id));
            if (held.length && !ids.length) {
                return fresh({ kind: "stopped", accounts: reasonsOf(held) });
            }

            const missing = known(ask.prefer ?? []).filter((id) => !ids.includes(id) && !dead.has(id));
            if (ids.length && !missing.length && (await take(state.yes))) {
                return state.yes;
            }

            return fresh(missing.length && ids.length ? { kind: "other-account" } : { kind: "over" });
        }

        if (state.kind === "no" && asker !== "person") {
            throw new AiUseStopped("refused", "You said not now.", new Date(state.until));
        }

        if (state.kind === "open") {
            if (asker !== "person") {
                throw new AiUseStopped("waiting", "The question about the AI account is not answered yet.");
            }

            const left = WINDOW_MS - (now.getTime() - Date.parse(state.at));
            const journal = deps.journal();
            const view = journal.get(state.request);
            if (view && left > 0) {
                options.onWait?.(`Waiting for your answer in the window of ${use.toolTitle}.`);
                const outcome = await journal.wait(state.request, left);
                const ticked = (view.request.rows ?? []).filter((row) => row.ticked !== false).map((row) => row.id);
                const yes = await answered(outcome, ticked, state.request);
                // The old question did not offer the account that is named now, so it is asked with that one ticked.
                const unasked = known(ask.prefer ?? []).filter(
                    (id) => !yes.accounts.includes(id) && !ticked.includes(id) && !dead.has(id)
                );
                if (unasked.length) {
                    return fresh({ kind: "other-account" });
                }

                if (await take(yes)) {
                    return yes;
                }
            } else if (view) {
                // An old request shows no window again, so it is asked anew.
                await journal.withdraw(state.request);
            }

            return fresh({ kind: "first" });
        }

        const over = state.kind === "none" && state.over;
        return fresh({ kind: over ? "over" : "first" });
    }

    let yes = await findYes();

    /** The saved answers are read again before each call: a yes can end or be taken back while the session is open. */
    async function stillAllowed(): Promise<void> {
        if (stillHolds(readConsent().tools[use.tool]?.uses[use.use], yes, deps.now())) {
            return;
        }

        if (questions >= MAX_QUESTIONS) {
            throw new AiUseStopped("refused", "Your yes is over. Start the work again.");
        }

        yes = await findYes();
    }

    /** A money account stays under the cap of its yes: a call with no known price counts as over. */
    function underCap(entry: Offered): boolean {
        const { usd } = modelOf(entry, yes);
        if (!usd) {
            return true;
        }

        const { events } = queryUsage({
            from: yes.givenAt,
            to: new Date(deps.now().getTime() + 1_000).toISOString(),
            app: use.tool,
            accountId: entry.account.id,
        });
        const spent = events.reduce((sum, event) => sum + (event.costUsd ?? Number.POSITIVE_INFINITY), 0);
        return spent + usd.about < (yes.capUsd ?? 0);
    }

    /** The order of the yes, but an account that was named for this run goes first. */
    function inTurn(): Offered[] {
        const named = (ask.prefer ?? []).filter((id) => yes.accounts.includes(id));
        return [...new Set([...named, ...yes.accounts])].flatMap((id) => {
            const entry = byId(id);
            return entry && !blocked(id) ? [entry] : [];
        });
    }

    function refused(candidate: AutoCandidate, error: unknown): void {
        const cause = RetryError.isInstance(error) ? error.lastError : error;
        const limit = APICallError.isInstance(cause) && cause.statusCode === 429;
        const id = candidate.target.account.id;
        stopped.set(id, { id, why: limit ? "limit" : "login", until: null });
    }

    async function allStopped(): Promise<void> {
        const reasons = reasonsOf(yes.accounts);
        const others = offered.filter((entry) => !blocked(entry.account.id));
        if (others.length && questions < MAX_QUESTIONS) {
            yes = await fresh({ kind: "stopped", accounts: reasons });
            return;
        }

        const ends = reasons.flatMap((entry) => (entry.until ? [Date.parse(entry.until)] : []));
        const until = ends.length ? new Date(Math.min(...ends)) : null;
        if (readConsent().notice.after !== "off") {
            await deps.notify(
                limitEvent({
                    use,
                    word: providerWord(offered.map((entry) => entry.account)),
                    about: ask.purpose,
                    stopped: reasons.map((entry) => ({
                        ...entry,
                        name: byId(entry.id)?.account.name ?? entry.id,
                    })),
                    now: deps.now(),
                })
            );
        }

        throw new AiUseStopped("limit", "Every account you allowed is at its limit or cannot be used.", until);
    }

    async function call<T>(work: (resolved: ResolvedBinding, tag: UsageTag) => Promise<T>): Promise<T> {
        for (;;) {
            await stillAllowed();
            const turn = inTurn();
            const affordable = turn.filter(underCap);
            if (affordable.length === 0) {
                if (turn.length > 0) {
                    // The money of this yes is spent, so the yes is over. A newer one belongs to its own run.
                    const wasNewest = await endYes(yes.id);
                    if (questions >= MAX_QUESTIONS) {
                        throw new AiUseStopped("limit", "The money you allowed is spent.");
                    }

                    yes = wasNewest ? await fresh({ kind: "over" }) : await findYes();
                    continue;
                }

                await allStopped();
                continue;
            }

            const before = stopped.size;
            try {
                return await runWithAutoAccount({
                    candidates: affordable.map((entry) => ({
                        target: modelOf(entry, yes).target,
                        why: "allowed by your yes",
                    })),
                    app: use.tool,
                    rankText: "the accounts of your yes, in their turn",
                    fetch: options.fetch,
                    onRefusal: refused,
                    run: async (resolved) => {
                        const result = await work(resolved, tag);
                        answeredBy = resolved.account;
                        return result;
                    },
                });
            } catch (error) {
                // Only a run of refusals goes on to another question; anything else is the work's own error.
                const gaveUp = affordable.every((entry) => stopped.has(entry.account.id));
                if (!gaveUp || stopped.size === before) {
                    throw error;
                }

                for (const entry of affordable) {
                    const gone = stopped.get(entry.account.id);
                    if (gone?.why === "limit" && gone.until === null) {
                        gone.until = (await limitEnd(entry, modelOf(entry, yes))).until;
                    }
                }
            }
        }
    }

    let closed = false;

    async function close(): Promise<void> {
        if (closed || !answeredBy) {
            return;
        }

        closed = true;
        const after = readConsent().notice.after;
        if (after === "off" || (after === "background" && asker !== "background")) {
            return;
        }

        const now = deps.now();
        const until = new Date(now.getTime() + 1_000).toISOString();
        const window = { until, runs: "100000", tool: [use.tool] };
        const calls = (since: string) => queryCalls({ ...window, since }, { accounts: deps.accounts, now });
        const [mine, today] = await Promise.all([calls(startedAt.toISOString()), calls("today")]);
        const own = mine.data.runs.find((entry) => entry.run === run);
        const names = own?.accountNames ?? [answeredBy.name];
        const paid = names.some((name) => offered.some((entry) => entry.models[0].usd && entry.account.name === name));

        await deps.notify(
            usedEvent({
                use,
                word: providerWord(offered.filter((entry) => names.includes(entry.account.name)).map((e) => e.account)),
                about: ask.purpose,
                run: { accountNames: names, tokens: own?.tokens ?? null, usd: paid ? (own?.costUsd ?? null) : null },
                today: { runs: today.data.runs.length, tokens: today.data.total.tokens },
            })
        );
    }

    return {
        run,
        account: () => {
            const account = answeredBy && !blocked(answeredBy.id) ? answeredBy : inTurn()[0]?.account;
            return account ? { id: account.id, name: account.name } : null;
        },
        call,
        close,
    };
}
