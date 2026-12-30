import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import type { AccountEntry } from "../../config/schema";
import { createZonos3Learner } from "../../local/runtimes/zonos3/learner";
import { personConsent } from "../../voices/consent";
import { forgetVoice, learnVoice } from "../../voices/learn";
import { RECORDING_RATE } from "../../voices/recording";
import { listLearnedVoices, voiceDir } from "../../voices/store";
import type { VoiceLearner } from "../../voices/types";
import type { ElevenLabsClient } from "./ElevenLabsClient";
import { createElevenLabsLearner } from "./learner";

const account: AccountEntry = {
    id: "acc_voice",
    name: "voice",
    provider: "elevenlabs",
    enabled: true,
    billing: { mode: "metered" },
    useEnvApiKey: false,
    credentials: {},
};

interface Asked {
    method: string;
    path: string;
    form?: FormData;
}

const PLAN = { can_use_instant_voice_cloning: true, voice_slots_used: 1, voice_limit: 10 };
const LEARN = "POST /v1/voices/add";
const FORGET = "DELETE /v1/voices/v_new";

let asked: Asked[] = [];
let answers: Record<string, () => Response>;
let accounts: AccountEntry[];

beforeEach(() => {
    asked = [];
    accounts = [account];
    answers = {
        "GET /v1/user/subscription": () => Response.json(PLAN),
        [LEARN]: () => Response.json({ voice_id: "v_new", requires_verification: false }),
        [FORGET]: () => Response.json({ status: "ok" }),
    };
});

/** The whole site: a request that no answer stands for fails the test, and none can leave this Mac. */
const played = {
    accounts: async () => accounts,
    site: async (): Promise<Pick<ElevenLabsClient, "fetch">> => ({
        fetch: async (path, init) => {
            const method = init?.method ?? "GET";
            asked.push({ method, path, ...(init?.body instanceof FormData ? { form: init.body } : {}) });
            const answer = answers[`${method} ${path}`];

            if (!answer) {
                throw new Error(`The fake site has no answer for ${method} ${path}`);
            }

            return answer();
        },
    }),
};
const learner = createElevenLabsLearner({ ...played, mp3: async () => new Uint8Array([1, 2, 3]) });

function recording(seconds: number): string {
    const tone = Float32Array.from({ length: seconds * RECORDING_RATE }, (_, index) => Math.sin(index / 16) / 2);
    const path = join(mkdtempSync(join(tmpdir(), "elevenlabs-")), "private-name.wav");
    writeFileSync(path, wavOfPcm16(pcm16([tone]), RECORDING_RATE));
    return path;
}

const learn = ({
    sendsTo = "elevenlabs.io",
    seconds = 12,
    signal,
    by = learner,
}: {
    sendsTo?: string;
    seconds?: number;
    signal?: AbortSignal;
    by?: VoiceLearner;
} = {}) =>
    learnVoice({
        provider: "elevenlabs",
        recording: recording(seconds),
        language: "cs",
        name: "Můj hlas",
        consent: personConsent({ kind: "own-voice", sendsTo, agent: null }),
        signal,
        learner: by,
    });

const requests = () => asked.map(({ method, path }) => `${method} ${path}`);
const refusalOf = async (work: Promise<unknown>) => {
    const error = await work.then(
        () => null,
        (reason: unknown) => reason
    );
    return error instanceof Error ? error.message : "it was not refused";
};

