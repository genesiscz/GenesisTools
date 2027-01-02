import { describe, expect, test } from "bun:test";
import type { ClipChannel } from "./channels";
import type { StreamerProfile } from "./profiles";
import { editChannel, parseAccount } from "./publishing";
import { type CheckInput, checkClip, suggestedCaption } from "./rules-check";

const profile: StreamerProfile = {
    slug: "streamer-a",
    verdict: "official-program",
    program: "Bounty",
    rules: {
        platforms: ["tiktok", "youtube"],
        onScreen: ["Kick.com/StreamerA"],
        hashtags: ["#streamera"],
        mentions: ["https://www.tiktok.com/@streamera", "https://www.instagram.com/streamera/"],
        bioLink: "https://kick.com/streamera",
        submit: null,
    },
};

const channel: ClipChannel = {
    id: "a-clips",
    name: "A clips",
    scope: { kind: "streamer", slug: "streamer-a" },
    accounts: [{ platform: "tiktok", url: "https://www.tiktok.com/@a.clips" }],
};

const input: CheckInput = {
    profile,
    channel,
    platform: "tiktok",
    caption: "best moment @streamera #streamera",
    screenTexts: ["KICK.COM/STREAMERA", "some game"],
    clipId: "clip-1",
    publications: [],
};

test("a movie that lost parts is told first and refuses nothing", () => {
    const { verdict, findings } = checkClip({ ...input, lost: "This file has a hole, 2.0 s are missing." });
    expect(verdict).toBe(checkClip(input).verdict);
    expect(findings[0]).toEqual({
        rule: "movie",
        status: "check",
        message: "This file has a hole, 2.0 s are missing.",
    });
});

test("a picture whose file is gone is told and refuses nothing", () => {
    const gone = [
        'The file "logo.png" is not there, so the movie is made without it (it should be /pictures/logo.png)',
    ];
    const { verdict, findings } = checkClip({ ...input, gone });
    expect(verdict).toBe(checkClip(input).verdict);
    expect(findings[0]).toEqual({ rule: "movie", status: "check", message: gone[0] });
});

const missing = (patch: Partial<CheckInput>) =>
    checkClip({ ...input, ...patch })
        .findings.filter((f) => f.status === "missing")
        .map((f) => f.message);

describe("programme rules", () => {
    test("a clip with everything is ready, and the bio is left to the person", () => {
        const result = checkClip(input);
        expect(result.verdict).toBe("ready");
        expect(result.findings.filter((f) => f.rule === "bio").map((f) => f.status)).toEqual(["check"]);
    });

    test("a clip without the link in the picture is refused with that reason", () => {
        expect(missing({ screenTexts: ["some game", ""] })).toEqual([
            '"Kick.com/StreamerA" is not readable in the picture (2 frames read)',
        ]);
        expect(checkClip({ ...input, screenTexts: [] }).verdict).toBe("refused");
    });

    test("OCR mistakes in zero, o and l do not refuse it", () => {
        expect(missing({ screenTexts: ["K1ck.c0m / StreamerA"] })).toEqual([]);
    });

    test("the caption needs the tag and the hashtag as whole words", () => {
        expect(missing({ caption: "#streamerax @streamera_x" })).toEqual([
            "the caption lacks #streamera",
            "the caption does not tag @streamera",
        ]);
        expect(suggestedCaption(profile, "tiktok")).toBe("@streamera #streamera");
    });

    test("a platform the programme or the channel lacks, and a second channel, are refused", () => {
        expect(missing({ platform: "instagram" })).toContain("the programme takes tiktok, youtube, not instagram");
        const publications = [
            {
                clipId: "clip-1",
                channelId: "other",
                platform: "tiktok" as const,
                url: null,
                submittedAt: null,
                views: [],
            },
        ];
        expect(missing({ publications })).toEqual([
            "this clip already went to the channel other; one clip goes to one channel",
        ]);
    });

    test("without rules it says that none are known", () => {
        expect(checkClip({ ...input, profile: null }).verdict).toBe("no-rules");
    });
});

describe("publishing by hand", () => {
    const file = { version: 1 as const, channels: [channel, { ...channel, id: "b" }], publications: [] };
    test("editing replaces an account of the same platform", () => {
        const next = editChannel(file, "a-clips", {
            accounts: [parseAccount("tiktok=https://www.tiktok.com/@new", ["tiktok"])],
        });
        expect(next.channels[0].accounts.map((a) => a.url)).toEqual(["https://www.tiktok.com/@new"]);
    });
});
