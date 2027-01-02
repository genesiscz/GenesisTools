import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import type { AccountEntry } from "../../config/schema";
import type { SpeechRequest } from "../../types";
import { personConsent } from "../../voices/consent";
import { forgetVoice, learnVoice } from "../../voices/learn";
import { ownVoiceState } from "../../voices/own-voice";
import { saySpeaker } from "../../voices/say-voice";
import { turnVoiceService } from "../../voices/services";
import { voiceDir } from "../../voices/store";
import { learnInTerminal } from "../../voices/terminal";
import { recordingFile } from "../../voices/test-voice";
import { AIZyphraTextToSpeechProvider } from "./AIZyphraTextToSpeechProvider";
import { createZyphraLearner } from "./learner";
import type { ZyphraClient } from "./ZyphraClient";

const account: AccountEntry = {
    id: "acc_a",
    name: "alice",
    provider: "zyphra",
    enabled: true,
    billing: { mode: "metered" },
    useEnvApiKey: false,
    credentials: {},
};

const LEARN = "POST /audio/cloned-voices";
const FORGET = "DELETE /audio/cloned-voices/v_new";
const SPEAK = "POST /audio/speech";

interface Asked {
    line: string;
    body?: RequestInit["body"];
    signal?: RequestInit["signal"];
}

let asked: Asked[] = [];
let answers: Record<string, () => Response>;
let accounts: AccountEntry[];
let folder = "";
const home = process.env.GENESIS_TOOLS_HOME ?? "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "gt-zyphra-"));
    env.testing.set("GENESIS_TOOLS_HOME", join(folder, "home"));
    asked = [];
    accounts = [account];
    answers = {
        [LEARN]: () => Response.json({ voice_id: "v_new", name: "Alice" }, { status: 201 }),
        [FORGET]: () => new Response(null, { status: 204 }),
        [SPEAK]: () => new Response(new Uint8Array([7, 7])),
    };
});

afterEach(() => {
    env.testing.set("GENESIS_TOOLS_HOME", home);
    rmSync(folder, { recursive: true, force: true });
});

/** The whole site: a request that no answer stands for fails the test, and none can leave this Mac. */
const site: Pick<ZyphraClient, "fetch" | "isConfigured" | "requireKey"> = {
    isConfigured: async () => true,
    requireKey: async () => "fixture-key",
    fetch: async (path, init) => {
        const line = `${init?.method ?? "GET"} ${path}`;
        asked.push({ line, body: init?.body, signal: init?.signal });
        const answer = answers[line];

        if (!answer) {
            throw new Error(`The fake site has no answer for ${line}`);
        }

        return answer();
    },
};
const learner = createZyphraLearner({ accounts: async () => accounts, site: async () => site });
const speaker = new AIZyphraTextToSpeechProvider({ site });

const recording = (seconds = 12) => recordingFile(join(folder, "private-name.wav"), seconds);
const learn = (seconds?: number) =>
    learnVoice({
        provider: "zyphra",
        recording: recording(seconds),
        language: "cs",
        name: "Alice",
        consent: personConsent({ kind: "own-voice", sendsTo: "zyphra.com", agent: null }),
        learner,
    });
const lines = () => asked.map(({ line }) => line);
const refusalOf = async (work: Promise<unknown>) => {
    const error = await work.then(
        () => null,
        (reason: unknown) => reason
    );
    return error instanceof Error ? error.message : "it was not refused";
};

