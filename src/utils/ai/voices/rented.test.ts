import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentInstructionsError } from "@genesiscz/utils/ai/agent-instructions";
import { wavOfPcm16 } from "@genesiscz/utils/audio/wav";
import { env } from "@genesiscz/utils/env";
import type { NoticeInput } from "@genesiscz/utils/genesis-tools/areas/person/request";
import { SafeJSON } from "@genesiscz/utils/json";
import { type DeploymentFile, forgetDeployment, readDeployment, saveDeployment } from "../gpu/deployments";
import type { GpuDoor } from "../gpu/open";
import type { GpuCompany } from "../gpu/types";
import { assertPersonConsent, personConsent } from "./consent";
import { copyToGpu, gpuCopyQuestion, planGpuCopy } from "./copy";
import { copyAtDesk, gpuCopyPlanAtDesk, playRentedAtDesk, stopRentedAtDesk } from "./gpu-desk";
import { rentedRows } from "./gpu-rows";
import { forgetVoice } from "./learn";
import { voiceLearners } from "./learners";
import { getRecording, recordingDir } from "./recordings";
import { rentedNotice, speakRented } from "./rented";
import { sayVoiceOf } from "./say-voice";
import { gpuCopyPlanSchema } from "./schemas";
import { askToSend, type SendAskDeps } from "./send-ask";
import { copySend, SendNotAllowed, type SendQuestion, sendQuestion, takeBackSend } from "./sends";
import { getLearnedVoice, listLearnedVoices, saveVoice, voiceDir } from "./store";
import type { LearnedVoice } from "./types";
import { wakingNow } from "./waking";

const NOW = Date.parse("2027-01-15T12:00:00Z");
const home = process.env.GENESIS_TOOLS_HOME;
let folder = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "gt-rented-"));
    env.testing.set("GENESIS_TOOLS_HOME", folder);
});

afterEach(() => {
    if (home === undefined) {
        env.testing.unset("GENESIS_TOOLS_HOME");
    } else {
        env.testing.set("GENESIS_TOOLS_HOME", home);
    }

    rmSync(folder, { recursive: true, force: true });
});

function codesFile(frames: number): Uint8Array {
    let header = `{'descr': '<i4', 'fortran_order': False, 'shape': (${frames}, 10), }`;
    header = `${header.padEnd(118 - 1)}\n`;
    const head = Buffer.concat([
        Buffer.from([0x93]),
        Buffer.from("NUMPY\x01\x00"),
        Buffer.alloc(2),
        Buffer.from(header),
    ]);
    head.writeUInt16LE(header.length, 8);
    return Buffer.concat([head, Buffer.alloc(frames * 40)]);
}

function addVoice({ source, way = "codes" }: { source: "microphone" | "meetings"; way?: string }): LearnedVoice {
    const recordingId = "rec-one";
    mkdirSync(recordingDir(recordingId), { recursive: true });
    writeFileSync(
        join(recordingDir(recordingId), "recording.json"),
        SafeJSON.stringify({
            version: 1,
            id: recordingId,
            person: "Alice",
            owner: true,
            language: "cs",
            text: { full: "", from: "none" },
            recordedAt: "2027-01-01T00:00:00Z",
            savedAt: "2027-01-01T00:00:00Z",
            seconds: 12,
            sha256: "abc",
            sound: "sound.wav",
            consent: { kind: "own-voice", at: "2027-01-01T00:00:00Z" },
            source:
                source === "meetings"
                    ? { kind: "meetings", pieces: [{ meeting: "m1", line: "l1", fromSec: 0, toSec: 3 }] }
                    : { kind: "microphone" },
        })
    );
    const voice: LearnedVoice = {
        version: 1,
        id: "alice-exact-abc123",
        name: "Alice (exact)",
        provider: "zonos3",
        model: "zonos3-mini",
        way,
        language: "cs",
        learnedAt: "2027-01-01T00:00:00Z",
        recording: { sha256: "abc", seconds: 12, id: recordingId },
        consent: { by: "person", kind: "own-voice", at: "2027-01-01T00:00:00Z" },
    };
    saveVoice(voice, [{ name: "codes.npy", bytes: codesFile(20) }]);
    return voice;
}

