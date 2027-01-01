/**
 * The seam between the actions registry's `work` area and the work tool (work-items P7). The area lives in
 * `src/utils` and cannot import the tool, which owns the session (the caller's identity, the old handoff store, the
 * delivery to a session, the connectors). The tool registers its door when it starts; with none registered, the area's
 * way passes with a reason.
 */
import type { Reply } from "@genesiscz/utils/output/reply";
import { z } from "zod";
import type { WorkMethodName } from "./api";
import type { AdmittedPerson } from "./people/types";
import type { ActorClaims, SecretSlot } from "./remote/routes";

export type { ActorClaims, SecretSlot } from "./remote/routes";

/** Who calls a door. Absent from a call: `{ kind: "here" }`. */
export type Caller =
    /** This process: the CLI, an MCP tool, the REPL. model: a model calls for certain, also when nobody knows its name. */
    | { kind: "here"; model?: true }
    /** The owner at a surface of this Mac: "hub" for the actions service, "web" for the dashboard. */
    | { kind: "surface"; project: string; surface: string }
    /** A person a server entry admitted; only an entry can build it. */
    | { kind: "person"; admitted: AdmittedPerson; project: string; claims: ActorClaims };

/** The per-call options every door takes beside the params. */
export interface WorkDoorCall {
    request?: string;
    dryRun?: boolean;
    ownerSaid?: string;
    /** Why this session does a write that a role rule refuses. */
    override?: string;
    /** Who calls; absent: `{ kind: "here" }`, this process, as for the CLI. */
    caller?: Caller;
    /** "local" or a name of stores.json; it wins over the project's store. CLI flag --store. */
    store?: string;
}

/**
 * The per-call options as the MCP tools and the REPL's `work` global take them, beside a write's own params. The CLI
 * takes them as flags of the same names (`--request-id`, `--dry-run`, `--owner-said`, `--override`).
 */
export const workCallEnvelope = z.object({
    requestId: z.string().optional().describe("a repeat with the same id answers the stored reply and writes nothing"),
    dryRun: z.boolean().optional().describe("answer the changes, write nothing"),
    ownerSaid: z.string().optional().describe("the owner's words when you act on them"),
    override: z
        .string()
        .optional()
        .describe("why this session does a write that a role rule refuses; the journal keeps who did it and why"),
});

/** The door options of the envelope keys in `args`; a key of another type counts as not given. */
export function callOptionsOf(args: Record<string, unknown>): Omit<WorkDoorCall, "caller" | "store"> {
    return {
        ...(typeof args.requestId === "string" ? { request: args.requestId } : {}),
        ...(args.dryRun === true ? { dryRun: true } : {}),
        ...(typeof args.ownerSaid === "string" ? { ownerSaid: args.ownerSaid } : {}),
        ...(typeof args.override === "string" ? { override: args.override } : {}),
    };
}

/** The method's own params: `args` without the envelope keys. */
export function withoutCallOptions(args: Record<string, unknown>): Record<string, unknown> {
    const { requestId: _r, dryRun: _d, ownerSaid: _o, override: _v, ...rest } = args;
    return rest;
}

export interface WorkDoor {
    call(method: WorkMethodName, params: unknown, options?: WorkDoorCall): Promise<Reply<unknown>>;
    /**
     * One secret into the vault of the machine that runs the store. Not a method: a method's params reach logs, the
     * journal and transcripts. A repeat changes nothing. Optional until the doors of P7 to P9 implement it.
     */
    deposit?(
        slot: SecretSlot,
        secret: string,
        options?: Pick<WorkDoorCall, "caller" | "store">
    ): Promise<Reply<{ slot: SecretSlot["kind"]; saved: boolean }>>;
}

let registered: WorkDoor | null = null;

export function registerWorkDoor(door: WorkDoor | null): void {
    registered = door;
}

export function workDoor(): WorkDoor | null {
    return registered;
}
