/**
 * One outside tool, described once: what it reads into the work store, what shows that an item is done, its two-way half,
 * and what it may do outside. An author writes one folder under src/work/integrations/ and one row in its table.
 */
import type { Fix, UnavailableCode } from "@genesiscz/utils/genesis-tools/actions/define";
import type { z } from "zod";
import type { Connector } from "../connectors/types";
import type { Origin, OriginGlyph } from "../model/origin";
import type { IntakeEntry, IntakeItemType } from "../store/decide";
import type { TriggerKind } from "../triggers/types";
import type { JudgeLines, JudgeStopped } from "./judge";
import type { IntegrationConfig } from "./shapes";

/** personal: read only where the owner named the scope, no quote of it stands in an item, and its text is opened only for a reader. */
export type PrivacyKind = "work" | "personal";

/** What became of an item: it waits in triage, he took it, he finished it, or he threw it away. */
export type Outcome = "waits" | "open" | "done" | "dropped";

/** "No grant" is never "nothing new": a source that cannot read says why, and how a person fixes it. */
export interface Blocked {
    kind: "blocked";
    code: UnavailableCode | "bad-settings" | "bad-cursor" | "project-not-here" | "nothing-to-read" | "no-answer";
    reason: string;
    fix: Fix | null;
}

export interface ReadContext<S, C> {
    settings: S;
    /** null on the first run, and after a change of scopes or settings. */
    cursor: C | null;
    /** The earliest first day of any scope. A source may skip what is older; the engine checks each thing again. */
    from: Date;
    /** The scopes that the owner named. A source opens the content of a thing only when its scope is one of them. */
    named: ReadonlySet<string>;
    /**
     * For a source whose names are no identities (a chat): the id that each named scope had when the owner named it, by
     * name (`idsOf`). Empty for a source that names its places by a path.
     */
    bound: ReadonlyMap<string, string>;
    /** not-asked: one would read, but this run only looks. A personal source opens the text of a thing for "reads" alone. */
    model: "reads" | "not-asked" | "none";
    /** What became of the items of earlier things, by the thing's own id: the newest `OUTCOMES_KEPT` of them. */
    outcomes: ReadonlyMap<string, Outcome>;
    /**
     * A look: a dry run, or a run while nobody named a scope. It reads the list of everything, so the owner can pick
     * names from it. A real run limits its query to the scopes that he named.
     */
    looking: boolean;
    limit: number;
    signal: AbortSignal;
}

/** One meeting, message or issue. */
export interface Thing<C, Raw> {
    /** The source's own id of it. One thing can come twice in a run (two records of one recording); it counts once. */
    id: string;
    /**
     * The cursor just after this thing. It follows the order in which this Mac received or changed the things (a file
     * time, a row id), never the time they happened: a message that arrives late has an old time and must still be read.
     */
    after: C;
    /** Where it lives; null for nowhere. The engine drops a thing whose scope the owner did not name. */
    scope: string | null;
    /** When it happened (ISO). The engine drops a thing from before the first day of its scope. */
    at: string;
    raw: Raw;
}

export interface ReadPage<C, Raw> {
    kind: "page";
    things: readonly Thing<C, Raw>[];
    /** The ids of the things that are there and do not parse. They are counted, and each comes again when it changes. */
    unreadable: readonly string[];
    /** What its own rules left out, by reason: "promotion": 12. */
    skipped?: Counts;
    /** After everything the source looked at, also what it left out. null when there was nothing. */
    end: C | null;
    more: boolean;
    /** The named scopes whose place is not there any more. */
    gone?: readonly string[];
}
export type ReadResult<C, Raw> = ReadPage<C, Raw> | Blocked;

/** Who said what, where and when. The engine turns it into an Origin. */
export type Said = Omit<Origin, "key" | "label" | "glyph">;

interface Fact {
    /** The source's own id of the fact: never an id that this Mac gave to a copy. */
    id: string;
    /** Other ids the same fact may have been filed under (a recording that was joined later). */
    formerly?: readonly string[];
    said: Said;
}

/** What happens outside that says something about the item. The intake arms it as a trigger of the new item. */
export interface Watch<W extends string> {
    /** A key of the integration's `evidence`. */
    kind: W;
    /** What the trigger kind reads: the page of the merge request. */
    target: string;
    on: string;
    arg?: string;
    /** finish: it proves that the item is done (a merge). note: it only tells (a reply). */
    effect: "finish" | "note";
}

