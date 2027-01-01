import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
    chmodSync,
    existsSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    renameSync,
    rmSync,
    truncateSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pcm16, wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { env } from "@genesiscz/utils/env";
import { SafeJSON } from "@genesiscz/utils/json";
import { findProcesses } from "@genesiscz/utils/process/processes";
import { isProcessAlive } from "@genesiscz/utils/process-alive";
import { withCues } from "../../../cues/perform";
import { AIZonos3TextToSpeechProvider } from "../../../providers/AIZonos3TextToSpeechProvider";
import { personConsent } from "../../../voices/consent";
import { forgetVoice, learnVoice } from "../../../voices/learn";
import { prepareRecording, RECORDING_RATE } from "../../../voices/recording";
import { choosePart } from "../../../voices/settings";
import { spokenLanguage } from "../../../voices/spoken-language";
import { getLearnedVoice, voiceDir, voicesDir } from "../../../voices/store";
import { loadModelFiles } from "../../artifacts/model-files";
import { FAKE_SETS, fakeStore } from "./__fixtures__/fake-store";
import { deliveryOf } from "./cues";
import { createZonos3Engine } from "./engine";
import { createZonos3Store, ZONOS3_MODEL } from "./files";
import { createZonos3Learner } from "./learner";
import { expectedSeconds, lengthFault } from "./length";
import { createZonos3Model } from "./model";
import { codeRows, readNpy } from "./npy";

const scratch = () => mkdtempSync(join(tmpdir(), "zonos3-"));

const dir = scratch();

for (const { path } of Object.values(FAKE_SETS).flat()) {
    writeFileSync(join(dir, path), path);
}

const store = fakeStore(dir);
const learner = createZonos3Learner(store);
const engine = createZonos3Engine({ store, idleMs: 400 });
afterAll(() => engine.stop());

/** One second of silence, then a tone. */
function recording(seconds: number, rate = RECORDING_RATE): string {
    const tone = new Float32Array((seconds + 1) * rate);
    tone.set(
        Float32Array.from({ length: seconds * rate }, (_, index) => Math.sin(index / 16) / 2),
        rate
    );
    const path = join(scratch(), "me.wav");
    writeFileSync(path, wavOfPcm16(pcm16([tone]), rate));
    return path;
}

const learn = (way?: string) =>
    learnVoice({
        provider: "zonos3",
        recording: recording(8),
        language: "cs",
        name: "Můj hlas",
        way,
        consent: personConsent({ kind: "own-voice", agent: null }),
        learner,
    });

