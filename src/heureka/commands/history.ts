import { out } from "@genesiscz/utils/logger";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import { type Command, InvalidArgumentError } from "commander";
import pc from "picocolors";
import { productHistories } from "../lib/history";
import type { Verdict } from "../lib/types";
import { czk, withClient } from "./run";

const VERDICT_COLOR: Record<Verdict, (text: string) => string> = {
    good: pc.green,
    typical: pc.yellow,
    high: pc.red,
};

function parseDays(value: string): number {
    const days = Number(value);
    if (!Number.isInteger(days) || days < 1) {
        throw new InvalidArgumentError(`expected a whole number of days, got "${value}"`);
    }

    return days;
}

export function registerHistoryCommand(program: Command): void {
    program
        .command("history")
        .description(
            "Price history of one or more products: now, N days ago, 90-day low and average, all-time low, verdict"
        )
        .argument("<products...>", "Search words or product URLs; quote each multi-word query")
        .option("--ago <days>", "Compare with the price this many days ago (default 60)", parseDays)
        .action(async (inputs: string[], flags: { ago?: number }, command: Command) => {
            const agoDays = flags.ago ?? 60;
            await withClient(command, async (client, json) => {
                const { products, failures, browserFailure } = await productHistories(client, { inputs, agoDays });
                if (failures.length > 0) {
                    // 2 is "no debuggable browser" (README, withClient); a product that merely failed is 1.
                    process.exitCode = browserFailure ? 2 : 1;
                }

                if (json) {
                    out.result({ agoDays, products, failures });
                    return;
                }

                for (const failure of failures) {
                    out.log.error(`${failure.input}: ${failure.error}`);
                }

                if (products.length === 0) {
                    return;
                }

                const table = createBoxTable([
                    "PRODUCT",
                    "NOW",
                    `${agoDays} D AGO`,
                    "90 D MIN",
                    "90 D AVG",
                    "ALL-TIME LOW",
                    "VERDICT",
                ]);
                for (const p of products) {
                    const s = p.stats;
                    table.push([
                        truncateDisplay(p.name ?? p.productSlug, 34),
                        pc.bold(czk(s.now)),
                        czk(s.ago.price),
                        czk(s.min90),
                        czk(s.avg90),
                        s.allTimeLow ? `${czk(s.allTimeLow.price)} (${s.allTimeLow.date})` : "",
                        s.verdict ? VERDICT_COLOR[s.verdict](s.verdict) : "",
                    ]);
                }

                out.println(table.toString());
                for (const p of products) {
                    out.println(pc.dim(`${p.name ?? p.productSlug}: ${p.stats.reason ?? "no verdict"} · ${p.url}`));
                }
            });
        });
}
