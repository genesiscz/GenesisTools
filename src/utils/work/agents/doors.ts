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
    start(ask: AgentAsk): Promise<{ name: string | null; error: string | null }>;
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

    if (item.state === "spotted" || !isOpenState(item.state)) {
        const hint =
            item.state === "spotted" ? `Accept it first: ${workItemCommand("accept", item.id)}` : "Reopen it first.";
        return refuse("NOT_OPEN", `${item.id} is ${item.state}. ${hint}`, "ref");
    }

    const last = startsOf(ctx.db, item.id).find(({ error }) => error === null);
    const running = last !== undefined && Date.parse(now) - Date.parse(last.ts) < AGAIN_MS;

    if (!p.again && (running || item.state === "active")) {
        const why = running ? `${last.agent} started on it at ${last.ts}` : "somebody works on it";
        return refuse("ALREADY_STARTED", `${item.id}: ${why}. Start one more with --again.`, "ref");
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

    // The row comes first, so a second call while the first one starts finds it.
    const row = ctx.db.run("INSERT INTO agent_starts (item, agent, account, folder, ts) VALUES (?, ?, ?, ?, ?)", [
        item.id,
        choice.id,
        account.name,
        folder,
        now,
    ]).lastInsertRowid;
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
        .catch((error: unknown) => ({ name: null, error: error instanceof Error ? error.message : String(error) }));
    ctx.db.run("UPDATE agent_starts SET name = ?, error = ? WHERE id = ?", [answer.name, answer.error, row]);
    return answer.error === null
        ? okReply(verb, { dryRun, brief, start: { ...start, ...answer } })
        : refuse("NOT_STARTED", `${choice.id} did not start: ${answer.error}`);
}
