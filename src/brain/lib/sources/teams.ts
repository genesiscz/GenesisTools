import { existsSync } from "node:fs";
import { cacheDbPath } from "@app/ms-teams/lib/paths";
import { TeamsCache } from "@app/ms-teams/lib/store";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatCount } from "@genesiscz/utils/format";
import { heldTerms } from "@genesiscz/utils/text/question-terms";
import type { BrainSource } from "../types";

const PER_WORD = 200;

export const teamsSource: BrainSource = {
    label: "Teams",
    reads: "the copy of your Teams chats on this Mac, as old as the last sync",
    models: false,
    days: null,
    async find({ terms, since, until }) {
        const path = cacheDbPath();

        if (!existsSync(path)) {
            return {
                blocked: "There is no copy of Teams on this Mac.",
                fix: `Make it: ${toolCommand("ms-teams", "sync")}`,
            };
        }

        const cache = new TeamsCache(path, { readonly: true });

        try {
            const titles = new Map<string, string>();
            const titleOf = (id: string) => {
                const title = titles.get(id) ?? (cache.getConversation(id)?.title || "A chat");
                titles.set(id, title);
                return title;
            };
            const rows = new Map(
                terms
                    .flatMap(({ find }) =>
                        cache.searchMessages(find, {
                            prefix: true,
                            limit: PER_WORD,
                            accepts: (row) => heldTerms(`${titleOf(row.conversationId)} ${row.text}`, terms).length > 0,
                            ...(since ? { from: since } : {}),
                            ...(until ? { to: until } : {}),
                        })
                    )
                    .map((row) => [`${row.conversationId} ${row.id}`, row])
            );
            return {
                passages: [...rows.values()].map((row) => {
                    const title = titleOf(row.conversationId);
                    return {
                        title,
                        text: row.text,
                        by: row.fromName,
                        at: new Date(row.originalArrivalTime).toISOString(),
                        project: null,
                        url: null,
                        command: toolCommand("ms-teams", "show", title),
                    };
                }),
                scope: `${formatCount(rows.size, "message")} with one of the words`,
            };
        } finally {
            cache.close();
        }
    },
};
