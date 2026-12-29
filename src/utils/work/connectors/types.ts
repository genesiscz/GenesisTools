/**
 * A connector links a local item to an item outside (a tracker task, a Reminders entry). The local store works with
 * no connector at all; a pairing is one row on a local item. A new connector is one folder and one row of the table.
 */
import type { ZodType } from "zod";
import type { Capability } from "../hosting/needs";
import type { Item, ItemId } from "../model/item";
import type { ItemState, ItemType, LinkKind, Severity } from "../model/vocab";

export const SYNCED_FACTS = ["title", "body", "type", "parent", "tags", "state", "severity"] as const;
export type SyncedFact = (typeof SYNCED_FACTS)[number];

export const PAIRING_STATES = ["in-sync", "pending", "held", "drift", "failed"] as const;
export type PairingState = (typeof PAIRING_STATES)[number];

/** The first words of a stored drift note identify the side that changed. */
export const DRIFT_NOTE_PREFIX = {
    local: "changed here, owned outside:",
    remote: "changed outside, owned here:",
} as const;

export interface Pairing {
    item: ItemId;
    connector: string;
    remoteKey: string;
    /** The side that made the item: its title and text travel from there. */
    born: "local" | "remote";
    /** The side that owns each fact. A fact changes only on its owner's side; the other side's change is drift. */
    origin: Record<SyncedFact, "local" | "remote">;
    state: PairingState;
    /** Why the pairing is held, drifted or failed. */
    note?: string;
    /** What this side last wrote outside for each fact, the base of the check before the next push. */
    sent?: SentFacts;
    /** The links the connector made outside, each with the id the outside gave it; only such a link is ever deleted. */
    madeLinks?: MadeLink[];
    updatedTs: string;
}

/** A link a connector made outside: its own key of the link and the id the outside answered for it. */
export interface MadeLink {
    key: string;
    id: string;
}

/** A fact's value as the connector writes it outside (its own words: the outside type, the cut title). */
export type SentFacts = Partial<Record<SyncedFact, string>>;

/** A fact that changed outside since this side last wrote it, so a push left it as it is. */
export interface FactChangedOutside {
    fact: SyncedFact;
    outside: string;
    here: string;
}

/** Who owns which fact, by the side that made the item (spec P5 decision 3). */
export function originFor(born: Pairing["born"]): Pairing["origin"] {
    const remote = born === "remote";
    return {
        title: remote ? "remote" : "local",
        body: remote ? "remote" : "local",
        type: remote ? "remote" : "local",
        parent: remote ? "remote" : "local",
        tags: remote ? "remote" : "local",
        state: "local",
        severity: "local",
    };
}

/** What a push carries: the item as it is now, its pairing (none when the outside item is still to be made). */
export interface PushIntent {
    item: Item;
    pairing: Pairing | null;
    /** The labels the outside item carries: the local id and each container that holds it. */
    labels: string[];
    /** The outside key of the item's parent on this connector; absent when it has none or the parent is not made yet. */
    parentKey?: string | null;
    /** The item's own links to items this connector already made outside. */
    links?: { kind: LinkKind; remoteKey: string }[];
    /** False when a link target has no outside key yet, so `links` lacks it: a link missing from it is not dropped. */
    linksComplete?: boolean;
    /** Facts to write even when they changed outside (`sync --resolve <id> --take ours`). */
    force?: readonly SyncedFact[];
}

export type PushResult =
    | {
          ok: true;
          remoteKey: string;
          /** The facts now equal on both sides, as written outside; absent from a connector that does not check. */
          sent?: SentFacts;
          /** Facts left as they are because they changed outside since the last push. */
          changedOutside?: FactChangedOutside[];
          /** The links this connector made and still owns; replaces the pairing's list when present. */
          madeLinks?: MadeLink[];
      }
    | {
          ok: false;
          error: string;
          remoteKey?: string;
          sent?: SentFacts;
          changedOutside?: FactChangedOutside[];
          madeLinks?: MadeLink[];
      };

/** One outside item as a connector reads it. */
export interface RemoteItem {
    remoteKey: string;
    title?: string;
    body?: string;
    type?: ItemType;
    state?: ItemState;
    /** Native status when several local states share one remote representation. */
    status?: string;
    severity?: Severity;
    tags?: string[];
    labels?: string[];
    /** The outside key of its parent: null when it has none outside, absent from a connector that does not read it. */
    parentKey?: string | null;
}

export interface ConnectorContext<S = unknown> {
    settings: S;
    project: string;
    /** The machine part of the label (`machine.prefix` of the config). */
    machinePrefix: string;
    /**
     * Renews the sync's lease during a long push (a connector that waits out a rate limit calls it before each
     * wait); false when the lease is lost, so the connector stops waiting.
     */
    keepAlive?: () => boolean;
}