const requests = () =>
    readFileSync(join(dir, "requests.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => SafeJSON.parse(line, { strict: true }) as Record<string, unknown> & { pid: number });

async function gone(pid: number): Promise<boolean> {
    for (let tries = 0; tries < 100 && isProcessAlive(pid); tries++) {
        await Bun.sleep(50);
    }

    return !isProcessAlive(pid);
}

describe("a learned voice", () => {
    test("a recording is cut from the first speech on to 30 s, and a short one is refused", async () => {
        const prepared = await prepareRecording({ path: recording(40), into: scratch() });
        expect(prepared.seconds).toBeCloseTo(30, 1);
        expect(prepared.originalSeconds).toBeCloseTo(41, 1);
        await expect(prepareRecording({ path: recording(3), into: scratch() })).rejects.toThrow("at least 5 s");
    });

    test.skipIf(!Bun.which("ffmpeg"))("another form of recording is read by ffmpeg", async () => {
        const prepared = await prepareRecording({ path: recording(8, 8_000), into: scratch() });
        expect(prepared.seconds).toBeCloseTo(8, 0);
        const text = join(scratch(), "notes.txt");
        writeFileSync(text, "no sound");
        await expect(prepareRecording({ path: text, into: scratch() })).rejects.toThrow("cannot be read: [");
    });

    test("a stop ends the read of a recording", async () => {
        const signal = AbortSignal.abort(new Error("stopped"));
        await expect(prepareRecording({ path: recording(8), into: scratch(), signal })).rejects.toThrow("stopped");
    });

    test("speaks its own language when nobody names one, and a text in the language that was found in it", async () => {
        const voice = await learn();
        await new AIZonos3TextToSpeechProvider(engine).synthesize("Ahoj.", { voice: voice.id });
        expect(requests().at(-1)?.language).toBe("cs");

        const owners: string[] = [];
        const found = async (own: string) => {
            owners.push(own);
            return "en";
        };
        await engine.speak({ text: "The build is green.", voice: voice.id, language: found });
        expect([requests().at(-1)?.language, owners]).toEqual(["en_us", ["cs"]]);

        // The program was started for a sentence that never came, and it ends after the quiet time too.
        await engine.stop();
        await expect(engine.speak({ text: "Hallo.", voice: voice.id, language: async () => "de" })).rejects.toThrow(
            "not de"
        );
        const { pid } = engine.server()?.address() ?? { pid: 0 };
        expect(pid === 0 || (await gone(pid))).toBe(true);
    });

    test("an English message is read in English, and a short one of a sibling language by the voice", async () => {
        const says = (language: string, confidence: number) => async () => ({ language, confidence });
        const cases: [string, number, string, string][] = [
            ["en", 0.45, "cs", "en"],
            ["sk", 0.55, "cs", "cs"],
            ["sk", 0.99, "cs", "sk"],
            ["cs", 0.5, "en", "cs"],
            ["de", 0.99, "sk", "sk"],
        ];

        for (const [language, confidence, own, want] of cases) {
            expect([language, own, await spokenLanguage("…", own, says(language, confidence))]).toEqual([
                language,
                own,
                want,
            ]);
        }

        const broken = () => Promise.reject(new Error("not on this system"));
        expect(await spokenLanguage("Hello.", "cs", broken)).toBe("cs");
    });

    test("a server that ends by itself leaves nothing that waits for it", async () => {
        const voice = await learn();
        await engine.speak({ text: "Ahoj.", voice: voice.id });
        const ours = () => findProcesses({ command: dir }).map(({ pid }) => pid);
        // The server, the shell that started it, and the one that waits for the end of this process.
        expect(ours()).toHaveLength(3);
        process.kill(requests().at(-1)?.pid ?? expect.unreachable("no server"), "SIGKILL");

        for (let tries = 0; tries < 60 && ours().length > 0; tries++) {
            await Bun.sleep(50);
        }

        expect(ours()).toEqual([]);
    });

    test.skipIf(process.getuid?.() === 0)("a voice whose folder cannot go is not said to be forgotten", async () => {
        const voice = await learn();
        mkdirSync(join(voicesDir(), ".ended"), { recursive: true });
        chmodSync(voicesDir(), 0o500);

        try {
            await expect(forgetVoice(voice.id, learner)).rejects.toThrow("stays here");
            expect(getLearnedVoice(voice.id).id).toBe(voice.id);
        } finally {
            chmodSync(voicesDir(), 0o700);
        }

        await forgetVoice(voice.id, learner);
        expect(existsSync(voiceDir(voice.id))).toBe(false);
    });

    test("is learned in both ways, keeps no recording, and only a person allows it", async () => {
        expect(() => personConsent({ kind: "own-voice", agent: "claude-code" })).toThrow("Only a person");
        const path = recording(8);
        const forged = { by: "person", kind: "own-voice", at: "2026-12-30" } as const;
        expect(
            learnVoice({ provider: "zonos3", recording: path, language: "cs", name: "x", consent: forged, learner })
        ).rejects.toThrow("consent of a person");

        for (const way of ["codes", "fingerprint"]) {
            const voice = await learn(way);
            expect(voice.id).toStartWith("muj-hlas-");
            expect(voice.recording.sha256).toBe(
                createHash("sha256")
                    .update(readFileSync(recording(8)))
                    .digest("hex")
            );
            expect(readdirSync(voiceDir(voice.id)).sort()).toEqual(
                [way === "codes" ? "codes.npy" : "embedding.npy", "voice.json"].sort()
            );
        }
    });

    test("speaks through a server of its own, sends the right speaker, and ends it after the quiet time", async () => {
        const codes = await learn("codes");
        const print = await learn("fingerprint");
        const take = await engine.speak({ text: "Mrak váží 500 t.", voice: codes.id, language: "cs-CZ" });
        expect(take.note).toBeNull();
        await engine.speak({ text: "Druhá věta.", voice: print.id, language: "sk" });
        await engine.speak({ text: "A cloud weighs 500 t.", voice: print.id, language: "en" });
        const [first, second, third] = requests().slice(-3);
        expect(third).toMatchObject({ language: "en_us" });
        expect(first).toMatchObject({ language: "cs", seed: 1, speaker_mode: "reference", text_normalization: true });
        expect(first!.speaker_reference_codes).toEqual(codeRows(readFileSync(join(voiceDir(codes.id), "codes.npy"))));
        expect(second).toMatchObject({ language: "sk", speaker_mode: "embedding" });
        expect(second!.pid).toBe(first!.pid);
        const address = engine.server()!.address()!;
        expect((await fetch(`${address.url}/v2/health`)).status).toBe(403);
        expect(await gone(first!.pid)).toBe(true);
        expect(engine.server()!.address()).toBeNull();
    });

    test("a take of the wrong length is made again, a short text more often, and the answer says so", async () => {
        const voice = await learn();
        const before = () => requests().length;
        let from = before();
        expect((await engine.speak({ text: "Short words here. [off:2]", voice: voice.id })).note).toBeNull();
        expect(
            requests()
                .slice(from)
                .map(({ seed }) => seed)
        ).toEqual([1, 2, 3]);
        from = before();
        const bad = await engine.speak({ text: "Short words here. [off:9]", voice: voice.id });
        expect(requests().slice(from)).toHaveLength(8);
        // The fake makes the last take the closest one, and 0.2 s of it are silence.
        expect(bad.note).toContain("31.8 s");
        expect(bad.note).not.toContain("the quick way");
        expect(bad.note).not.toContain("learned from");
        from = before();
        const long = await engine.speak({ text: "More words than a short text has. [off:9]", voice: voice.id });
        expect(requests().slice(from)).toHaveLength(4);
        expect(long.note).toContain("None of 4 takes");
        const quick = await learn("fingerprint");
        const added = await engine.speak({ text: "Short words here. [off:9]", voice: quick.id });
        expect(added.note).toContain("the quick way adds sounds to a short text");
        const foreign = await engine.speak({ text: "Short words here. [off:9]", voice: voice.id, language: "en" });
        expect(foreign.note).toContain("learned from Czech, and the text is English");
    });

    test("a take that stops inside its last sound is made again, and the answer says when none is whole", async () => {
        const voice = await learn();
        const from = requests().length;
        expect((await engine.speak({ text: "Short words here. [cut:2]", voice: voice.id })).note).toBeNull();
        expect(requests().slice(from)).toHaveLength(3);
        const cut = await engine.speak({ text: "Short words here. [cut:9]", voice: voice.id });
        expect(cut.note).toContain("last sound of this one can be cut");
        const at = requests().length;
        const soft = await engine.speak({ text: "Short words here. [soft]", voice: voice.id });
        expect([requests().length - at, soft.note]).toEqual([8, null]);
        const long = await engine.speak({ text: "Short words here. [off:9] [cut:9]", voice: voice.id });
        expect(long.note).toContain("length that fits");
    });

    test("the full-size sound speaks when a person chose it and it is here, else the ordinary one", async () => {
        const voice = await learn();
        const decoder = async () => {
            await engine.speak({ text: "Short words here.", voice: voice.id });
            return basename(String(requests().at(-1)?.decoder));
        };
        expect(await decoder()).toBe("zac-keep2.gguf");
        choosePart({ model: ZONOS3_MODEL, part: "full-sound", on: true });
        expect(await decoder()).toBe("zac.gguf");
        rmSync(join(dir, "zac.gguf"));
        expect(await decoder()).toBe("zac-keep2.gguf");
        writeFileSync(join(dir, "zac.gguf"), "zac.gguf");
        choosePart({ model: ZONOS3_MODEL, part: "full-sound", on: false });
        expect(await decoder()).toBe("zac-keep2.gguf");
    });

    test("a cue becomes a control of the program, and a text without one asks for none", async () => {
        const voice = await learn();
        const says = async (text: string) => {
            const from = requests().length;
            const { note } = await withCues(new AIZonos3TextToSpeechProvider(engine)).synthesize(text, {
                voice: voice.id,
                language: "auto",
            });
            return { note, asked: requests().slice(from) };
        };
        const plain = await says("Ahoj, jak se máš.");
        expect(plain.asked).toHaveLength(1);
        expect(plain.asked[0]?.controls).toBeUndefined();

        const { asked, note } = await says("[very whisper] Nikdo to neví. [normal] Ale já to *vím* [pause] dobře.");
        expect(note).toContain("does not do *stress*");
        expect(asked.map(({ text }) => text)).toEqual(["Nikdo to neví.", "Ale já to vím,", "dobře."]);
        expect(Object.keys(asked[0]?.controls ?? {})).toEqual(["delivery.whisper"]);
        expect([asked[1]?.controls, asked[2]?.controls]).toEqual([undefined, undefined]);
        expect(asked.every(({ steers }) => steers)).toBe(true);
    });

    test("without the small file for the cues the voice speaks anyway, and the answer says so", async () => {
        const voice = await learn();
        rmSync(join(dir, "steer.gguf"));
        const alone = createZonos3Engine({ store: { ...store, load: () => Promise.reject(new Error("offline")) } });

        try {
            const delivery = deliveryOf({ mood: { cue: "sad", strength: "plain" } });
            const { note } = await alone.speak({ text: "Short words here.", voice: voice.id, delivery });
            expect(note).toContain("could not be loaded");
            expect(requests().at(-1)).toMatchObject({ steers: false });
            expect(requests().at(-1)?.controls).toBeUndefined();
        } finally {
            await alone.stop();
            writeFileSync(join(dir, "steer.gguf"), "steer.gguf");
        }
    });

    test("a voice that is gone is an error, and no other voice speaks", async () => {
        const voice = await learn();
        await forgetVoice(voice.id, learner);
        expect(existsSync(voiceDir(voice.id))).toBe(false);
        expect(() => getLearnedVoice(voice.id)).toThrow("No other voice");
        expect(engine.speak({ text: "x", voice: voice.id })).rejects.toThrow("No other voice");
        expect(engine.speak({ text: "x" })).rejects.toThrow("Name a learned voice");
    });

    test("a voice without its file says what to do, and names no path", async () => {
        for (const [way, name] of [
            ["codes", "codes.npy"],
            ["fingerprint", "embedding.npy"],
        ] as const) {
            const voice = await learn(way);
            renameSync(join(voiceDir(voice.id), name), join(dir, `${voice.id}-${name}`));
            await expect(engine.speak({ text: "Mrak váží 500 t.", voice: voice.id })).rejects.toThrow(
                `A file of the voice "${voice.name}" is no longer on this Mac (${name}). Learn the voice again`
            );
        }
    });

    test("its server ends with its process, also when the process is killed", async () => {
        const voice = await learn();

        for (const then of ["end", "stay"]) {
            const child = Bun.spawn(
                [process.execPath, "run", join(import.meta.dir, "__fixtures__/speak-once.ts"), dir, voice.id, then],
                { stdout: "pipe", stderr: "pipe", env: env.getProcessEnv() }
            );
            const reader = child.stdout.getReader();
            const said = new TextDecoder().decode((await reader.read()).value);
            expect(said).toContain("spoken");
            const { pid } = requests().at(-1)!;

            if (then === "stay") {
                expect(isProcessAlive(pid)).toBe(true);
                child.kill("SIGKILL");
            }

            await child.exited;
            expect(await gone(pid)).toBe(true);
        }
    }, 30_000);
});

describe("the files and arrays of ZONOS3", () => {
    test("an array file that is not known is refused", () => {
        const bytes = (header: string, body = 0) =>
            Buffer.concat([
                Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, header.length, 0]),
                Buffer.from(header),
                Buffer.alloc(body),
            ]);
        const header = (dtype: string, order: string, shape: string) =>
            `{'descr': '${dtype}', 'fortran_order': ${order}, 'shape': ${shape}, }`;
        expect(readNpy(bytes(header("<f4", "False", "(2,)"), 8), "x").shape).toEqual([2]);
        expect(() => readNpy(Buffer.from("not an array"), "x")).toThrow("does not start");
        expect(() => readNpy(bytes(header("<f8", "False", "(2,)"), 16), "x")).toThrow("<f8");
        expect(() => readNpy(bytes(header("<f4", "True", "(2,)"), 8), "x")).toThrow("column order");
        expect(() => readNpy(bytes(header("<f4", "False", "(3,)"), 8), "x")).toThrow("needs 12");
        expect(() => codeRows(bytes(header("<i4", "False", "(1, 9)"), 36))).toThrow("rows of 10");
    });

    test("a take of 23 s for 11 s of words is off, and an ordinary one is not", () => {
        const text = "Proč je obloha modrá? Sluneční světlo naráží do vzduchu a modrá barva se rozptýlí nejvíc.";
        expect(expectedSeconds(text)).toBeGreaterThan(6);
        expect(lengthFault(7.9, text)).toBe(0);
        expect(lengthFault(23, text)).toBeGreaterThan(0);
        expect(lengthFault(0.7, "Plyn je.")).toBe(0);
        expect(["Ahoj.", "Hotovo."].map((short) => lengthFault(0.5, short))).toEqual([0, 0]);
        expect(["ahoj", "Hotovo."].every((short) => lengthFault(1.6, short) > 0)).toBe(true);
        expect(lengthFault(1.4, "CI je OK.")).toBe(0);
    });

    test("learning asks for the part that speaks too, because the new voice speaks with it", async () => {
        const folder = scratch();
        const bare = createZonos3Store({ dir: () => folder, sets: FAKE_SETS, command: () => ["true"] });
        const { ready, missing } = await createZonos3Learner(bare).needs("fingerprint");
        expect([ready, missing?.parts.map(({ id }) => id)]).toEqual([false, ["speak", "fingerprint"]]);
        expect(missing?.bytes).toBe(bare.wholeBytes("speak") + bare.wholeBytes("fingerprint"));
    });

    test("a load that does not fit on the disk is refused before it starts", async () => {
        const asked: string[] = [];
        const load = (free: number, dir = scratch()) =>
            loadModelFiles({
                dir,
                source: "https://example.com",
                files: [{ path: "big.gguf", bytes: 2_200_000_000, sha256: "" }],
                fileTimeoutMs: 1000,
                freeOn: () => free,
                fetcher: async (url) => {
                    asked.push(url);
                    throw new Error("no net in a test");
                },
            });
        await expect(load(3_000_000_000)).rejects.toThrow("It is 2.2 GB, and only 3.0 GB are free");
        expect(asked).toEqual([]);
        await expect(load(4_000_000_000)).rejects.toThrow();
        expect(asked).toHaveLength(1);

        // The room of a file that is cut comes back before the whole one is loaded.
        const cut = scratch();
        writeFileSync(join(cut, "big.gguf"), "");
        truncateSync(join(cut, "big.gguf"), 2_000_000_000);
        await expect(load(1_100_000_000, cut)).rejects.toThrow("only 3.1 GB are free");
        await expect(load(1_200_000_001, cut)).rejects.toThrow("no net in a test");
        expect(asked).toHaveLength(2);
    });

    test("loads with the checksum, and takes away one part", async () => {
        const folder = scratch();
        const file = (path: string) => ({
            path,
            bytes: path.length,
            sha256: createHash("sha256").update(path).digest("hex"),
        });
        const loaded = createZonos3Store({
            dir: () => folder,
            sets: {
                speak: [file("a.gguf")],
                delivery: [file("e.gguf")],
                "full-sound": [file("d.gguf")],
                fingerprint: [file("b.gguf")],
                codes: [file("c.gguf")],
            },
            fetcher: async (url) => new TextEncoder().encode(url.split("/").at(-1)!).buffer as ArrayBuffer,
        });
        writeFileSync(join(folder, "b.gguf"), "cut");
        expect(loaded.missingBytes("fingerprint")).toBe(6);

        for (const set of ["speak", "fingerprint", "codes"] as const) {
            const said: number[] = [];
            await loaded.load(set, { onBytes: (done, total) => said.push(done / total) });
            expect([loaded.missingBytes(set), said.at(-1)]).toEqual([0, 1]);
        }

        const { size, parts, remove } = createZonos3Model(loaded);
        expect(parts.map(({ id }) => size(id))).toEqual([
            { whole: 6, here: 6, missing: 0 },
            { whole: 6, here: 0, missing: 6 },
            { whole: 6, here: 0, missing: 6 },
            { whole: 6, here: 6, missing: 0 },
            { whole: 6, here: 6, missing: 0 },
        ]);
        await remove("codes");
        expect([size("codes").here, readdirSync(folder).sort()]).toEqual([0, ["a.gguf", "b.gguf"]]);
        expect(() => size("tail")).toThrow('no part "tail"');
    });
});
