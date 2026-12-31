import { existsSync } from "node:fs";
import { cacheDbPath } from "@app/ms-teams/lib/paths";
import { TeamsCache } from "@app/ms-teams/lib/store";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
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
            const rows = new Map(
                terms
                    .flatMap(({ stem }) =>
                        cache.searchMessages(stem, {
                            prefix: true,
                            limit: PER_WORD,
                            ...(since ? { from: since } : {}),
                            ...(until ? { to: until } : {}),
                        })
                    )
                    .map((row) => [`${row.conversationId} ${row.id}`, row])
            );
            return {
                passages: [...rows.values()].map((row) => {
                    const title = cache.getConversation(row.conversationId)?.title || "A chat";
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
                scope: `${rows.size} messages with one of the words`,
            };
        } finally {
            cache.close();
        }
    },
};
