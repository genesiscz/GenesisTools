import { getAgentRuntimeContext } from "@genesiscz/utils/agent/runtime";
import {
    confirmOrder,
    endOrders,
    issueOrder,
    noticeLine,
    type OrderIssuer,
} from "@genesiscz/utils/agents/orders/issue";
import {
    DEFAULT_ORDER_DAYS,
    ORDER_SCOPES,
    type OrderScope,
    type OrderScopeName,
    type OrderWords,
    orderDate,
    orderEnd,
    type StandingOrder,
    scopeWords,
} from "@genesiscz/utils/agents/orders/orders";
import { readOrders } from "@genesiscz/utils/agents/orders/store";
import { findUserWords } from "@genesiscz/utils/agents/orders/words";
import { outputAgentInstructions } from "@genesiscz/utils/ai/agent-instructions";
import { resolveTranscript } from "@genesiscz/utils/ai/transcripts/resolve";
import { pickEnumFlag } from "@genesiscz/utils/cli/enum-flag";
import { agentHere } from "@genesiscz/utils/cli/person";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { mainCheckoutOf } from "@genesiscz/utils/git/repo-root";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { Command } from "commander";

const TOOL = "tools claude";

/** The words an agent quotes, looked up in the user's own messages of the agent's session. Throws when they are not there. */
async function provenWords(quote: string, sessionId: string | null, after?: string): Promise<OrderWords> {
    if (!sessionId) {
        throw new Error("--quote needs the session the words were written in, and this process has none.");
    }

    const { provider, filePath } = await resolveTranscript(sessionId);
    const found = await findUserWords({ kind: provider, transcriptPath: filePath, quote, after });

    if (!found) {
        throw new Error(
            `These words are in no message that the user wrote in this session${after ? " after the proposal" : ""}: "${quote}". Copy them exactly.`
        );
    }

    return { quote, sessionId, ...found };
}

function scopeFor(name: OrderScopeName, sessionId: string | null): OrderScope {
    if (name === "everywhere") {
        return { kind: "everywhere" };
    }

    if (name === "session") {
        if (!sessionId) {
            throw new Error("There is no agent session here. Use --for project or --for everywhere.");
        }

        return { kind: "session", sessionId };
    }

    const root = mainCheckoutOf(process.cwd());

    if (!root) {
        throw new Error("This folder is in no repository, so --for project has nothing to name.");
    }

    return { kind: "project", root };
}

function printOrder(order: StandingOrder): void {
    const over = order.state !== "ended" && Date.parse(order.until) <= Date.now();
    const state = over ? "expired" : order.state === "active" ? "in force" : order.state;
    out.println(`${order.id}  ${state}, until ${orderDate(order.until)}, for ${scopeWords(order.scope)}`);
    out.println(`    ${order.text}`);
}

/** Tells an agent what to put in its reply; a person reads the same line without the block. */
function announce(order: StandingOrder, byAgent: boolean): void {
    const undo = toolCommand("claude orders end", order.id);

    if (!byAgent) {
        out.println(noticeLine(order));
        out.println(`Undo: ${undo}`);
        return;
    }

    outputAgentInstructions({
        severity: "warning",
        stop: false,
        text: [
            "Put this line in your reply, as it stands, on a line of its own:",
            `${noticeLine(order)} Undo: \`${undo}\``,
            "Do not message other agents about it. Each session reads it at its next prompt, start or compaction, and a subagent when it starts.",
        ].join("\n"),
    });
}

