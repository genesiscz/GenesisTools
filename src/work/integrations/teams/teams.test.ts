/** Teams over a real copy with invented chats. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { TeamsCache } from "@app/ms-teams/lib/store";
import { makeTempDir } from "@genesiscz/utils/paths";
import type { JudgeLine, JudgeLines } from "@genesiscz/utils/work/integrations/judge";
import type { IntegrationConfig } from "@genesiscz/utils/work/integrations/shapes";
import type { RunTally } from "@genesiscz/utils/work/integrations/types";
import { namedIds } from "../chats.testing";
import { teamsIntegration } from "./index";
import { openTeams } from "./reader";

const NOW = new Date("2026-12-31T12:00:00.000Z");
const ME = "8:orgid:me";
const PETRA = "19:petra_me@unq.gbl.spaces";
const RELEASE = "19:release@thread.v2";
const CHANNEL = "19:general@thread.tacv2";

const day = (n: number, minute = 0) => Date.UTC(2026, 11, n, 9, minute);

interface Said {
    id: string;
    chat: string;
    from: string;
    text: string;
    time: number;
    /** A higher one is a later edit. */
    version?: number;
    mentions?: string[];
    type?: string;
    deleted?: boolean;
}

const NAMES: Record<string, string> = { [ME]: "Jan Novák", "8:orgid:petra": "Petra Malá", "8:orgid:eva": "Eva Černá" };

let path: string;
let cache: TeamsCache;
let asked: JudgeLine[][];

const chat = (id: string, type: string, title: string, members: number, last: number) => ({
    id,
    type,
    chatTitle: { shortTitle: title },
    threadProperties: {},
    members: Array.from({ length: members }, (_, n) => ({ id: `8:orgid:m${n}` })),
    lastMessageTimeUtc: last,
});

function store(chats: ReturnType<typeof chat>[], said: Said[]): void {
    const chains = Map.groupBy(said, (one) => one.chat);
    cache.ingestDump(
        {
            conversations: chats,
            profiles: Object.entries(NAMES).map(([mri, displayName]) => ({ mri, displayName, email: null })),
            replychains: [...chains].map(([conversationId, lines]) => ({
                conversationId,
                messageMap: Object.fromEntries(
                    lines.map(
                        ({ id, from, text, time, version = time, mentions = [], type = "Text", deleted = false }) => [
                            id,
                            {
                                id,
                                conversationId,
                                originalArrivalTime: time,
                                creator: from,
                                fromUserId: from,
                                imDisplayName: NAMES[from],
                                isSentByCurrentUser: from === ME,
                                messageType: type,
                                content: text,
                                version,
                                properties: {
                                    mentions: mentions.map((mri) => ({ mri, displayName: NAMES[mri] })),
                                    ...(deleted ? { deletetime: time + 1 } : {}),
                                },
                            },
                        ]
                    )
                ),
            })),
            calls: [],
            activity: [],
        },
        { force: true }
    );
}

const config = (scopes: string[], settings: Record<string, unknown> = {}): IntegrationConfig => {
    const from = "2026-12-17";
    const places = Object.fromEntries(scopes.map((scope) => [scope, { project: "Shop", from }]));
    const ai = { callsPerDay: 40, about: "", notes: true };
    return { enabled: true, project: "Home", from, scopes: places, settings, ai, approvals: {} };
};

/** Calls each line that has "please" in it a task. */
const judge: JudgeLines = async (lines) => {
    asked.push([...lines]);
    return {
        ok: true,
        verdicts: lines.map(({ text }) => ({
            mine: text.includes("please"),
            title: text.split(": ")[1] ?? null,
            due: null,
            urgent: false,
            reply: false,
            waits: false,
        })),
    };
};

async function page(setup: IntegrationConfig, cursor: unknown = null, limit = 25, bound?: ReadonlyMap<string, string>) {
    const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
    const teams = teamsIntegration(() => openTeams(NOW, path));
    const signal = AbortSignal.timeout(5000);
    const input = {
        config: setup,
        cursor,
        since: null,
        limit,
        looking: false,
        signal,
        tally,
        judge,
        outcomes: new Map(),
        bound: bound ?? (await namedIds(teams, setup.scopes)),
    };
    const got = await teams.reads?.page(input, () => true);

    if (got?.kind !== "page") {
        throw new Error(`blocked: ${got?.reason}`);
    }

    return { ...got, tally };
}

