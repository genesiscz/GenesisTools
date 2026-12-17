/**
 * What the work package needs from tool code. `src/work/adapters/` implements these; the package imports no `@app/*`.
 */
import type { Database } from "bun:sqlite";
import type { SyncDeps } from "./connectors/sync";
import type { RemoteItem } from "./connectors/types";
import type { Capability } from "./hosting/needs";
import type { WorkerStamp } from "./model/item";
import type { Access, Person, PersonId } from "./people/types";

export interface DeliveryReceipt {
    outcome: "delivered" | "queued" | "nobody-alive" | "unknown";
    to: WorkerStamp | null;
    route?: string;
    target?: string;
    at: string;
}

export interface SessionPlace {
    label: string;
    live: boolean | null;
    wake?: string;
}

export interface SessionDelivery {
    deliver(input: { sessionId: string; harness: string; text: string; key: string }): Promise<DeliveryReceipt>;
    place(sessionId: string, harness?: string): Promise<SessionPlace | null>;
}

/** One write into the old handoff log, while it is the writer of handoff ticks, claims and text (shadow mode). */
export type LegacyAction =
    | { action: "check_task"; handoff: string; taskId: string; proof: { answer: string; commitIds?: string[] } }
    | { action: "uncheck_task"; handoff: string; taskId: string }
    | { action: "deny_task"; handoff: string; taskId: string; reason: string }
    | { action: "undeny_task"; handoff: string; taskId: string }
    | { action: "modify_task"; handoff: string; taskId: string; text?: string; acceptanceCriteria?: string }
    | { action: "comment"; handoff: string; text: string }
    | { action: "claim"; handoff: string }
    | { action: "unclaim"; handoff: string }
    | {
          action: "add_tasks";
          handoff: string;
          tasks: { text: string; acceptanceCriteria?: string; item?: string }[];
          /** The owner adds them: the old store wants the poster's credential, which the owner may use. */
          asOwner?: boolean;
      }
    | {
          action: "post";
          title: string;
          description?: string;
          project?: string;
          target?: { agent?: string; sessionId?: string };
          tasks: { text: string; acceptanceCriteria?: string; item?: string }[];
      };

export interface LegacyWriteResult {
    ok: boolean;
    error?: string;
    /** The id of a posted handoff. */
    handoff?: string;
    /** The task ids the old store assigned, in input order. */
    taskIds?: string[];
}

export interface LegacyHandoffs {
    /** Repeating an operation ID returns the existing successful effect when it already committed. */
    write(action: LegacyAction, operationId?: string): Promise<LegacyWriteResult>;
    /** What the old store would answer to these actions, in order, without writing; one result per action. */
    check(actions: LegacyAction[]): Promise<LegacyWriteResult[]>;
    /** When both models share a database, fold on the caller's write connection. */
    atomic?(db: Database): { write(action: LegacyAction): LegacyWriteResult; flush(): void } | undefined;
}

/** Who else belongs to the caller: the sessions whose live claims a spotted item may pair with. */
export interface LineageResolver {
    /** Session ids of the caller's lead (a T3 parent thread's session, for one). Empty when none is known. */
    leadSessions(input: { sessionId: string | null; parentThreadId: string | null }): Promise<string[]>;
}

/**
 * The connector table and its project rule loader. The tool side owns the table (a new
 * connector is one folder there); the library runs the pairings, the push and the pull through it.
 */
export interface ConnectorPort {
    syncDeps(): SyncDeps;
    /** The connector's settings for a project, each secure reference as `{ type: "secure", saved }`. */
    show?(ask: ConnectorAsk): Promise<ConnectorShown>;
    /** One read of the outside system, on the machine that runs the store. Writes nothing. */
    check?(ask: ConnectorAsk): Promise<ConnectorCheck>;
    /** Switches the way or turns the connector on or off; a PortRefusal NO_TOKEN when the API way has no saved token. */
    use?(ask: ConnectorAsk & { way?: string; enabled?: boolean }): Promise<ConnectorShown>;
    /** One read of each pairing of an item in its outside system. Writes nothing. */
    outside?(ref: string): Promise<OutsideFacts[]>;
}

export interface ConnectorAsk {
    connector: string;
    project: string;
}

/** One way a connector reaches its outside system (the tracker: its MCP server, or its HTTP API with a token). */
export interface ConnectorWay {
    id: string;
    label: string;
    detail?: string;
    ready: boolean;
    inUse: boolean;
    needs: readonly Capability[];
}

export interface ConnectorShown {
    enabled: boolean;
    status: string;
    ways: ConnectorWay[];
    settings: Record<string, unknown>;
}

export interface ConnectorCheck {
    way: string;
    enabled: boolean;
    status: string;
    /** What one read of the outside system answered; absent for a connector with no such read. */
    reached?: string;
}

export interface OutsideFacts {
    connector: string;
    remoteKey: string;
    url?: string;
    fetchedTs: string;
    remote: RemoteItem | null;
    problem?: string;
}

/** The people of a store. Only a host with people has one; a revoke also ends every device of the person. */
export interface PeoplePort {
    list(): Person[];
    add(input: { handle: string; name: string; access: Access }): Person;
    set(
        id: PersonId,
        patch: { name?: string; access?: Access; revoked?: boolean }
    ): Promise<Person | { refused: "LAST_ADMIN" } | null>;
}

/** A port's refusal: the handler answers it as a failed reply with this code, never as a crash. */
export class PortRefusal extends Error {
    readonly code: string;
    readonly field?: string;

    constructor(input: { code: string; message: string; field?: string }) {
        super(input.message);
        this.name = "PortRefusal";
        this.code = input.code;
        this.field = input.field;
    }
}