/** Why a fact that could be an item is not filed. Each one is counted, and the status shows the count. */
export type WithheldReason =
    | "unknown-person"
    | "stranger"
    | "another-person"
    | "owner-not-known"
    | "no-summary"
    | "no-copy"
    | "reviewed-already"
    | "dropped-before"
    | "no-reader";

/** This is an item: the source says so itself. */
export interface Sure<W extends string> extends Fact {
    kind: "item";
    title: string;
    /** What a model may read to say how urgent it is and by which day. It never decides whether this is an item. */
    text?: string;
    type: IntakeItemType;
    due?: string;
    /** Someone else owes it: the item waits for them. */
    waitsFor?: string;
    watch?: Watch<W>;
}

/** Words of a person or a tool. The model says whether they are a task of the owner, and gives the title and the day. */
export interface Maybe<W extends string> extends Fact {
    kind: "maybe";
    /** Who says it to whom, and the words. */
    text: string;
    /** What stood before and after it, when the page does not hold it. */
    before?: string;
    after?: string;
    /** The title when the reader writes none (Jev). Absent: the words themselves. */
    title?: string;
    /** No quote of it may stand in the item, so `title` also stands for a title of the reader that repeats its words. */
    unquoted?: true;
    /** Armed when the model says that it is a task. An answer that is all it needs ends it; else the event only tells. */
    watch?: Watch<W>;
    /**
     * The owner wrote these words himself, so a model can say that he waits for somebody else. The item is then this one:
     * under its own id, so one wait can hold several lines, and with the watch as it stands.
     */
    waiting?: { who: string; id: string; watch?: Watch<W> };
    /** Why it is left out while no model reads. */
    otherwise?: WithheldReason;
}

export type Finding<W extends string> =
    | Sure<W>
    /** Only a model can tell (`judge.ts`). */
    | Maybe<W>
    /** It is not filed, and why. The thing comes again when it changes. */
    | { kind: "withheld"; id: string; why: WithheldReason };

export interface NamesAsk {
    names: ReadonlySet<string>;
    /** As in `ReadContext`. */
    bound: ReadonlyMap<string, string>;
}

export interface ReadsSpec<S, C, Raw, W extends string, P extends PrivacyKind> {
    everyMinutes: number;
    /** named: only the scopes that the owner named are read. any: all of it is the owner's work (assigned to him). */
    scopes: [P] extends ["work"] ? "named" | "any" : "named";
    /** The cursor comes back from disk as unknown, and this schema parses it. */
    cursor: z.ZodType<C>;
    read(ctx: ReadContext<S, C>): Promise<ReadResult<C, Raw>>;
    /**
     * Only for a source whose names can move to another place (a chat): the ids behind these names now, under the names
     * that a look shows. It is asked when the owner names a scope, and a name without an id is not read. A name that no
     * place has is left out. No content is opened.
     */
    idsOf?(ask: NamesAsk): Promise<ReadonlyMap<string, string> | Blocked>;
    /** Pure rules over one thing. No model, no store, no clock. */
    find(raw: Raw, settings: S): readonly Finding<W>[];
    /** Brings the copy on this Mac up to date before a real run. A dry run never calls it. */
    refresh?(signal: AbortSignal, settings: S): Promise<void>;
    /** What a model does for it. The owner chooses which one, the same way for every integration (`ai` of its section). */
    ai?: ReaderWork;
}

export interface ReaderWork {
    /** While the owner chose nothing. account: a window asks for his yes before the first call. */
    by: "off" | "account";
    /** For the owner: "finds your tasks in the chats that you named". */
    does: string;
    /** For the model: when a row is a task of the owner. */
    task: string;
}

declare const APPROVED: unique symbol;
/** An outside write that the owner's level (`approvals.<action>`) or his yes allowed. Only the actions module makes one. */
export type Approved<A> = A & { readonly [APPROVED]: true };

/** An outside write: a reply, a comment. */
export interface OutsideAction<A, S = unknown> {
    /** The question to the owner, before the place: "Send this comment to" acme/web#12. */
    title: string;
    payload: z.ZodType<A>;
    /** What the ask shows: the exact text or change that goes out. */
    describe(payload: A): string;
    /**
     * One send, and no second try in it. ok: false says for sure that nothing arrived (the server refused it). A throw
     * says that nobody knows: a time-out, a lost answer.
     */
    run(
        approved: Approved<A>,
        ctx: { settings: S; signal: AbortSignal }
    ): Promise<{ ok: true; ref: string } | { ok: false; error: string }>;
}
// biome-ignore lint/suspicious/noExplicitAny: an existential type; the payload is parsed before it is used
export type AnyOutsideAction<S = unknown> = OutsideAction<any, S>;