const deployment = (more: Partial<DeploymentFile> = {}): DeploymentFile => ({
    version: 1,
    model: "zonos3-small",
    accountId: "acc_work",
    url: "https://work.modal.direct",
    idleSec: 60,
    monthLimitUsd: 30,
    startsSec: [],
    awake: null,
    month: { id: "2027-01", usd: 0 },
    ...more,
});

const company: GpuCompany = {
    id: "modal",
    title: "Modal",
    site: "modal.com",
    budget: { page: "", words: "" },
    usdPerSec: () => 0.001,
    missingProgram: async () => null,
    place: async () => "work/main",
    program: () => "abc",
    deploy: async () => {
        throw new Error("no");
    },
    find: async () => null,
    billUsd: async () => null,
    headers: () => ({}),
    remove: async () => {},
};

function door() {
    let time = NOW;
    const asked: string[] = [];
    const made: GpuDoor = {
        account: async () => ({ id: "acc_work", company, login: { callKey: "k" } }),
        company: async () => company,
        fetch: async (url) => {
            asked.push(new URL(url).pathname);
            time += 500;
            return new Response(new Uint8Array(wavOfPcm16(Buffer.alloc(2000, 1), 1000)));
        },
        now: () => new Date(time),
        sleep: async (ms) => {
            time += ms;
        },
    };
    return { made, asked };
}

const agree = () => personConsent({ kind: "own-voice", sendsTo: "modal.com", agent: null });

async function copyOf(source: "microphone" | "meetings" = "microphone", way = "codes") {
    saveDeployment(deployment());
    const voice = addVoice({ source, way });
    const plan = await planGpuCopy({ id: voice.id, model: "zonos3-small", companyOf: async () => company });
    return { voice, plan };
}

describe("a copy of a voice for a rented GPU", () => {
    test("keeps the codes, the stand-in and where it goes", async () => {
        const { voice, plan } = await copyOf();
        expect(gpuCopyQuestion(plan)).toContain('sends the codes of the voice "Alice (exact)" to modal.com');
        const copy = copyToGpu({ plan, name: "modal-alice", consent: agree() });
        expect(copy).toMatchObject({
            provider: "gpu",
            model: "zonos3-small",
            way: "codes",
            consent: { sendsTo: "modal.com" },
            rented: { accountId: "acc_work", standIn: voice.id },
        });
        expect(existsSync(join(voiceDir(copy.id), "codes.npy"))).toBe(true);
        expect(sayVoiceOf("modal-alice")).toMatchObject({ provider: "gpu", voice: copy.id, account: null });
        expect(voiceLearners().some((learner) => learner.provider === "gpu")).toBe(false);
    });

    test("refuses a voice that is not exact", async () => {
        await expect(copyOf("microphone", "fingerprint")).rejects.toThrow("Only an exact voice");
    });

    test("only the yes of a person that names the site makes it", async () => {
        const { plan } = await copyOf();
        expect(() => personConsent({ kind: "own-voice", sendsTo: "modal.com", agent: "Claude Code" })).toThrow(
            AgentInstructionsError
        );
        const elsewhere = personConsent({ kind: "own-voice", agent: null });
        expect(() => copyToGpu({ plan, name: "x", consent: elsewhere })).toThrow("modal.com");
        expect(() => assertPersonConsent({ ...agree() }, "modal.com")).toThrow("consent of a person");
    });

    test("is forgotten on this Mac only", async () => {
        const { plan } = await copyOf();
        const copy = copyToGpu({ plan, name: "modal-alice", consent: agree() });
        await forgetVoice(copy.id);
        expect(sayVoiceOf("modal-alice")).toBeNull();
    });
});