/** What `ways` reads besides the settings: the capabilities of the host, and whether the vault holds a path. */
export interface WaysContext<S = unknown> extends ConnectorContext<S> {
    has: ReadonlySet<Capability>;
    /** True when the vault holds a secret at this path; it reads no value. */
    saved(path: string): boolean;
}

/** One way a connector reaches its outside system (the tracker: its MCP server, or its HTTP API with a token). */
export interface ConnectorWay {
    id: string;
    label: string;
    detail?: string;
    /** Its settings are there, its secret is saved, and the host has what it needs. */
    ready: boolean;
    inUse: boolean;
    needs: readonly Capability[];
}

/** A connector's setup for a project, each secure reference as `{ type: "secure", saved }`. */
export interface ConnectorShown {
    enabled: boolean;
    status: string;
    ways: ConnectorWay[];
    settings: Record<string, unknown>;
    /** Paired items of the project that wait to be sent; absent while the sync is off. */
    waiting?: number;
}

export interface ConnectorCheck {
    way: string;
    enabled: boolean;
    status: string;
    /** What one read of the outside system answered; absent for a connector with no such read. */
    reached?: string;
}

/** One pairing of an item as its outside system answers it now. */
export interface OutsideFacts {
    connector: string;
    remoteKey: string;
    url?: string;
    fetchedTs: string;
    remote: RemoteItem | null;
    problem?: string;
}

export interface Connector<S = unknown> {
    readonly id: string;
    readonly settings: ZodType<S>;
    /** What the host must have for the connector to run at all (Reminders needs `reminders`). */
    readonly needs: readonly Capability[];
    readonly can: {
        create: boolean;
        pull: boolean;
        labels: boolean;
        comments: boolean;
        parents: boolean;
        links: boolean;
    };
    /** Whether the settings fit, and where the connector's calls go. It reaches nothing outside. */
    status(ctx: ConnectorContext<S>): Promise<{ ok: boolean; detail: string }>;
    /** One read of the outside system, to prove that the settings and the credential reach it. It changes nothing. */
    reach?(ctx: ConnectorContext<S>): Promise<{ ok: boolean; detail: string }>;
    push(intents: readonly PushIntent[], ctx: ConnectorContext<S>): Promise<PushResult[]>;
    /**
     * The outside items of these keys, each parent before its children. With `tree` also every item below them,
     * level by level.
     */
    pull(ask: { remoteKeys: readonly string[]; tree?: boolean }, ctx: ConnectorContext<S>): Promise<RemoteItem[]>;
    /** Compare a decoded remote state against the representation this connector sends. */
    stateMatches?(remote: RemoteItem, local: ItemState): boolean;
    /**
     * The ways to the outside system, when there is more than one. Each way keeps its settings under its own key,
     * and `settings.transport` names the way in use. It reaches nothing outside.
     */
    ways?(ctx: WaysContext<S>): ConnectorWay[];
}

/** `gt/pm/{machine}{project}/{id}`: what a person in the tracker sees, and how a lost pairing is found again. */
export function pairingLabelFor(template: string, values: { machine: string; project: string; id: string }): string {
    return template.replaceAll(/\{(machine|project|id)\}/g, (token) => {
        switch (token) {
            case "{machine}":
                return values.machine;
            case "{project}":
                return values.project;
            default:
                return values.id;
        }
    });
}

export const DEFAULT_LABEL_TEMPLATE = "gt/pm/{machine}{project}/{id}";

const LINK_TOKEN = /\{([A-Za-z][A-Za-z0-9_]*)\}/g;
/** A half of a surrogate pair standing alone: `encodeURIComponent` throws on it, so such a value fills no link. */
const LONE_SURROGATE = /\p{Cs}/u;

/**
 * The web address of one outside item, from the `linkTemplate` of its connector's config: `{key}` is the pairing's
 * key, and any other `{name}` is a text or number value of the connector's own settings (`{project}`,
 * `{workspace}`). Each value is percent-encoded. Null when the pairing has no key yet, when the template names a
 * value the settings lack, or when the result is no http or https address: a reader then shows the key as text.
 */
export function pairingLinkFor(template: string, { key, settings }: { key: string; settings: unknown }): string | null {
    if (key.trim() === "") {
        return null;
    }

    const own = new Map<string, unknown>(
        settings !== null && typeof settings === "object" ? Object.entries(settings) : []
    );
    let missing = false;
    const filled = template.replaceAll(LINK_TOKEN, (_token, name: string) => {
        const value = name === "key" ? key : own.get(name);

        if (
            (typeof value !== "string" && typeof value !== "number") ||
            String(value) === "" ||
            LONE_SURROGATE.test(String(value))
        ) {
            missing = true;
            return "";
        }

        return encodeURIComponent(String(value));
    });

    if (missing || !URL.canParse(filled)) {
        return null;
    }

    const { protocol } = new URL(filled);
    return protocol === "http:" || protocol === "https:" ? filled : null;
}
