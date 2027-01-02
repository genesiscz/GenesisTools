import { describe, expect, it, spyOn } from "bun:test";
import { parseJoinedDay, parseYoutubeCount, youtubeChannelUrl } from "../lib/youtube/channel";
import { readTwitchChannel } from "../twitch/channel";
import { panelLinks } from "./source";

function answer(status: number, body: unknown): Response {
    return Response.json(body, { status });
}

/** Runs `read` with every request answered by the first route whose key is part of its URL. */
async function withRoutes<T>(routes: Record<string, () => Response>, read: () => Promise<T>): Promise<T> {
    const run = async (input: Parameters<typeof fetch>[0]) => {
        const route = Object.entries(routes).find(([part]) => String(input).includes(part));

        if (!route) {
            throw new Error(`unexpected request ${input}`);
        }

        return route[1]();
    };
    const fake = spyOn(globalThis, "fetch").mockImplementation(Object.assign(run, { preconnect: fetch.preconnect }));

    try {
        return await read();
    } finally {
        fake.mockRestore();
    }
}

const TWITCH_USER = {
    data: {
        user: {
            login: "desk",
            displayName: "Desk",
            description: "",
            createdAt: "2020-01-01T00:00:00Z",
            followers: { totalCount: 5 },
            roles: { isPartner: false },
            stream: null,
            channel: { socialMedias: [{ title: "Shop", url: "https://shop.example.com" }] },
            panels: [
                {},
                {
                    title: "Clips",
                    description: "Rules: https://rules.example.com/clips) and https://shop.example.com",
                    linkURL: "https://clips.example.com",
                },
            ],
            lastBroadcast: { startedAt: "2026-12-01T00:00:00Z", title: "Hello" },
        },
    },
};

describe("a channel profile", () => {
    it("names the source that failed, and takes a bot's 404 as a channel without that bot", async () => {
        const profile = await withRoutes(
            {
                "gql.twitch.tv": () => answer(200, TWITCH_USER),
                "twitchtracker.com": () => answer(503, {}),
                "streamelements.com/kappa/v2/channels": () => answer(200, { _id: "se1" }),
                "streamelements.com/kappa/v2/bot": () =>
                    answer(200, [
                        { command: "clips", reply: "Clip away", enabled: true, updatedAt: "2026-01-01T00:00:00Z" },
                        { command: "old", reply: "gone", enabled: false },
                    ]),
                "nightbot.tv": () => answer(404, {}),
                "fossabot.com": () => answer(404, {}),
            },
            () => readTwitchChannel("desk")
        );

        expect(profile.failed).toEqual([{ source: "TwitchTracker", error: "twitchtracker.com answered HTTP 503" }]);
        expect(profile.avgViewers30d).toBeNull();
        expect(profile.commands.map(({ bot, command }) => [bot, command])).toEqual([["StreamElements", "!clips"]]);
        expect(profile.links.map(({ from, url }) => [from, url])).toEqual([
            ["social", "https://shop.example.com"],
            ["panel", "https://clips.example.com"],
            ["panel", "https://rules.example.com/clips"],
        ]);
        expect(profile.panels.map((panel) => panel.title)).toEqual(["Clips"]);
    });
});

describe("panel links and tracker hours", () => {
    it("keeps the parentheses that a URL opens itself, and leaves the one of a Markdown link", () => {
        const links = panelLinks({
            title: "",
            link: null,
            text: "https://docs.example.com/Guide_(part_1) and [rules](https://rules.example.com/a_(b)) (https://c.example.com)",
        });

        expect(links.map(({ url }) => url)).toEqual([
            "https://docs.example.com/Guide_(part_1)",
            "https://rules.example.com/a_(b)",
            "https://c.example.com",
        ]);
    });

    it.each([
        [{ minutes_streamed: 0 }, 0],
        [{ minutes_streamed: 90 }, 2],
        [{}, null],
    ])("reads the streamed hours of %j", async (tracker, hours) => {
        const profile = await withRoutes(
            {
                "gql.twitch.tv": () => answer(200, TWITCH_USER),
                "twitchtracker.com": () => answer(200, tracker),
                "streamelements.com": () => answer(404, {}),
                "nightbot.tv": () => answer(404, {}),
                "fossabot.com": () => answer(404, {}),
            },
            () => readTwitchChannel("desk")
        );

        expect(profile.hoursStreamed30d).toBe(hours);
    });
});

describe("YouTube channel input and page texts", () => {
    it("takes the shorter handles that YouTube allows in some scripts", () => {
        for (const handle of ["猫", "한", "ねこ", "ネコー", "ሰላ", "a猫", "abc"]) {
            expect(youtubeChannelUrl(handle)).toBe(`https://www.youtube.com/@${encodeURIComponent(handle)}`);
        }

        for (const handle of ["ab", "ね", "猫".repeat(11), "ね".repeat(21), "a".repeat(31), "12"]) {
            expect(() => youtubeChannelUrl(handle)).toThrow("not a YouTube channel");
        }
    });

    it("takes a handle, an id and the URL of a tab, and refuses another site", () => {
        const id = "UC1234567890123456789012";
        expect(youtubeChannelUrl("SomeChannel")).toBe("https://www.youtube.com/@SomeChannel");
        expect(youtubeChannelUrl("https://www.youtube.com/@SomeChannel/streams")).toBe(
            "https://www.youtube.com/@SomeChannel"
        );
        expect(youtubeChannelUrl(id)).toBe(`https://www.youtube.com/channel/${id}`);
        expect(youtubeChannelUrl("https://www.youtube.com/user/OldName")).toBe("https://www.youtube.com/user/OldName");
        expect(() => youtubeChannelUrl("https://example.com/@SomeChannel")).toThrow("not a youtube.com URL");
        expect(() => youtubeChannelUrl("https://www.youtube.com/watch?v=abc")).toThrow("not a YouTube channel");
    });

    it("reads YouTube's rounded counts and joined dates", () => {
        expect(parseYoutubeCount("936K subscribers")).toBe(936_000);
        expect(parseYoutubeCount("1.25M subscribers")).toBe(1_250_000);
        expect(parseYoutubeCount("No subscribers")).toBeNull();
        expect(parseJoinedDay("Joined Dec 1, 2014")).toBe("2014-12-01");
        expect(parseJoinedDay("soon")).toBeNull();
    });
});