describe("the window and a rented GPU", () => {
    const companyOf = async () => company;

    async function made() {
        const { plan, voice } = await copyOf();
        const copy = copyToGpu({ plan, name: "modal-alice", consent: agree() });
        return { voice, copy };
    }

    const standInSample = async () => ({ path: "/stand-in.wav", note: null });

    test("asks with the words of the copy and the price of a wake", async () => {
        const { voice } = await copyOf();
        const shown = await gpuCopyPlanAtDesk(voice.id, { companyOf });
        expect(shown.question).toContain("to modal.com");
        expect([shown.site, shown.name, shown.limitUsd]).toEqual(["modal.com", "modal-alice", 30]);
        expect(shown.wake).toEqual({ sec: 65, usd: 0.14 });
        await expect(copyAtDesk({ id: voice.id, name: "x", sendsTo: "elsewhere.com", companyOf })).rejects.toThrow(
            "another place"
        );
    });

    test("draws each state from the files of this Mac only", async () => {
        const { copy } = await made();
        const row = async (starting: { id: string; words: string } | null = null) =>
            (await rentedRows({ voices: [copy], starting, companyOf, now: new Date(NOW) })).get(copy.id);

        expect(await row()).toMatchObject({ state: "asleep", standIn: "Alice (exact)" });
        expect(await row({ id: copy.id, words: "The GPU starts" })).toMatchObject({ state: "starts" });

        const at = new Date(NOW).toISOString();
        saveDeployment(deployment({ awake: { since: at, lastUse: at } }));
        expect(await row()).toMatchObject({
            state: "awake",
            awakeUntil: new Date(NOW + 60_000).toISOString(),
        });

        saveDeployment(deployment({ month: { id: "2027-01", usd: 29.9 } }));
        expect((await row())?.words).toBe("At its limit. $29.90 of $30.00 used this month.");

        forgetDeployment("zonos3-small");
        expect(await row()).toMatchObject({ state: "not-set-up", wake: null });
    });

    test("play while it sleeps asks nothing of the GPU and says who spoke", async () => {
        const { copy } = await made();
        const { made: through, asked } = door();
        const said = await playRentedAtDesk({ id: copy.id, wake: false, door: through, standInSample });
        expect(said).toEqual({
            path: "/stand-in.wav",
            note: null,
            line: "The rented GPU sleeps, so Alice (exact) speaks on this Mac.",
        });
        expect(asked).toEqual([]);
    });

    test("wake and play starts it, speaks with the copy and leaves no start behind", async () => {
        const { copy } = await made();
        const { made: through, asked } = door();
        const said = await playRentedAtDesk({ id: copy.id, wake: true, door: through, standInSample });
        expect(asked).toEqual(["/health", "/v1/audio/speech"]);
        expect([existsSync(said.path), said.line, wakingNow()]).toEqual([true, null, null]);
    });

    test("a start is ended by the stop button", async () => {
        const { copy } = await made();
        const { made: through } = door();
        const starting: GpuDoor = {
            ...through,
            fetch: async () => new Response(null, { status: 503 }),
            sleep: async () => {
                stopRentedAtDesk();
            },
        };
        await expect(playRentedAtDesk({ id: copy.id, wake: true, door: starting, standInSample })).rejects.toThrow(
            "You stopped it."
        );
        expect(wakingNow()).toBeNull();
        // The company was asked to start, so the money of it is counted.
        expect(readDeployment("zonos3-small")?.month.usd).toBeGreaterThan(0);
    });

    test("a stop ends a pending start also after a play that wakes nothing", async () => {
        const { copy } = await made();
        const { made: through } = door();
        let isPressed = false;
        const starting: GpuDoor = {
            ...through,
            fetch: async () => new Response(null, { status: 503 }),
            sleep: async (ms) => {
                // The clock moves, so a stop that misses ends at the start limit and not never.
                await through.sleep(ms);

                if (!isPressed) {
                    isPressed = true;
                    await playRentedAtDesk({ id: copy.id, wake: false, door: through, standInSample });
                    stopRentedAtDesk();
                }
            },
        };
        await expect(playRentedAtDesk({ id: copy.id, wake: true, door: starting, standInSample })).rejects.toThrow(
            "You stopped it."
        );
    });
});