export function registerOrdersCommand(program: Command): void {
    const orders = program
        .command("orders")
        .description("Standing orders of the user that agents follow until a date; the hooks deliver them");

    orders
        .command("list", { isDefault: true })
        .description("The orders in force and the proposals")
        .option("--all", "also the ones that ended")
        .option("--json", "print JSON")
        .action((options: { all?: boolean; json?: boolean }) => {
            const now = Date.now();
            const rows = readOrders().filter(
                (order) => options.all || (order.state !== "ended" && Date.parse(order.until) > now)
            );

            if (options.json) {
                out.result(SafeJSON.stringify(rows, null, 2));
                return;
            }

            if (rows.length === 0) {
                out.println("No standing order is in force.");
                return;
            }

            rows.forEach(printOrder);
        });

    orders
        .command("add <order...>")
        .description("Give an order; an agent needs the user's own words for it (--quote), else it is a proposal")
        .option("--for [scope]", `who follows it: ${ORDER_SCOPES.join(", ")}`)
        .option("--until <when>", "7d, 12h, 2w, today, tomorrow, friday or a date", `${DEFAULT_ORDER_DAYS}d`)
        .option("--quote <words>", "the user's exact words, looked up in their messages of this session")
        .option("--propose", "store it as a proposal, which reaches nobody before the user confirms it")
        .action(
            async (
                order: string[],
                options: { for?: string | boolean; until: string; quote?: string; propose?: boolean }
            ) => {
                const { sessionId } = getAgentRuntimeContext();
                const byAgent = agentHere() !== null;
                const picked = await pickEnumFlag({
                    tool: TOOL,
                    subcommand: ["orders", "add"],
                    flag: "--for",
                    given: options.for,
                    values: ORDER_SCOPES,
                    fallback: byAgent ? "session" : "project",
                });

                if (picked === null) {
                    return;
                }

                const now = new Date();
                const issuer: OrderIssuer = byAgent
                    ? { kind: "agent", words: options.quote ? await provenWords(options.quote, sessionId) : null }
                    : { kind: "person" };
                const issued = await issueOrder({
                    text: order.join(" "),
                    scope: scopeFor(picked, sessionId),
                    until: orderEnd(options.until, now),
                    issuer,
                    propose: options.propose === true,
                    now,
                });

                if (issued.reach === "active") {
                    announce(issued.order, byAgent);
                    return;
                }

                out.println(`Proposed, and sent to nobody: ${issued.why}.`);
                printOrder(issued.order);

                if (byAgent) {
                    outputAgentInstructions({
                        severity: "warning",
                        stop: false,
                        text: `Ask the user in your reply whether agents should follow it, and name who and until when. After their yes: ${toolCommand("claude orders confirm", issued.order.id, "--quote", "<their exact words>")}`,
                    });
                }
            }
        );

    orders
        .command("confirm <id>")
        .description("Put a proposal in force; an agent needs the user's yes to it (--quote)")
        .option("--quote <words>", "the user's exact words, written after the proposal")
        .action(async (id: string, options: { quote?: string }) => {
            const byAgent = agentHere() !== null;
            const proposal = readOrders().find((order) => order.id === id && order.state === "proposed");

            if (!proposal) {
                throw new Error(`No proposal has the id ${id}. ${toolCommand("claude orders")} lists them.`);
            }

            if (byAgent && !options.quote) {
                throw new Error("Only the user can confirm it. Ask them, then pass their exact words with --quote.");
            }

            const words =
                byAgent && options.quote
                    ? await provenWords(
                          options.quote,
                          getAgentRuntimeContext().sessionId,
                          proposal.termsAt ?? proposal.createdAt
                      )
                    : null;
            const order = await confirmOrder(id, words, new Date());

            if (!order) {
                throw new Error(`${id} is no longer a proposal.`);
            }

            announce(order, byAgent);
        });

    orders
        .command("end <ids...>")
        .alias("rm")
        .description("End orders now")
        .action(async (ids: string[]) => {
            const ended = await endOrders(ids, new Date());
            const missing = ids.filter((id) => !ended.some((order) => order.id === id));

            for (const order of ended) {
                out.println(`Ended: ${order.text}`);
            }

            if (missing.length > 0) {
                throw new Error(`No open order has the id ${missing.join(", ")}.`);
            }
        });
}
