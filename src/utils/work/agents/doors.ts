/** "Do it with an agent": which agents can start on an item, and the start of one in the checkout of the item's project. */

import type { Database } from "bun:sqlite";
import { workItemCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { errorDiagnostic, failReply, okReply, type Reply } from "@genesiscz/utils/output/reply";
import type { Item } from "../model/item";
import { isOpenState } from "../model/vocab";
import type { WorkContext } from "../service";
import { sqlView } from "../store/view";
import { briefOf } from "./brief";
import type { AgentChoice, AgentStart, AgentsResult, StartAgentResult } from "./shapes";

export interface AgentPort {
    /** Every harness with its accounts, the best first, from what the usage poller wrote. */
    choices(): Promise<AgentChoice[]>;
    /** The checkout of a project on this Mac: by its name, or the main checkout of a path that an item was made in. */
    folder(ask: { project: string; madeIn: string | null }): Promise<string | null>;
    /** `launched: false` says that the launcher was never called, so no session can exist. */
    start(ask: AgentAsk): Promise<{ name: string | null; error: string | null; launched?: false }>;
    /** Whether the owner's own notes (`tools brain`) say anything to an agent. */
    ownerNotes(): Promise<boolean>;
}

export interface AgentAsk {
    agent: string;
    account: string;
    folder: string;
    name: string;
    prompt: string;
    model?: string;
}

interface Ask {
    ctx: WorkContext;
    dryRun: boolean;
}

/** A second start on the same item within this time is a second click, not a wish. */
const AGAIN_MS = 10 * 60_000;

function asked(
    verb: string,
    ref: string,
    ctx: WorkContext
): { port: AgentPort; item: Item } | { refused: Reply<never> } {
    const port = ctx.ports.agents;

    if (port === undefined) {
        const message = "This door starts no agents. Run it on the Mac where they work.";
        return { refused: failReply(verb, [errorDiagnostic("AGENTS_MISSING", message)]) };
    }

    const item = sqlView(ctx.db).resolve(ref)?.item;
    return item === undefined
        ? { refused: failReply(verb, [errorDiagnostic("NOT_FOUND", `No item ${ref}.`, "ref")]) }
        : { port, item };
}

const folderOf = (port: AgentPort, { project, createdBy }: Item) =>
    port.folder({ project, madeIn: createdBy.project === project ? createdBy.repoRoot : null });

function startsOf(db: Database, item: string): AgentStart[] {
    return db
        .query<AgentStart, [string]>(
            "SELECT item, agent, account, folder, name, error, ts FROM agent_starts WHERE item = ? ORDER BY id DESC LIMIT 5"
        )
        .all(item);
}

/** The newest start that may have made a session: a launcher that ended with an error can leave one behind. */
function lastLaunch(db: Database, item: string): AgentStart | null {
    return db
        .query<AgentStart, [string]>(
            "SELECT item, agent, account, folder, name, error, ts FROM agent_starts WHERE item = ? AND launched = 1 ORDER BY id DESC LIMIT 1"
        )
        .get(item);
}

/** Why one more start needs the owner's word; null when it does not. */
function startedAlready(db: Database, { id, state }: Item, now: string): string | null {
    const last = lastLaunch(db, id);

    if (last !== null && Date.parse(now) - Date.parse(last.ts) < AGAIN_MS) {
        return last.error === null
            ? `${last.agent} started on it at ${last.ts}`
            : `the start of ${last.agent} at ${last.ts} ended with an error, and its session may run`;
    }

    return state === "active" ? "somebody works on it" : null;
}

export async function agents({ ref }: { ref: string }, { ctx }: Ask): Promise<Reply<AgentsResult>> {
    const ask = asked("agents", ref, ctx);

    if ("refused" in ask) {
        return ask.refused;
    }

    const { port, item } = ask;
    return okReply("agents", {
        item: item.id,
        folder: await folderOf(port, item),
        agents: await port.choices(),
        brief: briefOf(item, { ownerNotes: await port.ownerNotes() }),
        starts: startsOf(ctx.db, item.id),
    });
}

export interface StartAsk {
    ref: string;
    agent?: string;
    account?: string;
    model?: string;
    note?: string;
    folder?: string;
    again?: boolean;
}

export async function startAgent(p: StartAsk, { ctx, dryRun }: Ask): Promise<Reply<StartAgentResult>> {
    const verb = "startAgent";
    const ask = asked(verb, p.ref, ctx);

    if ("refused" in ask) {
        return ask.refused;
    }

    const { port, item } = ask;
    const now = ctx.now?.() ?? new Date().toISOString();
    const refuse = (code: string, message: string, param?: string) =>
        failReply(verb, [errorDiagnostic(code, message, param)]);

    if (ctx.actor.kind === "agent" && !dryRun && !ctx.ownerSaid?.trim()) {
        return refuse(
            "OWNER_ONLY",
            'A session costs budget, so only the owner starts one. Ask him, then repeat with --owner-said "<his words>" (MCP: ownerSaid).'
        );
    }

    const notOpen = ({ id, state }: Item) => {
        if (state !== "spotted" && isOpenState(state)) {
            return null;
        }

        const hint = state === "spotted" ? `Accept it first: ${workItemCommand("accept", id)}` : "Reopen it first.";
        return refuse("NOT_OPEN", `${id} is ${state}. ${hint}`, "ref");
    };
    const closed = notOpen(item);

    if (closed !== null) {
        return closed;
    }

    const refuseAgain = (why: string) =>
        refuse("ALREADY_STARTED", `${item.id}: ${why}. Start one more with --again.`, "ref");
    const before = p.again ? null : startedAlready(ctx.db, item, now);

    if (before !== null) {
        return refuseAgain(before);
    }

    const choices = await port.choices();
    const choice =
        p.agent === undefined
            ? (choices.find(({ accounts }) => accounts.some(({ ready }) => ready)) ?? choices[0])
            : choices.find(({ id }) => id === p.agent);

    if (choice === undefined) {
        return refuse(
            "NO_AGENT",
            `No agent ${p.agent ?? ""}. Here are: ${choices.map(({ id }) => id).join(", ")}.`,
            "agent"
        );
    }

    const account =
        p.account === undefined
            ? choice.accounts.find(({ ready }) => ready)
            : choice.accounts.find(({ name }) => name === p.account);

    if (account === undefined) {
        const known = choice.accounts.map(({ name, why }) => `${name} (${why})`).join(", ") || "none";
        return refuse(
            "NO_ACCOUNT",
            `No account of ${choice.id} ${p.account === undefined ? "has budget now" : `is named ${p.account}`}: ${known}.`,
            "account"
        );
    }

    const folder = p.folder ?? (await folderOf(port, item));

    if (folder === null) {
        return refuse("NO_FOLDER", `No checkout of ${item.project} on this Mac. Name one with --folder.`, "folder");
    }

    const brief = briefOf(item, { note: p.note, ownerNotes: await port.ownerNotes() });
    const start: AgentStart = {
        item: item.id,
        agent: choice.id,
        account: account.name,
        folder,
        name: null,
        error: null,
        ts: now,
    };

    if (dryRun) {
        return okReply(verb, { dryRun, brief, start }, { dryRun });
    }

    // The item and its starts can have changed while this call waited, so the looks and the row are one write. The row
    // comes before the launch, so the next call finds it.
    const claim = ctx.db
        .transaction((): { refused: Reply<never> } | { row: number | bigint } => {
            const fresh = asked(verb, p.ref, ctx);

            if ("refused" in fresh) {
                return fresh;
            }

            const closedNow = notOpen(fresh.item);

            if (closedNow !== null) {
                return { refused: closedNow };
            }

            const why = p.again ? null : startedAlready(ctx.db, fresh.item, now);

            if (why !== null) {
                return { refused: refuseAgain(why) };
            }

            const { lastInsertRowid } = ctx.db.run(
                "INSERT INTO agent_starts (item, agent, account, folder, ts) VALUES (?, ?, ?, ?, ?)",
                [item.id, choice.id, account.name, folder, now]
            );
            return { row: lastInsertRowid };
        })
        .immediate();

    if ("refused" in claim) {
        return claim.refused;
    }

    const answer = await port
        .start({
            agent: choice.id,
            account: account.name,
            folder,
            // An outside title is somebody else's words, and a session name reaches the agent.
            name: item.fields.origin === undefined ? `${item.id} ${item.title}`.slice(0, 80) : item.id,
            prompt: brief,
            ...(p.model !== undefined ? { model: p.model } : {}),
        })
        .catch((error: unknown) => ({
            name: null,
            error: error instanceof Error ? error.message : String(error),
            launched: undefined,
        }));
    ctx.db.run("UPDATE agent_starts SET name = ?, error = ?, launched = ? WHERE id = ?", [
        answer.name,
        answer.error,
        answer.launched === false ? 0 : 1,
        claim.row,
    ]);
    return answer.error === null
        ? okReply(verb, { dryRun, brief, start: { ...start, name: answer.name } })
        : refuse("NOT_STARTED", `${choice.id} did not start: ${answer.error}`);
}
