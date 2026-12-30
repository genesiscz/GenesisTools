import { providerAliasOf } from "@genesiscz/utils/ai/providers/aliases";
import {
    type CallsCosts,
    queryCalls,
    type UsageCallsData,
    type UsageCallsOptions,
} from "@genesiscz/utils/ai/usage/calls";
import { addReservedHarnessOption, addWindowOptions, type UsageEnvelope } from "@genesiscz/utils/ai/usage/contract";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable, renderCliHeader, truncateDisplay } from "@genesiscz/utils/table";
import type { Command } from "commander";
import pc from "picocolors";
import { emit, guarded, printWarnings } from "./limits";

function cost(costs: CallsCosts, usd: number, unpriced: number, calls: number): string {
    if (unpriced === calls) {
        return pc.dim("no known price");
    }

    const amount = `$${usd.toFixed(2)}${unpriced > 0 ? ` (${unpriced} without a price)` : ""}`;

    if (costs === "money") {
        return amount;
    }

    return costs === "plan" ? `in your plan, ${amount} at list price` : `${amount} at list price`;
}

function renderCalls(envelope: UsageEnvelope<UsageCallsData>): void {
    const { rows, runs, total } = envelope.data;
    renderCliHeader(
        "AI calls of the tools",
        `${envelope.window?.label ?? ""} · ${total.calls} calls · ${total.tokens.toLocaleString("en-US")} tokens`
    );
    const table = createBoxTable(["TOOL", "WORK", "ACCOUNT", "TOKENS", "COST", "RUNS", "LAST"]);

    for (const row of rows) {
        table.push([
            row.tool,
            row.use ?? pc.dim("not said"),
            `${providerAliasOf(row.provider)}/${row.accountName}`,
            row.tokens.toLocaleString("en-US"),
            cost(row.costs, row.costUsd, row.unpriced, row.calls),
            String(row.runs),
            new Date(row.lastAt).toLocaleString(),
        ]);
    }

    out.println(table.toString());

    for (const run of runs) {
        out.println(
            `${new Date(run.at).toLocaleString()}  ${run.tool} ${run.use}  ${run.tokens.toLocaleString("en-US")} tokens  ${run.accountNames.join(", ")}  ${truncateDisplay(run.about, 80)}`
        );
    }

    printWarnings(envelope.warnings);
}

/** `tools ai usage calls`: which tool used which account for what; `--json` prints `usage.calls@1`. */
export function registerAiUsageCallsCommand(usage: Command): void {
    const calls = addWindowOptions(
        usage
            .command("calls")
            .description("AI calls of the GenesisTools tools: tool, work, account, tokens; --json prints usage.calls@1")
            .option("--tool <names...>", "Only these tools, such as clips")
            .option("--account <list...>", "Accounts: id, name, provider/name or a unique part of a name")
            .option("--runs <n>", "At most this many runs, newest first (default 20)")
            .option("--runs-per-tool", "--runs counts for each tool on its own")
            .option("--json", "Print the JSON envelope"),
        { since: "7d" }
    );

    addReservedHarnessOption(calls).action(async (_opts: UsageCallsOptions, command: Command) => {
        await guarded(["calls"], async () => {
            const opts = command.optsWithGlobals<UsageCallsOptions>();
            await emit(await queryCalls(opts), opts.json, renderCalls);
        });
    });
}