describe("a voice that ElevenLabs learns", () => {
    test("reads the plan, sends the recording once and keeps only where the voice is", async () => {
        const voice = await learn();
        expect(requests()).toEqual(["GET /v1/user/subscription", LEARN]);
        expect(voice).toMatchObject({
            provider: "elevenlabs",
            model: "eleven_v4",
            held: { accountId: "acc_voice", voiceId: "v_new" },
            consent: { by: "person", kind: "own-voice", sendsTo: "elevenlabs.io" },
        });
        expect(readdirSync(voiceDir(voice.id))).toEqual(["voice.json"]);
        const form = asked[1]?.form;
        const file = form?.get("files[]");
        expect([form?.get("name"), form?.get("labels")]).toEqual(["Můj hlas", '{"language":"cs"}']);
        // The name of his file says who and where, and the site does not need it.
        expect(file instanceof File && [file.name, file.size]).toEqual(["voice.mp3", 3]);
        await forgetVoice(voice.id, learner);
    });

    test.skipIf(!Bun.which("ffmpeg"))("the site gets an MP3 of 192 kbps", async () => {
        const voice = await learn({ by: createElevenLabsLearner(played) });
        const file = asked[1]?.form?.get("files[]");
        expect(file instanceof File ? file.size : 0).toBeWithin(250_000, 330_000);
        await forgetVoice(voice.id, learner);
    });

    test("a yes that did not name the site sends nothing, and a yes for the site is none for this Mac", async () => {
        const consent = personConsent({ kind: "own-voice", agent: null });
        const here = { recording: recording(12), language: "cs", name: "x" };
        expect(await refusalOf(learnVoice({ ...here, provider: "elevenlabs", consent, learner }))).toContain(
            "goes to elevenlabs.io, and the person was not asked"
        );
        const away = personConsent({ kind: "own-voice", sendsTo: "elevenlabs.io", agent: null });
        const local = createZonos3Learner();
        expect(await refusalOf(learnVoice({ ...here, provider: "zonos3", consent: away, learner: local }))).toContain(
            "learned on this Mac"
        );
        expect(requests()).toEqual([]);
    });

    test.each([
        ["a plan without it", { ...PLAN, can_use_instant_voice_cloning: false }, "cannot learn a voice"],
        ["no free place", { ...PLAN, voice_slots_used: 10 }, "All 10 places"],
    ])("%s: said before anything is sent", async (_name, plan, words) => {
        answers["GET /v1/user/subscription"] = () => Response.json(plan);
        expect(await refusalOf(learn())).toContain(words);
        expect(requests()).toEqual(["GET /v1/user/subscription"]);
    });

    test("a short recording is refused with the lengths of this service", async () => {
        expect(await refusalOf(learn({ seconds: 7 }))).toContain("at least 10 s, and 1 to 2 minutes is best");
        expect(requests()).toEqual([]);
    });

    test("a lost answer is not asked again, because the voice may be there", async () => {
        answers[LEARN] = () => {
            throw new Error("socket closed");
        };
        expect(await refusalOf(learn())).toContain("may be there already");
        expect(requests().filter((line) => line === LEARN)).toHaveLength(1);
    });

    test("a voice that needs a proof is deleted there again", async () => {
        answers[LEARN] = () => Response.json({ voice_id: "v_new", requires_verification: true });
        expect(await refusalOf(learn())).toContain("wants a proof");
        expect(requests().at(-1)).toBe(FORGET);

        answers[FORGET] = () => new Response("no", { status: 500 });
        expect(await refusalOf(learn())).toContain('Delete "Můj hlas" on its site');
    });

    test("a stop during the upload leaves no voice there and none here", async () => {
        const stop = new AbortController();
        const before = listLearnedVoices().length;
        answers[LEARN] = () => {
            stop.abort(new Error("stopped"));
            return Response.json({ voice_id: "v_new" });
        };
        expect(await refusalOf(learn({ signal: stop.signal }))).toBe("stopped");
        expect([requests().at(-1), listLearnedVoices().length]).toEqual([FORGET, before]);
    });

    test("a failure of the site after the recording was sent says that the voice may be there", async () => {
        for (const answer of [
            () => new Response("bad gateway", { status: 502 }),
            () => Response.json({ id: "another form" }),
            () => new Response("<html>"),
        ]) {
            answers[LEARN] = answer;
            expect(await refusalOf(learn())).toContain('The voice "Můj hlas" may be there already');
        }

        answers[LEARN] = () => new Response("no", { status: 400 });
        expect(await refusalOf(learn())).toBe("ElevenLabs did not make this voice (400).");
    });

    test("a stop whose deletion fails says what is left and where", async () => {
        const stop = new AbortController();
        answers[LEARN] = () => {
            stop.abort(new Error("stopped"));
            return Response.json({ voice_id: "v_new" });
        };
        answers[FORGET] = () => new Response("no", { status: 500 });
        expect(await refusalOf(learn({ signal: stop.signal }))).toContain('Delete "Můj hlas" on its site');
    });
});

describe("the end of a voice at ElevenLabs", () => {
    test("a failure there keeps the record, and a voice that is gone there ends here", async () => {
        const { id } = await learn();
        answers[FORGET] = () => new Response("no", { status: 500 });
        expect(await refusalOf(forgetVoice(id, learner))).toContain("It is still there");
        expect(existsSync(voiceDir(id))).toBe(true);

        answers[FORGET] = () => Response.json({ detail: { status: "voice_does_not_exist" } }, { status: 400 });
        await forgetVoice(id, learner);
        expect(existsSync(voiceDir(id))).toBe(false);
    });

    test("without its account the record stays and says so", async () => {
        const { id } = await learn();
        accounts = [];
        expect(await refusalOf(forgetVoice(id, learner))).toContain("not on this Mac any more");
        expect(await learner.needs()).toMatchObject({ ready: false, blocked: true, costs: "plan" });
        accounts = [account];
        await forgetVoice(id, learner);
    });
});