beforeEach(() => {
    path = join(makeTempDir("teams-source"), "cache.db");
    cache = new TeamsCache(path);
    asked = [];
    store(
        [
            chat(PETRA, "Chat", "Petra Malá", 2, day(18, 5)),
            chat(RELEASE, "Chat", "Shop release", 8, day(18, 9)),
            chat("19:old@thread.v2", "Chat", "Old times", 3, Date.UTC(2026, 5, 1)),
        ],
        [
            { id: "1", chat: PETRA, from: "8:orgid:petra", text: "hello", time: day(16) },
            { id: "2", chat: PETRA, from: "8:orgid:petra", text: "look at the login, please", time: day(18, 1) },
            { id: "3", chat: PETRA, from: ME, text: "sure", time: day(18, 5) },
            { id: "4", chat: RELEASE, from: "8:orgid:eva", text: "deploy at two", time: day(18, 2) },
            {
                id: "5",
                chat: RELEASE,
                from: "8:orgid:eva",
                text: "approve it, please",
                time: day(18, 9),
                mentions: [ME],
            },
            { id: "gone", chat: PETRA, from: "8:orgid:petra", text: "no, please", time: day(18, 3), deleted: true },
            { id: "6", chat: RELEASE, from: ME, text: "", time: day(18, 8), type: "ThreadActivity/AddMember" },
        ]
    );
});

afterEach(() => cache.close());

describe("the chats that nobody named", () => {
    test("are offered by name, and no word of them is read; one that is silent for months is not offered", async () => {
        const { tally, entries } = await page(config([]));
        expect([...tally.unnamed].sort()).toEqual(["Petra Malá", "Shop release"]);
        expect(entries).toEqual([]);
        expect(asked).toEqual([]);
    });

    test("two chats with one name are two names, so a yes for one never opens the other", async () => {
        store(
            [chat("19:second@thread.v2", "Chat", "Shop release", 3, day(19))],
            [{ id: "9", chat: "19:second@thread.v2", from: "8:orgid:eva", text: "secret, please", time: day(19) }]
        );
        const before = await page(config(["Shop release"]));
        expect(asked).toEqual([]);
        const names = [...before.tally.unnamed].filter((name) => name.startsWith("Shop release"));
        expect(names).toHaveLength(2);
        expect(new Set(names).size).toBe(2);
        expect(names).not.toContain("Shop release");
    });
});

test("a chat that is called like the marked name of another one shares no name with it", async () => {
    const mark = new Bun.CryptoHasher("sha256").update(RELEASE).digest("hex").slice(0, 6);
    const taken = `Shop release (${mark})`;
    store(
        [
            chat("19:second@thread.v2", "Chat", "Shop release", 3, day(19)),
            chat("19:third@thread.v2", "Chat", taken, 3, day(19)),
        ],
        []
    );
    const teams = await openTeams(NOW, path);
    const names = teams?.chats().map(({ name }) => name) ?? [];
    teams?.close();
    expect(names).toHaveLength(4);
    expect(new Set(names).size).toBe(4);
    expect(names).not.toContain(taken);
});

test("the reader is asked for the text of the named chats only, and for no text when none is named", async () => {
    const opened: string[][] = [];
    const spied = teamsIntegration(async () => {
        const teams = await openTeams(NOW, path);
        return (
            teams && {
                ...teams,
                lines(ask) {
                    opened.push(ask.chats.map(({ name }) => name));
                    return teams.lines(ask);
                },
            }
        );
    });

    for (const names of [["Petra Malá"], []]) {
        const setup = config(names);
        const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
        const signal = AbortSignal.timeout(5000);
        await spied.reads?.page(
            {
                config: setup,
                cursor: null,
                since: null,
                limit: 25,
                looking: false,
                signal,
                tally,
                judge,
                outcomes: new Map(),
                bound: await namedIds(spied, setup.scopes),
            },
            () => true
        );
    }

    expect(opened).toEqual([["Petra Malá"], []]);
});

