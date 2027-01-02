/**
 * Teams: what somebody asks the owner in a chat that he named, and what he promises there. A chat has no field for a task,
 * so a model decides (`ai`), and it reads the text of the named chats only. The lines come from the copy of Teams on
 * this Mac; nothing is sent to Teams, and a reply in the chat ends no item, because "I will look" is a reply too.
 */
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Finding, Integration } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";
import type { TeamsChat, TeamsLine, TeamsReader } from "./reader";

/** A pasted log is no ask, and its first words say what it is. */
const TEXT_MAX = 1_500;
/** So many messages stand beside the first and the last line of a chat in a page. */
const BESIDE = 3;

const settingsSchema = z.strictObject({
    /** all: every line of the named chats. to-me: in a group only the lines that mention the owner. */
    lines: z.enum(["all", "to-me"]).default("all"),
});
type Settings = z.output<typeof settingsSchema>;

interface Raw extends TeamsLine {
    /** The name of the owner in Teams. */
    me: string | null;
    before?: string;
    after?: string;
}

const SYNC = toolCommand("ms-teams", "sync");

const clip = (text: string) => (text.length <= TEXT_MAX ? text : `${text.slice(0, TEXT_MAX - 1)}…`);

/** "Petr to the owner: …", so the model knows whom "you" means. */
function spoken({ who, mine, mentionsMe, chat, text }: TeamsLine, me: string | null): string {
    const owner = me === null ? "the owner" : `the owner ${me}`;
    const from = mine ? owner : (who ?? "somebody");
    const group = `a group of ${chat.people}`;
    const to = chat.direct
        ? mine
            ? chat.name
            : owner
        : mine
          ? group
          : `${group} with ${owner}${mentionsMe ? " (it mentions the owner)" : ""}`;
    return clip(`${from} to ${to}: ${text}`);
}

function linkOf({ chat, id }: TeamsLine): string | null {
    const context = encodeURIComponent('{"contextType":"chat"}');
    return chat.linkable
        ? `https://teams.microsoft.com/l/message/${encodeURIComponent(chat.id)}/${encodeURIComponent(id)}?context=${context}`
        : null;
}

const idOf = ({ chat, id }: TeamsLine) => `${chat.id}/${id}`;

/** With "to-me" no model reads what a group says without a mention of the owner, also not as context. */
const notForHim = ({ chat, mentionsMe }: TeamsLine, lines: Settings["lines"]) =>
    lines === "to-me" && !chat.direct && !mentionsMe;

const TASK = `Each row is a chat message, and "place" is its chat.
mine is true when somebody asks the owner to do a thing, or the owner promises to do a thing, and it is still to do.
mine is false for thanks, news, small talk, a wish, a question that needs only an answer in the chat, a thing that only made sense at that moment ("call me now"), a task of another person, a request to a group that does not name the owner, and a thing that a later message shows as done or as not needed. When in doubt, mine is false.`;

function findIn(raw: Raw | null, { lines }: Settings): Finding<never>[] {
    if (raw === null) {
        return [];
    }

    const { chat, who, mine, text, at, me, before, after } = raw;

    if (notForHim(raw, lines)) {
        return [{ kind: "withheld", id: idOf(raw), why: "another-person" }];
    }

    const name = who ?? (mine ? me : null);
    return [
        {
            kind: "maybe",
            id: idOf(raw),
            text: spoken(raw, me),
            ...(before !== undefined ? { before } : {}),
            ...(after !== undefined ? { after } : {}),
            said: {
                who: name === null ? null : { name, self: mine },
                place: chat.name,
                quote: text,
                link: linkOf(raw),
                remote: null,
                at,
            },
        },
    ];
}

/** The first line of a chat gets what stood before it, and the last one what came after it. */
function withContext(teams: TeamsReader, lines: readonly TeamsLine[], shown: Settings["lines"]): Raw[] {
    const byChat = Map.groupBy(lines, ({ chat }) => chat.id);
    const words = (line: TeamsLine | undefined, side: "before" | "after") => {
        const beside = line === undefined ? [] : teams.beside(line, side, BESIDE);
        return beside
            .filter((one) => !notForHim(one, shown))
            .map((one) => spoken(one, teams.me))
            .join("\n");
    };
    const context = new Map<TeamsLine, Pick<Raw, "before" | "after">>();

    for (const ofChat of byChat.values()) {
        const sorted = ofChat.toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at));
        const [first, last] = [sorted[0], sorted.at(-1)];
        const [before, after] = [words(first, "before"), words(last, "after")];

        if (first !== undefined && before !== "") {
            context.set(first, { before });
        }

        if (last !== undefined && after !== "") {
            context.set(last, { ...context.get(last), after });
        }
    }

    return lines.map((line) => ({ ...line, me: teams.me, ...context.get(line) }));
}

/** The Teams tool loads on the first read only: every `tools work` command imports this file. */
const openHere = async () => (await import("./reader")).openTeams();

/** Only a copy that somebody made once is kept up to date: the first sync installs a Python package. */
async function syncHere(): Promise<void> {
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
    return defineIntegration({
        id: "teams",
        label: "Teams",
        glyph: "chat",
        privacy: "work",
        settings: settingsSchema,
        reads: {
            everyMinutes: 60,
            scopes: "named",
            cursor: z.strictObject({ row: z.number().int().nonnegative() }),
            ai: { by: "account", does: "finds your tasks in the chats that you named", task: TASK },
            refresh,
            async read({ settings, cursor, from, named, limit }) {
                const teams = await open();

                if (teams === null) {
                    return {
                        kind: "blocked",
                        code: "nothing-to-read",
                        reason: "This Mac holds no copy of the Teams chats.",
                        fix: { command: SYNC, sentence: "Copy them from the Teams app on this Mac." },
                    };
                }

                try {
                    // A copy that was made anew counts its rows from the start again.
                    const row = cursor !== null && cursor.row <= teams.lastRow ? cursor.row : 0;
                    const isNamed = ({ name }: TeamsChat) => named.has(name);
                    const chats = teams.chats();
                    // One thing for each chat that nobody named: its name only, so the owner can pick it.
                    const offered = chats
                        .filter((chat) => !isNamed(chat))
                        .map(({ id, name }) => ({
                            id,
                            after: { row },
                            scope: name,
                            at: from.toISOString(),
                            raw: null,
                        }));
                    const lines = teams.lines({ chats: chats.filter(isNamed), row, from, limit });
                    const read = withContext(teams, lines, settings.lines).map((raw) => ({
                        id: idOf(raw),
                        after: { row: raw.row },
                        scope: raw.chat.name,
                        at: raw.at,
                        raw,
                    }));
                    const more = lines.length === limit;
                    const last = lines.at(-1)?.row ?? row;
                    return {
                        kind: "page",
                        things: [...offered, ...read],
                        unreadable: [],
                        end: { row: more ? last : Math.max(last, teams.lastRow) },
                        more,
                    };
                } finally {
                    teams.close();
                }
            },
            find: findIn,
        },
    });
}
