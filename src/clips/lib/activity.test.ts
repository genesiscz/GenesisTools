import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { type ActivityInput, computeActivity, forRecordingPage, stepFor, withDecisions } from "./activity";
import type { ChatEvent } from "./chat-signal";
import { showClippers } from "./clipper";
import { UNRATED } from "./moment-level";
import { readSubEvents } from "./sub-events";

const vod = {
    id: "twitch-1",
    url: "https://www.twitch.tv/videos/1",
    site: "twitch" as const,
    title: "stream",
    streamer: "streamer-a",
    durationSec: 1200,
};

function chatOfSeconds(peakAt: number): ChatEvent[] {
    const events: ChatEvent[] = [];

    for (let at = 0; at < 1200; at += 10) {
        const people = at === peakAt ? 14 : 2;

        for (let i = 0; i < people; i++) {
            events.push({ atSec: at, who: `viewer-${i}`, text: "x", kinds: at === peakAt ? ["laugh"] : [] });
        }
    }

    return events;
}

function input(overrides: Partial<ActivityInput> = {}): ActivityInput {
    return {
        vod,
        chat: { events: chatOfSeconds(600), fromSec: 0, toSec: 1200 },
        loudness: { version: 1, fromSec: 0, db: Array.from({ length: 1200 }, (_, i) => (i === 605 ? -5 : -30)) },
        subs: { missing: "this chat replay holds no sub or gift message" },
        clips: {
            version: 2,
            fetchedAt: "2026-12-28T00:00:00.000Z",
            total: 3,
            clips: [{ atSec: 605, durationSec: 30, title: "a", views: 5, url: "https://example.com/c" }],
        },
        candidates: [
            {
                id: "low",
                vodUrl: vod.url,
                fromSec: 100,
                toSec: 150,
                score: 2,
                reasons: ["quiet"],
                why: [],
                state: "new",
                level: UNRATED,
                danger: null,
            },
            {
                id: "top",
                vodUrl: vod.url,
                fromSec: 590,
                toSec: 640,
                score: 9,
                reasons: ["people laughed"],
                why: [],
                state: "new",
                level: UNRATED,
                danger: null,
            },
        ],
        ...overrides,
    };
}

const laneOf = (activity: ReturnType<typeof computeActivity>, id: string) =>
    activity.lanes.find((lane) => lane.id === id);

describe("computeActivity", () => {
    it("counts people per step and says what happened at the best spike", () => {
        const activity = computeActivity(input());

        expect(activity.stepSec).toBe(10);
        expect(laneOf(activity, "chat")?.values?.[60]).toBe(14);
        expect(laneOf(activity, "laughs")?.values?.[60]).toBe(14);
        expect(laneOf(activity, "laughs")?.threshold).toBe(4.5);
        expect(laneOf(activity, "loudness")?.values?.[60]).toBe(-5);
        expect(laneOf(activity, "clips")?.note).toBe("1 of 3 clips have a place");
        expect(activity.spikes.map((spike) => spike.id)).toEqual(["top", "low"]);
        expect(activity.spikes[0].summary).toBe("chat +600 %, 14 people laughed, 1 clip");
    });

    it("does not count the step after the last message of a chat that stops early", () => {
        const last: ChatEvent = { atSec: 505, who: "alice", text: "x", kinds: [] };
        const events = [...chatOfSeconds(0).filter(({ atSec }) => atSec < 500), last];
        const chat = { events, fromSec: 0, toSec: 3600 };
        const values = laneOf(computeActivity(input({ chat })), "chat")?.values;

        expect(values?.[50]).toBe(1);
        expect(values?.[51]).toBeNull();
    });

    it("shows a skipped moment with its own number, so that a person can take it back", () => {
        const [low, top] = input().candidates;
        const decided = [
            { ...low, number: 2 },
            { ...top, number: 1, state: "dropped" as const },
        ];
        const { spikes } = computeActivity(input({ candidates: decided }));

        expect(spikes.map(({ number, id, state }) => [number, id, state])).toEqual([
            [1, "top", "dropped"],
            [2, "low", "new"],
        ]);
    });

    it("leaves out the title of the stream, which viewers did not write", () => {
        const long = "Minecraft až do rána, dneska dohrajeme příběh";
        const reasons = (...names: string[]) => {
            const called = `they called it ${names.map((name) => `"${name}"`).join(" and ")}`;
            const saved = computeActivity(input());
            const [first] = saved.spikes;
            const vod = { ...saved.vod, title: `⚔️ ${long} ⚔️` };
            return withDecisions({ ...saved, vod, spikes: [{ ...first, reasons: [called, "9 people laugh"] }] }, [])
                .spikes[0].reasons;
        };
        expect(reasons(long)).toEqual(["9 people laugh"]);
        expect(reasons("xddddddddddd", `${long.slice(0, 30)}...`)).toEqual(['they called it "xddd"', "9 people laugh"]);
        expect(reasons('"Naprogramuj si to sám" LOL')[0]).toBe('they called it ""Naprogramuj si to sám" LOL"');
        expect(reasons("Minecraft")).toEqual(['they called it "Minecraft"', "9 people laugh"]);
    });

    it("knows what he skipped after the curves were saved", () => {
        const saved = computeActivity(input());
        const now = input().candidates.map((item) =>
            item.id === "top" ? { ...item, state: "dropped" as const } : item
        );
        const states = withDecisions(saved, now).spikes.map(({ id, state }) => [id, state]);

        expect(Object.fromEntries(states)).toEqual({ top: "dropped", low: "new" });
        expect(withDecisions(saved, []).spikes).toEqual(saved.spikes);
    });

    it("gives a lane without a source a reason and no values", () => {
        const activity = computeActivity(input({ chat: { missing: "no chat" }, loudness: { missing: "no sound" } }));

        for (const id of ["chat", "laughs", "loudness", "subs"]) {
            expect(laneOf(activity, id)?.values).toBeNull();
            expect(laneOf(activity, id)?.missing).toBeTruthy();
        }
    });

    it("knows no sub before the saved chat begins", () => {
        const activity = computeActivity(
            input({ chat: { events: [], fromSec: 600, toSec: 1200 }, subs: { atSec: [700] } })
        );

        expect(laneOf(activity, "subs")?.values?.[10]).toBeNull();
        expect(laneOf(activity, "subs")?.values?.[70]).toBe(1);
    });

    it("leaves the seconds outside the saved chat unknown, not zero", () => {
        const activity = computeActivity(input({ chat: { events: [], fromSec: 600, toSec: 1200 } }));

        expect(laneOf(activity, "chat")?.values?.[0]).toBeNull();
        expect(laneOf(activity, "chat")?.values?.[60]).toBe(0);
    });

    it("keeps a long recording at no more than 600 steps", () => {
        expect(stepFor(9 * 3600)).toBe(60);
        expect(Math.ceil((9 * 3600) / stepFor(9 * 3600))).toBeLessThanOrEqual(600);
        expect(stepFor(600)).toBe(10);
    });
});

