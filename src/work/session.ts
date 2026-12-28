/** Builds the `WorkSession` of one call for a TypeScript door: the store, the caller, the rules and the host's ports. */
import type { Database } from "bun:sqlite";
import { out } from "@genesiscz/utils/logger";
import type { CallOptions, WorkSession } from "@genesiscz/utils/work/handlers";
import type { Actor } from "@genesiscz/utils/work/model/item";
import type { Access } from "@genesiscz/utils/work/people/types";
import { openWorkDb } from "@genesiscz/utils/work/store/db";
// lint-rules-ignore: work reads the question tool's legacy decision log and todos to adopt them; that log has no other owner
import { decisionFiles } from "../question/lib/decisions/paths";
// lint-rules-ignore: the same legacy decision log, read through its own store
import { readLegacySessionTodo } from "../question/lib/decisions/store";
import { actorOf } from "./adapters/actor";
import { hostHere, type StoreHost } from "./hosts";

export interface OpenedSession {
    session: WorkSession;
    /** Pass the journal position before a write to schedule sync for the projects it changed. */
    afterWrite(syncSince?: number): Promise<void>;
    close(): void;
}

export async function openSession(
    call: CallOptions = {},
    options: {
        db?: Database;
        /** The caller as `actorOf` builds it; `access` is absent or null for a caller without people. */
        actor?: { actor: Actor; project: string; access?: Access | null; claimedLineage?: readonly string[] };
        quiet?: boolean;
        /** The machine that runs the store; the host of this home when absent. */
        host?: StoreHost;
    } = {}
): Promise<OpenedSession> {
    const host = options.host ?? hostHere();
    const { actor, project, access, claimedLineage } = options.actor ?? actorOf({ kind: "here" });
    const db = options.db ?? openWorkDb();
    try {
        const loadRules = host.ruleLoader({ project, repoRoot: actor.repoRoot });
        const loaded = await loadRules({ project });

        if (!options.quiet) {
            for (const problem of loaded.problems) {
                out.printlnErr(`${problem.severity}: ${problem.code}: ${problem.message}`);
            }
        }

        const ports = host.ports(db, loadRules);
        const session: WorkSession = {
            ctx: {
                db,
                actor,
                project,
                rules: loaded.rules,
                loadRules,
                ports,
                ...(claimedLineage === undefined ? {} : { claimedLineage }),
            },
            call,
            loadRules,
            ...(host.facts.has.has("legacy")
                ? { legacySessionTodo: (ref: string) => readLegacySessionTodo(decisionFiles().file, ref) }
                : {}),
            alive:
                ports.delivery.liveness?.() ??
                (async (sessionId, harness) => (await ports.delivery.place(sessionId, harness))?.live ?? null),
            context: (network) => host.context({ actor, db, network }),
            host: host.facts,
            access: access ?? null,
        };
        return {
            session,
            afterWrite: (syncSince) => host.afterWrite({ db, loadRules, syncSince }),
            close: () => {
                if (options.db === undefined) {
                    db.close();
                }
            },
        };
    } catch (error) {
        if (options.db === undefined) {
            db.close();
        }

        throw error;
    }
}