/** One outside tool. A half that it does not have is left out. */
export interface IntegrationSpec<Id extends string, S, C, Raw, W extends string, P extends PrivacyKind> {
    /** Also the id of its connector, because the pairings of the store name the connector by it. */
    id: Id;
    label: string;
    glyph: OriginGlyph;
    /** `settings` of the integration's section. `{}` must parse: a default is a setting. A secret is a SecureRef. */
    settings: z.ZodType<S>;
    privacy: P;
    reads?: ReadsSpec<NoInfer<S>, C, Raw, NoInfer<W>, NoInfer<P>>;
    /** What it keeps beside its settings when the owner changes them, for example the day when he turned one on. */
    stamp?(settings: Readonly<Record<string, unknown>>, today: string): Record<string, unknown>;
    /** What shows that an item is done: trigger kinds (rows of src/work/triggers), by the name a finding uses. */
    evidence?: Readonly<Record<W, TriggerKind>>;
    /** The two-way half. Nothing reads it from here yet; the connectors have a table of their own. */
    connector?: Connector<unknown> & { readonly id: NoInfer<Id> };
    /** What it can send outside. Only outbox.ts runs one, after the owner's level or his yes. */
    actions?: Readonly<Record<string, AnyOutsideAction<NoInfer<S>>>>;
}

/** How many, by reason: withheld, not named, too old, read by no judge. Counted, never silent. */
export type Counts = Record<string, number>;

export interface Page {
    kind: "page";
    entries: readonly IntakeEntry[];
    /** null: nothing was read, so the cursor stays. */
    cursor: unknown;
    more: boolean;
    /** The model did not answer: the cursor stands before the first line that it did not read. */
    stopped: JudgeStopped | null;
    /** What the model said to this page: "unreadable" while a line waits for an answer that reads, null for no answer. */
    answer: "read" | "unreadable" | null;
}

/** What one run has seen, over all its pages: each thing, and each reason for a fact, counts once. */
export interface RunTally {
    read: number;
    counts: Counts;
    /** The scopes that nobody named, so the owner can pick one. */
    unnamed: Set<string>;
    seen: Set<string>;
}

export interface PageInput {
    config: IntegrationConfig;
    cursor: unknown;
    /** intakeRun --since: this day in place of the first day of every scope. */
    since: string | null;
    limit: number;
    looking: boolean;
    signal: AbortSignal;
    tally: RunTally;
    outcomes: ReadonlyMap<string, Outcome>;
    /** As `ReadContext` has it; absent for none. */
    bound?: ReadonlyMap<string, string>;
    /** Absent: no model reads this integration. not-asked: one would, but a look spends nothing, so its lines are counted. */
    judge?: JudgeLines | "not-asked";
    /** These lines got no readable answer in several runs, so this run counts them and goes on. */
    giveUp?: boolean;
}

/** What the engine, the doors and the derived tables see: no type parameter of a source. */
export interface Integration<Id extends string = string> {
    readonly id: Id;
    readonly label: string;
    readonly privacy: PrivacyKind;
    /** The problem of these settings in words, or null. */
    settingsProblem(settings: unknown): string | null;
    /** The settings as they are written after a change. */
    stamp(settings: Readonly<Record<string, unknown>>, today: string): Record<string, unknown>;
    readonly evidence: Readonly<Record<string, TriggerKind>>;
    readonly connector: Connector<unknown> | null;
    readonly actions: Readonly<Record<string, AnyOutsideAction>>;
    readonly reads: {
        everyMinutes: number;
        /** Nothing is read until the owner named a scope. */
        needsScope: boolean;
        refresh: ((signal: AbortSignal, settings: unknown) => Promise<void>) | null;
        /** null: its names are paths, so each one stays with its place. */
        idsOf: ((ask: NamesAsk) => Promise<ReadonlyMap<string, string> | Blocked>) | null;
        /** null: it has no work for a model. */
        ai: ReaderWork | null;
        page(input: PageInput, isLocal: (project: string) => boolean): Promise<Page | Blocked>;
    } | null;
}