describe("a message in a voice of a rented GPU", () => {
    async function made() {
        const { plan } = await copyOf();
        copyToGpu({ plan, name: "modal-alice", consent: agree() });
        const voice = sayVoiceOf("modal-alice");

        if (!voice) {
            throw new Error("no copy");
        }

        return voice;
    }

    test("is spoken by the voice of this Mac while the GPU sleeps, and nothing is asked of it", async () => {
        const voice = await made();
        const { made: through, asked } = door();
        const said = await speakRented({ voice, text: "Done.", wake: false, mayStandIn: true, door: through });
        expect(said).toMatchObject({
            kind: "stand-in",
            standIn: { name: "Alice (exact)" },
            line: "[say] The rented GPU sleeps, so Alice (exact) speaks on this Mac. --wake starts it (about 65 s, about $0.14)",
        });
        expect(asked).toEqual([]);
    });

    test("never gives a file another voice", async () => {
        const voice = await made();
        const { made: through, asked } = door();
        const said = await speakRented({ voice, text: "Done.", wake: false, mayStandIn: false, door: through });
        expect(said).toMatchObject({ kind: "refused" });
        expect(said.kind === "refused" && said.line).toContain("Use --wake to start it.");
        expect(asked).toEqual([]);
    });

    test("sends no codes to another account than the copy was made for", async () => {
        const voice = await made();
        saveDeployment(
            deployment({
                accountId: "acc_other",
                awake: { since: new Date(NOW).toISOString(), lastUse: new Date(NOW).toISOString() },
            })
        );
        const { made: through, asked } = door();
        const said = await speakRented({ voice, text: "Done.", wake: true, mayStandIn: true, door: through });
        expect(said).toMatchObject({ kind: "stand-in", standIn: { name: "Alice (exact)" } });
        expect(said.kind === "stand-in" && said.line).toContain("Copy the voice again");
        expect(asked).toEqual([]);
        expect(await rentedNotice(voice, { wake: false })).toContain("Copy the voice again");
        const rows = await rentedRows({ voices: listLearnedVoices(), starting: null, companyOf: async () => company });
        expect(rows.get(voice.id)?.otherAccount).toContain("Copy the voice again");
    });

    test("wakes for one message only when asked", async () => {
        const voice = await made();
        const { made: through, asked } = door();
        const said = await speakRented({ voice, text: "Done.", wake: true, mayStandIn: false, door: through });
        expect(said.kind).toBe("spoken");
        expect(asked).toEqual(["/health", "/v1/audio/speech"]);
    });

    test("speaks with an awake GPU without --wake", async () => {
        const voice = await made();
        saveDeployment(
            deployment({ awake: { since: new Date(NOW).toISOString(), lastUse: new Date(NOW).toISOString() } })
        );
        const { made: through, asked } = door();
        const said = await speakRented({ voice, text: "Done.", wake: false, mayStandIn: true, door: through });
        expect(said.kind).toBe("spoken");
        expect(asked).toEqual(["/v1/audio/speech"]);
    });

    test("says in the foreground why the background will not use the GPU", async () => {
        const voice = await made();
        expect(await rentedNotice(voice, { wake: false })).toContain("so Alice (exact) speaks on this Mac");
        expect(await rentedNotice(voice, { wake: true })).toContain("Waking the rented GPU");
    });

    test("tools say --output fails instead of writing another voice", async () => {
        await made();
        const file = join(folder, "out.wav");
        const run = Bun.spawnSync(
            [
                process.execPath,
                join(import.meta.dir, "../../../say/index.ts"),
                "Done.",
                "--voice",
                "modal-alice",
                "--output",
                file,
            ],
            { env: { ...env.getProcessEnv(), GENESIS_TOOLS_HOME: folder }, timeout: 60_000 }
        );
        expect(run.exitCode).toBe(1);
        expect(run.stderr.toString()).toContain("Use --wake to start it.");
        expect(existsSync(file)).toBe(false);
    }, 90_000);
});

/** A command that an agent runs: the window is played here, and a terminal that it must never use. */
function agentAsks(status: "done" | "declined" | "pending") {
    const shown: NoticeInput[] = [];
    const deps: Partial<SendAskDeps> = {
        agent: () => "Claude Code",
        interactive: () => true,
        confirm: async () => {
            throw new Error("an agent never answers at the terminal");
        },
        window: async (notice) => {
            shown.push(notice);
            return { id: notice.id, status, reason: null };
        },
    };
    return { deps, shown };
}