describe("a named chat", () => {
    test("goes to the model line by line, with who speaks to whom and what stood before it", async () => {
        const { entries, tally } = await page(config(["Petra Malá"]));
        // The first line is from before the first day (17 December), so it is only what stood before.
        expect(asked).toEqual([
            [
                {
                    place: "Petra Malá",
                    at: new Date(day(18, 1)).toISOString(),
                    text: "Petra Malá to the owner Jan Novák: look at the login, please",
                    before: "Petra Malá to the owner Jan Novák: hello",
                },
                {
                    place: "Petra Malá",
                    at: new Date(day(18, 5)).toISOString(),
                    text: "the owner Jan Novák to Petra Malá: sure",
                },
            ],
        ]);
        expect([...tally.unnamed]).toEqual(["Shop release"]);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
            title: "look at the login, please",
            project: "Shop",
            type: "task",
            origin: {
                key: `teams:${PETRA}/2`,
                glyph: "chat",
                who: { name: "Petra Malá", self: false },
                place: "Petra Malá",
                quote: "look at the login, please",
            },
        });
        expect(entries[0]?.origin.link).toBe(
            "https://teams.microsoft.com/l/message/19%3Apetra_me%40unq.gbl.spaces/2?context=%7B%22contextType%22%3A%22chat%22%7D"
        );
    });

    test("a group says how many read it and whether it mentions him; to-me keeps the other lines from the model", async () => {
        await page(config(["Shop release"]));
        expect(asked[0]?.map(({ text }) => text)).toEqual([
            "Eva Černá to a group of 8 with the owner Jan Novák: deploy at two",
            "Eva Černá to a group of 8 with the owner Jan Novák (it mentions the owner): approve it, please",
        ]);
        const { tally, entries } = await page(config(["Shop release"], { lines: "to-me" }));
        expect(asked[1]).toHaveLength(1);
        expect(tally.counts["another-person"]).toBe(1);
        expect(entries.map(({ title }) => title)).toEqual(["approve it, please"]);
    });

    test("with to-me, what stands around a line holds no group message without a mention of him", async () => {
        const setup = config(["Shop release"], { lines: "to-me" });
        const first = await page(setup);
        const said = (id: string, minute: number, text: string, mentions: string[] = []) => ({
            id,
            chat: RELEASE,
            from: "8:orgid:eva",
            text,
            time: day(18, minute),
            mentions,
        });
        store([], [said("10", 4, "ship it, please", [ME])]);
        await page(setup, first.cursor);
        const [line] = asked[1] ?? [];
        expect(line?.before).toBeUndefined();
        expect(line?.after).toContain("approve it, please");
        expect(line?.after).not.toContain("deploy at two");
        store([], [said("11", 20, "lunch is here")]);
        const second = await page(setup, first.cursor);
        store([], [said("12", 30, "sign it, please", [ME])]);
        await page(setup, second.cursor);
        const before = asked.at(-1)?.[0]?.before;
        expect(before).toContain("approve it, please");
        expect(before).not.toMatch(/deploy at two|lunch is here/);
    });

    describe("with to-me, an edit that adds a mention of him", () => {
        const setup = config(["Shop release"], { lines: "to-me" });
        const edit = (id: string, minute: number, text: string, mentions: string[] = [ME]) => ({
            id,
            chat: RELEASE,
            from: "8:orgid:eva",
            text,
            time: day(18, 2),
            version: day(18, minute),
            mentions,
        });

        test("gives the line to the model once, and an edit without a mention gives nothing", async () => {
            const first = await page(setup);
            expect(asked).toHaveLength(1);
            store([], [edit("4", 30, "deploy at three", [])]);
            const second = await page(setup, first.cursor);
            expect(asked).toHaveLength(1);
            store([], [edit("4", 40, "deploy at four, please")]);
            const third = await page(setup, second.cursor);
            expect(third.entries.map(({ title }) => title)).toEqual(["deploy at four, please"]);
            await page(setup, third.cursor);
            expect(asked).toHaveLength(2);
        });

        test("small pages lose no edit and no new line, and read none twice", async () => {
            store(
                [],
                [10, 11, 12].map((n) => ({ ...edit(`e${n}`, n, `talk ${n}`, []), time: day(18, n) }))
            );
            let cursor: unknown = (await page(setup)).cursor;
            asked = [];
            store([], [edit("e10", 41, "one, please"), edit("e11", 42, "no", []), edit("e12", 43, "two, please")]);
            store([], [{ ...edit("new", 44, "three, please"), time: day(18, 44) }]);

            for (let more = true; more; ) {
                const got = await page(setup, cursor, 1);
                cursor = got.cursor;
                more = got.more;
            }

            const texts = asked.flat().map(({ text }) => text.split(": ")[1]);
            expect(texts).toEqual(["one, please", "two, please", "three, please"]);
        });
    });

    test("a copy that was made anew is read from the start, also when it has as many rows as before", async () => {
        const setup = config(["Petra Malá"]);
        const first = await page(setup);
        cache.close();
        path = join(makeTempDir("teams-source"), "cache.db");
        cache = new TeamsCache(path);
        const said = (n: number) => ({ id: `n${n}`, chat: PETRA, from: "8:orgid:petra", time: day(18, n) });
        store(
            [chat(PETRA, "Chat", "Petra Malá", 2, day(18, 9))],
            Array.from({ length: 9 }, (_, n) => ({ ...said(n), text: n === 0 ? "pay it, please" : "thanks" }))
        );
        const second = await page(setup, first.cursor);
        expect(second.entries.map(({ title }) => title)).toEqual(["pay it, please"]);
    });

    test("goes on by the order of arrival, so a message with an old time is still read", async () => {
        const setup = config(["Petra Malá"]);
        const first = await page(setup);
        store([], [{ id: "7", chat: PETRA, from: "8:orgid:petra", text: "send it, please", time: day(18, 2) }]);
        const second = await page(setup, first.cursor);
        expect(second.entries.map(({ title }) => title)).toEqual(["send it, please"]);
        expect(asked[1]?.[0]?.after).toBe("the owner Jan Novák to Petra Malá: sure");
        // Nothing new: the model is not asked.
        await page(setup, second.cursor);
        expect(asked).toHaveLength(2);
    });

    test("small pages lose nothing, and a copy that was made anew is read from the start", async () => {
        const setup = config(["Petra Malá", "Shop release"]);
        let cursor: unknown = null;
        const titles: string[] = [];

        for (let more = true; more; ) {
            const got = await page(setup, cursor, 1);
            titles.push(...got.entries.map(({ title }) => title));
            cursor = got.cursor;
            more = got.more;
        }

        expect(titles.sort()).toEqual(["approve it, please", "look at the login, please"]);
        expect((await page(setup, { row: 9_999 })).entries).toHaveLength(2);
    });

    test("messages of one millisecond stand beside each other", async () => {
        const said = (id: string) => ({ id, chat: PETRA, from: "8:orgid:petra", text: id, time: day(19) });
        store([], [said("20"), said("21"), said("22")]);
        const teams = await openTeams(NOW, path);
        const chats = teams?.chats() ?? [];
        const lines = teams?.lines({ chats, row: 0, from: new Date(day(19)), limit: 9 }) ?? [];
        const anchor = lines.find(({ id }) => id === "21");

        expect(anchor).toBeDefined();

        if (teams && anchor) {
            expect(teams.beside(anchor, "before", 1).map(({ id }) => id)).toEqual(["20"]);
            expect(teams.beside(anchor, "after", 1).map(({ id }) => id)).toEqual(["22"]);
        }

        teams?.close();
    });

    test("a named chat that is silent for months is not gone", async () => {
        const { tally } = await page(config(["Old times"]), null, 25, new Map([["Old times", "19:old@thread.v2"]]));

        expect(tally.counts["named-gone"]).toBeUndefined();
    });

    test("a message in a channel has no link, because the copy does not hold the ids for one", async () => {
        store(
            [chat(CHANNEL, "Topic", "General", 9, day(20))],
            [{ id: "8", chat: CHANNEL, from: "8:orgid:eva", text: "read this, please", time: day(20), mentions: [ME] }]
        );
        const { entries } = await page(config(["General"]));
        expect(entries.map(({ origin }) => origin.link)).toEqual([null]);
    });
});

test("the sync of the Teams app of this Mac is refused in a test", async () => {
    const refresh = teamsIntegration().reads?.refresh?.(AbortSignal.timeout(1000), {});

    await expect(refresh).rejects.toThrow("refused in a test process");
});

test("no copy on this Mac is said, with the command that makes one", async () => {
    const { reads } = teamsIntegration(async () => null);
    const tally: RunTally = { read: 0, counts: {}, unnamed: new Set(), seen: new Set() };
    const ask = {
        config: config(["x"]),
        cursor: null,
        since: null,
        limit: 5,
        looking: false,
        signal: AbortSignal.timeout(1000),
        tally,
        outcomes: new Map(),
    };
    expect(await reads?.page(ask, () => true)).toMatchObject({
        kind: "blocked",
        fix: { command: expect.stringContaining("ms-teams sync") },
    });
});