describe("a voice that ZONOS3-Small learns", () => {
    test("sends the WAV and the name once, and keeps only where the voice is", async () => {
        const voice = await learn();
        expect(lines()).toEqual([LEARN]);
        expect(voice).toMatchObject({
            provider: "zyphra",
            model: "zyphra/ZONOS3-Small",
            held: { accountId: "acc_a", voiceId: "v_new" },
            consent: { sendsTo: "zyphra.com" },
        });
        const form = asked[0]?.body;
        const file = form instanceof FormData ? form.get("audio") : null;
        expect(form instanceof FormData && form.get("name")).toBe("Alice");
        expect(file instanceof File && [file.name, file.type.startsWith("audio/wav")]).toEqual(["voice.wav", true]);
    });

    test("it is off at first, and the question names the site", async () => {
        const learnerOf = () => learner;
        const ways = async () => (await ownVoiceState(learnerOf)).ways.map(({ id }) => id);
        expect(await ways()).not.toContain("zyphra");

        const questions: string[] = [];
        const terminal = () =>
            learnInTerminal({
                recording: recording(),
                name: "Alice",
                language: "cs",
                ways: ["zyphra"],
                learnerOf,
                ask: async (question: string) => questions.push(question) < 1,
                agent: null,
                say: () => {},
            });
        await expect(terminal()).rejects.toThrow("ZONOS3-Small is off");

        turnVoiceService("zyphra", true);
        expect(await ways()).toContain("zyphra");
        await terminal();
        expect(questions.join()).toContain("The recording is sent to zyphra.com");
        expect(asked).toEqual([]);
    });

    test("a yes that did not name the site sends nothing", async () => {
        const consent = personConsent({ kind: "own-voice", agent: null });
        const work = learnVoice({
            provider: "zyphra",
            recording: recording(),
            language: "cs",
            name: "Alice",
            consent,
            learner,
        });
        expect(await refusalOf(work)).toContain("goes to zyphra.com");
        expect(asked).toEqual([]);
    });

    test.each([
        ["a gateway failure", () => new Response("bad gateway", { status: 502 }), "may be there already"],
        ["another form of answer", () => Response.json({ id: 1 }, { status: 201 }), "may be there already"],
        ["a taken name", () => Response.json({ error: "name already exists" }, { status: 400 }), 'name "Alice"'],
        ["a wrong key", () => new Response("secret words", { status: 401 }), "does not take the key"],
        ["too many requests", () => new Response("secret words", { status: 429 }), "Try again later"],
    ])("%s is one sentence, asked once", async (_name, answer, words) => {
        answers[LEARN] = answer;
        const said = await refusalOf(learn());
        expect(said).toContain(words);
        expect(said).not.toContain("secret words");
        expect(lines()).toEqual([LEARN]);
    });

    test("a lost answer is not asked again", async () => {
        answers[LEARN] = () => {
            throw new Error("socket closed");
        };
        expect(await refusalOf(learn())).toContain("may be there already");
        expect(lines()).toEqual([LEARN]);
    });

    test("forget deletes it there, also when it is gone already, and keeps it on a failure", async () => {
        const first = await learn();
        answers[FORGET] = () => new Response("no", { status: 500 });
        expect(await refusalOf(forgetVoice(first.id, learner))).toContain("It is still there");
        expect(existsSync(voiceDir(first.id))).toBe(true);

        answers[FORGET] = () => Response.json({ error: "voice_not_found" }, { status: 400 });
        await forgetVoice(first.id, learner);
        expect(existsSync(voiceDir(first.id))).toBe(false);

        answers[FORGET] = () => new Response(null, { status: 204 });
        const second = await learn();
        await forgetVoice(second.id, learner);
        expect(lines().at(-1)).toBe(FORGET);
    });

    test("another account, also one of another service, never ends it", async () => {
        const { id } = await learn();
        accounts = [{ ...account, id: "acc_other", provider: "elevenlabs" }];
        expect(await refusalOf(forgetVoice(id, learner))).toContain("not on this Mac any more");
        expect(lines()).toEqual([LEARN]);
    });
});

describe("speaking with ZONOS3-Small", () => {
    const sent = () => SafeJSON.parse(String(asked.at(-1)?.body), { strict: true });

    test("names the model and the held voice, and answers WAV", async () => {
        const { held } = await learn();
        const result = await speaker.synthesize("Ahoj", { voice: held?.voiceId, language: "cs", format: "mp3" });
        expect([result.contentType, result.audio.length]).toEqual(["audio/wav", 2]);
        expect(sent()).toEqual({
            model: "zyphra/ZONOS3-Small",
            input: "Ahoj",
            voice: "v_new",
            response_format: "wav",
            text_norm: null,
        });
        const requests: SpeechRequest[] = [];
        await speaker.synthesize("Hi", { language: "en", onRequest: (request) => requests.push(request) });
        expect(requests).toMatchObject([{ model: "zyphra/ZONOS3-Small", characters: 2 }]);
        expect(requests[0]?.failed).toBeUndefined();
        expect(sent()).toMatchObject({ text_norm: "en_us" });
        await speaker.synthesize("Hi", { language: "en", textNormalization: false });
        expect(sent()).toMatchObject({ text_norm: null });
    });

    test("every request has a deadline, and one whose time ran out is not sent again", async () => {
        answers[SPEAK] = () => {
            throw new DOMException("The operation timed out.", "TimeoutError");
        };
        await expect(speaker.synthesize("Ahoj")).rejects.toThrow("timed out");
        expect(lines()).toEqual([SPEAK]);
        expect(asked[0]?.signal).toBeInstanceOf(AbortSignal);
    });

    test("a request whose time ran out while its refusal was read is not sent again", async () => {
        const deadline = new AbortController();
        const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
        answers[SPEAK] = () =>
            new Response(
                new ReadableStream({
                    pull(body) {
                        const reason = new DOMException("The operation timed out.", "TimeoutError");
                        deadline.abort(reason);
                        body.error(reason);
                    },
                }),
                { status: 500 }
            );

        try {
            await expect(speaker.synthesize("Ahoj")).rejects.toThrow("timed out");
        } finally {
            timeout.mockRestore();
        }

        expect(lines()).toEqual([SPEAK]);
    });

    test.each([
        [400, "voice_not_found", "The voice was not found"],
        [404, "model_not_found", "does not offer ZONOS3-Small"],
        [401, "secret words", "does not take the key"],
        [429, "secret words", "Try again later"],
    ])("a %i is our own sentence and is not repeated", async (status, body, words) => {
        answers[SPEAK] = () => new Response(body, { status });
        const said = await refusalOf(speaker.synthesize("Ahoj", { voice: "v_gone" }));
        expect(said).toContain(words);
        expect(said).not.toContain(body);
        expect(lines()).toEqual([SPEAK]);
    });

    test("a voice of one service never speaks through the other", async () => {
        const { id } = await learn();
        const own = await saySpeaker({ typed: { voice: "Alice" } });
        expect([own.learned?.provider, own.learned?.voice, own.learned?.account]).toEqual(["zyphra", "v_new", "acc_a"]);
        const other = await saySpeaker({ typed: { voice: id, provider: "elevenlabs" } });
        expect(other.learned).toBeNull();
    });
});