describe("readSubEvents", () => {
    const write = (lines: Array<[number, string, string]>) => {
        const path = join(mkdtempSync(join(tmpdir(), "clips-subs-")), "chat.jsonl");
        const rows = lines.map(([offsetSec, name, text]) => SafeJSON.stringify({ offsetSec, user: { name }, text }));
        writeFileSync(path, `${rows.join("\n")}\n`);
        return path;
    };

    it("counts each sub and gifted sub once", () => {
        const path = write([
            [5, "alice", "alice subscribed at Tier 1. They've subscribed for 3 months!"],
            [6, "bob", "bob is gifting 2 Tier 1 Subs to streamer-a's community!"],
            [6, "bob", "bob gifted a Tier 1 sub to carol! "],
            [7, "AnAnonymousGifter", "An anonymous user gifted a Tier 1 sub to dan! "],
            [8, "erin", "bob gifted a Tier 1 sub to me! "],
        ]);

        expect(readSubEvents("twitch", path)).toEqual({ atSec: [5, 6, 7] });
    });

    it("does not take a viewer's sentence about an anonymous gift for a gift", () => {
        const path = write([
            [4, "erin", "An anonymous user gifted a Tier 1 sub to erin! "],
            [7, "AnAnonymousGifter", "An anonymous user gifted a Tier 1 sub to dan! "],
        ]);

        expect(readSubEvents("twitch", path)).toEqual({ atSec: [7] });
    });

    it("says why there are none", () => {
        const path = write([[5, "alice", "hello"]]);

        expect(readSubEvents("twitch", path)).toHaveProperty("missing");
        expect(readSubEvents("kick", path)).toHaveProperty("missing");
    });
});

describe("the page of a recording", () => {
    it("names who clipped only where the streamer allows it, and gives each moment the address of its second", async () => {
        const home = mkdtempSync(join(tmpdir(), "clips-page-"));
        const built = computeActivity(input());
        const clip = {
            atSec: 100,
            durationSec: 30,
            title: "x",
            views: 2,
            url: "https://example.com/c",
            by: "viewer-one",
        };
        const withClip = { ...built, clips: [clip] };

        await env.testing.withOverrides({ GENESIS_TOOLS_HOME: home }, () => {
            const named = forRecordingPage(withClip);
            showClippers("streamer-a", false);
            const hidden = forRecordingPage(withClip);

            expect(hidden.clips[0]).not.toHaveProperty("by");
            expect(named.clips[0]).toMatchObject({ by: "viewer-one" });
            expect(hidden.spikes[0]?.link).toStartWith("https://www.twitch.tv/videos/1?t=");
        });
    });
});
