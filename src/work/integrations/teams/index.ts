/**
 * Teams: what somebody asks the owner in a chat that he named, and what he promises there. A chat has no field for a task,
 * so a model decides (`ai`), and it reads the text of the named chats only. The lines come from the copy of Teams on
 * this Mac; nothing is sent to Teams, and a reply in the chat ends no item, because "I will look" is a reply too.
 */
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { refuseHostEffectInTest } from "@genesiscz/utils/test-process";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Blocked, Integration } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";
import { CHAT_TASK, type ChatLine, chatFindings, chatIds, chatPage } from "../chats";
import type { TeamsChat, TeamsReader } from "./reader";

const settingsSchema = z.strictObject({
    /** all: every line of the named chats. to-me: in a group only the lines that mention the owner. */
    lines: z.enum(["all", "to-me"]).default("all"),
});

const SYNC = toolCommand("ms-teams", "sync");

function linkOf({ chat, id }: ChatLine<TeamsChat>): string | null {
    const context = encodeURIComponent('{"contextType":"chat"}');
    return chat.linkable
        ? `https://teams.microsoft.com/l/message/${encodeURIComponent(chat.id)}/${encodeURIComponent(id)}?context=${context}`
        : null;
}

/** The Teams tool loads on the first read only: every `tools work` command imports this file. */
const openHere = async () => (await import("./reader")).openTeams();

/** Only a copy that somebody made once is kept up to date: the first sync installs a Python package. */
async function syncHere(): Promise<void> {
    refuseHostEffectInTest("the Teams app of this Mac", "Give teamsIntegration a refresh of your own in tests.");
    const { existsSync } = await import("node:fs");
    const { cacheDbPath } = await import("@app/ms-teams/lib/paths");

    if (existsSync(cacheDbPath())) {
        const { ingestIndexedDb } = await import("@app/ms-teams/lib/ingest");
        await ingestIndexedDb();
    }
}

export function teamsIntegration(
    open: () => Promise<TeamsReader | null> = openHere,
    refresh: () => Promise<void> = syncHere
): Integration<"teams"> {
    const opened = async (): Promise<TeamsReader | Blocked> =>
        (await open()) ?? {
            kind: "blocked",
            code: "nothing-to-read",
            reason: "This Mac holds no copy of the Teams chats.",
            fix: { command: SYNC, sentence: "Copy them from the Teams app on this Mac." },
        };

    return defineIntegration({
        id: "teams",
        label: "Teams",
        glyph: "chat",
        privacy: "work",
        settings: settingsSchema,
        reads: {
            everyMinutes: 60,
            scopes: "named",
            cursor: z.strictObject({
                row: z.number().int().nonnegative(),
                mark: z.string().optional(),
                edited: z.number().optional(),
            }),
            ai: { by: "account", does: "finds your tasks in the chats that you named", task: CHAT_TASK },
            refresh,
            idsOf: async (ask) => chatIds(await opened(), ask),
            async read({ settings, cursor, from, named, bound, limit, model }) {
                const teams = await opened();

                if ("kind" in teams) {
                    return teams;
                }

                try {
                    const toMeOnly = settings.lines === "to-me";
                    return chatPage(teams, {
                        cursor,
                        from,
                        named,
                        bound,
                        limit,
                        personal: false,
                        model,
                        toMeOnly,
                    });
                } finally {
                    teams.close();
                }
            },
            find: (raw, { lines }) => chatFindings(raw, { toMeOnly: lines === "to-me", quotes: true, link: linkOf }),
        },
    });
}
