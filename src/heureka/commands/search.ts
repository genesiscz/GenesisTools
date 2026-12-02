import { parsePositiveInt } from "@genesiscz/utils/cli";
import { out } from "@genesiscz/utils/logger";
import { createBoxTable, truncateDisplay } from "@genesiscz/utils/table";
import type { Command } from "commander";
import pc from "picocolors";
import { rankByQuery } from "../lib/search";
import { czk, withClient } from "./run";

export function registerSearchCommand(program: Command): void {
    program
        .command("search")
        .description("Search Heureka.cz: products with their price range, shop count and rating, best name match first")
        .argument("<query...>", "Search words")
        .option("--limit <n>", "How many results (default 10)", parsePositiveInt("--limit"))
        .action(async (query: string[], flags: { limit?: number }, command: Command) => {
            const words = query.join(" ");
            await withClient(command, async (client, json) => {
                const results = rankByQuery(words, await client.search(words)).slice(0, flags.limit ?? 10);
                if (json) {
                    out.result(results);
                    return;
                }

                if (results.length === 0) {
                    out.log.warn(`No product for "${words}".`);
                    return;
                }

                const table = createBoxTable(["NAME", "PRICE", "SHOPS", "RATING", "URL"]);
                for (const r of results) {
                    const price =
                        r.priceMin === undefined
                            ? ""
                            : r.priceMax !== undefined && r.priceMax !== r.priceMin
                              ? `${czk(r.priceMin)} – ${czk(r.priceMax)}`
                              : czk(r.priceMin);
                    table.push([
                        truncateDisplay(r.name, 40),
                        pc.bold(price),
                        r.shops === undefined ? "" : String(r.shops),
                        r.ratingPercent === undefined ? "" : `${r.ratingPercent} % (${r.reviews ?? 0})`,
                        pc.dim(r.url),
                    ]);
                }

                out.println(table.toString());
            });
        });
}