async function speakWith(id: string, through: GpuDoor) {
    const voice = sayVoiceOf(id);

    if (!voice) {
        throw new Error("no copy");
    }

    return speakRented({ voice, text: "Done.", wake: true, mayStandIn: true, door: through });
}

describe("codes that need their own yes", () => {
    test("the pictures of the window ask in the words of the tool", async () => {
        const asks = SafeJSON.parse(readFileSync(join(import.meta.dir, "__fixtures__/asks.json"), "utf8"), {
            strict: true,
        });
        const { voice, plan } = await copyOf("meetings");
        const copy = gpuCopyPlanSchema.parse(asks.copy);
        expect(copy.question).toBe(gpuCopyQuestion(plan));
        expect(voice.name).toBe("Alice (exact)");

        const held = getRecording("rec-one");
        const pieces = ["m1", "m2", "m3"].map((meeting) => ({ meeting, line: "l1", fromSec: 0, toSec: 3 }));
        const record = {
            ...held,
            id: "alice-meetings-3d4e5f",
            seconds: 164,
            source: { kind: "meetings" as const, pieces },
        };
        const to = { site: "elevenlabs.io", accountId: "acc_work", accountName: "work" };
        expect(asks.send).toEqual([sendQuestion({ subject: { kind: "recording", record }, thing: "sound", to })]);
    });

    test("a voice from meetings: no yes, no copy; an agent opens the question and cannot answer it", async () => {
        const { plan } = await copyOf("meetings");
        const question = plan.send;

        if (!question) {
            throw new Error("nothing is asked");
        }

        expect(question.text).toContain("12 seconds of sound, with lines from 1 meeting. To: modal.com");
        expect(() => copyToGpu({ plan, name: "x", consent: agree() })).toThrow(SendNotAllowed);

        for (const status of ["declined", "pending"] as const) {
            const { deps, shown } = agentAsks(status);
            const answer = await askToSend(question, { deps });
            expect(answer.ok).toBe(false);
            expect(shown).toMatchObject([
                {
                    title: "Send it to modal.com?",
                    buttons: { confirm: "Send it to modal.com", decline: "Keep it here" },
                },
            ]);
        }

        expect(getRecording("rec-one").sends).toBeUndefined();
        expect(() => copyToGpu({ plan, name: "x", consent: agree() })).toThrow(SendNotAllowed);
        expect(listLearnedVoices()).toHaveLength(1);
    });

    test("with the yes the codes go, and taking it back stops them", async () => {
        const { plan } = await copyOf("meetings");
        const answer = await askToSend(plan.send as SendQuestion, { deps: agentAsks("done").deps });
        expect(answer.ok).toBe(true);
        const copy = copyToGpu({ plan, name: "modal-alice", consent: agree() });
        const { made, asked } = door();

        expect((await speakWith(copy.id, made)).kind).toBe("spoken");
        expect(asked).toContain("/v1/audio/speech");

        asked.length = 0;
        expect(takeBackSend({ kind: "recording", id: "rec-one" })).toBe(1);
        expect(await speakWith(copy.id, made)).toMatchObject({ kind: "stand-in" });
        expect(asked).toEqual([]);
        expect((await copySend(copy.id)).kind).toBe("ask");
    });

    test("a voice older than the library is asked about, and the yes stays with it", async () => {
        const { voice } = await copyOf();
        const older = { ...voice, recording: { sha256: "gone", seconds: 24 } };
        writeFileSync(join(voiceDir(voice.id), "voice.json"), SafeJSON.stringify(older));
        const plan = await planGpuCopy({ id: voice.id, model: "zonos3-small", companyOf: async () => company });

        expect(plan.send).toMatchObject({ subject: "voice", id: voice.id });
        expect(plan.send?.text).toContain("older than the library, so nobody knows where it was recorded");
        expect((await askToSend(plan.send as SendQuestion, { deps: agentAsks("done").deps })).ok).toBe(true);
        expect(getLearnedVoice(voice.id).sends).toMatchObject([{ site: "modal.com", accountId: "acc_work" }]);
        expect(copyToGpu({ plan, name: "x", consent: agree() }).rented?.gate).toEqual({ kind: "voice", id: voice.id });
    });
});
