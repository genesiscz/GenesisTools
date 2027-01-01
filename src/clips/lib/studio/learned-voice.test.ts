import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mediaOffers } from "@genesiscz/utils/ai/catalog/media";
import { personConsent } from "@genesiscz/utils/ai/voices/consent";
import { forgetVoice } from "@genesiscz/utils/ai/voices/learn";
import { learnedVoiceProblem, learnOwnVoice, voiceLabel } from "@genesiscz/utils/ai/voices/own-voice";
import { turnVoiceService } from "@genesiscz/utils/ai/voices/services";
import { fakeLearner, playedElevenLabs, recordingFile } from "@genesiscz/utils/ai/voices/test-voice";
import { typedVoiceProblem } from "@genesiscz/utils/ai/voices/typed-voice";
import { env } from "@genesiscz/utils/env";
import { needsOf } from "./needs";
import { madeByAiOf, usedVoice, voiceLines } from "./post-rules";
import { setScript } from "./script";
import { newVideo, readVideo } from "./store";
import { fakeDoor, sentence } from "./test-video";
import { studioVoices } from "./voices";

const home = process.env.GENESIS_TOOLS_HOME ?? "";
let folder = "";
let recording = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "clips-learned-voice-"));
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
    recording = recordingFile(join(folder, "alice-says-it.wav"), 12);
});

afterEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

const alice = { name: "Alice", language: "cs", loadsBytes: 1e9 };

describe("a video that speaks with a learned voice", () => {
    test("a voice that is gone is said by its name, once for the video, and no other voice takes its place", async () => {
        const { learner } = fakeLearner();
        const consent = personConsent({ kind: "own-voice", agent: null });
        const { id } = await learnOwnVoice({ ...alice, recording, way: "fingerprint", consent, learner });
        const own = (await studioVoices({ language: "cs", find: () => undefined })).filter(
            ({ group }) => group === "own"
        );
        expect(own.map(({ title, voice: row }) => [title, row.name])).toEqual([["Alice, ZONOS3-Mini", id]]);
        expect(voiceLabel("zonos3", id)).toBe("Alice");
        expect(learnedVoiceProblem({ provider: "zonos3", name: id }, new Set())).toBeNull();
        expect(learnedVoiceProblem({ provider: "zonos3", name: id }, new Set(["zonos3"]))).toContain("speaks");

        const named = await newVideo({
            series: "science",
            question: "Who?",
            id: "who",
            language: "cs",
            voice: "alice",
        });
        expect(named.series.voice).toEqual({
            accountId: "this-mac",
            provider: "zonos3",
            model: "zonos3-mini",
            name: id,
        });

        const problem = (name: string, provider = "supertonic") => typedVoiceProblem({ provider, name });
        expect(await problem("m1")).toBeNull();
        expect(await problem("Alicw")).toBe('No voice is named "Alicw". Did you mean "Alice"?');
        expect(await problem("Somebody else")).toBe('No voice is named "Somebody else".');
        expect(await problem("Alicw", "elevenlabs")).toBeNull();

        const gone = "alice-0a1b2c";
        expect(voiceLabel("zonos3", gone)).toBe("alice");
        const { id: videoId, revision } = await newVideo({ series: "science", question: "Why?", id: "cloud" });
        const scenes = ["s1", "s2"].map((name) => {
            const { verdict: _verdict, ...scene } = sentence(name, "One cloud.");
            return scene;
        });
        const maker = { accountId: "this-mac", provider: "zonos3", model: "zonos3-mini", name: gone };
        await setScript({ videoId, revision, change: { scenes, voice: maker } });
        const door = {
            ...fakeDoor(join(folder, "made"), [
                {
                    provider: "zonos3",
                    model: "zonos3-mini",
                    kind: "speech" as const,
                    title: "Z",
                    shape: {},
                    price: [],
                    readAt: "",
                },
            ]),
            unusable: (asked: { provider: string; name?: string }) => {
                const say = learnedVoiceProblem(asked, new Set());
                return say ? { say, inTerminal: say } : null;
            },
        };
        const now = () => {
            const needs = needsOf({ video: readVideo(videoId), door, until: "voice", mayPay: () => true });
            return needs.map(({ state, why, waitsForModel }) => [state, why, waitsForModel]);
        };
        const says: ReturnType<typeof now>[number] = [
            "asks",
            'The voice "alice" is not on this Mac. Choose another voice.',
            true,
        ];
        expect(now()).toEqual([says, says]);

        // One order serves both sentences, which say the same. A part that is on its way goes on, and a stopped one rests.
        const [need] = needsOf({ video: readVideo(videoId), door, until: "voice", mayPay: () => true });
        const order = await door.make(need?.wish ?? expect.unreachable("no wish"), new AbortController().signal);
        order.state = "queued";
        expect(now().map(([state]) => state)).toEqual(["working", "working"]);
        order.stoppedAt = "2026-12-30T09:00:00.000Z";
        expect(now()).toEqual([says, says]);
        expect(madeByAiOf(readVideo(videoId)).reason).toBe("a generated voice (alice)");
    });

    test("a held voice is a row with its price and its name, and a post says that AI made it, also when it is gone", async () => {
        turnVoiceService("elevenlabs", true);
        const { learner } = playedElevenLabs();
        const consent = personConsent({ kind: "own-voice", sendsTo: "elevenlabs.io", agent: null });
        const { id } = await learnOwnVoice({ ...alice, recording, way: "elevenlabs", consent, learner });
        const rows = async () =>
            (await studioVoices({ language: "cs-CZ", find: () => undefined })).filter(({ group }) => group === "own");
        const [row] = await rows();
        expect(row).toEqual({
            voice: { accountId: "acc_voice", provider: "elevenlabs", model: "eleven_v4", name: "v_new" },
            title: "Alice, ElevenLabs v4",
            group: "own",
            note: "It costs $0.08 for 1000 letters. A post says that the voice is made by AI.",
            missing: null,
        });
        expect(voiceLabel("elevenlabs", "v_new")).toBe("Alice");
        // A voice of the service that nobody learned here is a normal voice, and not one that is gone.
        expect([
            voiceLabel("elevenlabs", "v_site"),
            learnedVoiceProblem({ provider: "elevenlabs", name: "v_site" }, new Set()),
        ]).toEqual(["v_site", null]);

        const lineOf = (name: string) =>
            voiceLines("cs", [usedVoice({ provider: "elevenlabs", model: "eleven_v4", name })], mediaOffers());
        expect(lineOf("v_new")).toEqual(["Hlas vytvořila umělá inteligence."]);
        expect(lineOf("v_site")).toEqual([]);

        turnVoiceService("elevenlabs", false);
        expect(await rows()).toHaveLength(1);
        await forgetVoice(id, learner);
        expect(await rows()).toEqual([]);
        // The sentences that it spoke are still there, and a new build of them says so too.
        expect([lineOf("v_new"), lineOf("v_site")]).toEqual([["Hlas vytvořila umělá inteligence."], []]);
    });
});
