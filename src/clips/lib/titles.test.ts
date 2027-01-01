import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAnthropic } from "@ai-sdk/anthropic";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import { aiDataDir } from "@genesiscz/utils/ai/config/paths";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { AiUseStopped } from "@genesiscz/utils/ai/consent/open";
import type { ResolvedTarget } from "@genesiscz/utils/ai/core/types";
import { queryUsage } from "@genesiscz/utils/ai/usage/query";
import { SafeJSON } from "@genesiscz/utils/json";
import type { NotificationEvent } from "@genesiscz/utils/notifications/types";
import { projectPathFor, wholeProject, writeProject } from "@genesiscz/utils/recording-editor/project";
import { VaultKeyDeniedError } from "@genesiscz/utils/security/keyring/app-gate";
import { APICallError, generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { z } from "zod";
import { heldForLimit } from "./ai-uses";
import { saveClip } from "./clip";
import { acceptProposals, proposeForMovie } from "./clip-proposals";
import { hookText } from "./effects/hook-text";
import { saveFacts } from "./facts";
import { transcriptPathFor } from "./paths";
import { postCaption } from "./post-caption";
import { HeldError } from "./service/job-runners";
import { setProfilesDir } from "./settings";
import { contextWith, factsWith, heads, SOURCE, WEBCAM } from "./test-facts";
import { BadAnswerError, makeTitles, type TitleDoor, withoutViewers } from "./titles";
import { atLowEffort, onlyAnthropic, openTitleDoor, titleAccount } from "./titles-door";

const home = process.env.GENESIS_TOOLS_HOME;
let folder = "";
let movie = "";

beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), "clips-titles-"));
    process.env.GENESIS_TOOLS_HOME = join(folder, "home");
    mkdirSync(process.env.GENESIS_TOOLS_HOME);
    movie = join(folder, "streamer-a.mp4");
    writeFileSync(movie, "");
    writeFileSync(
        transcriptPathFor(movie),
        SafeJSON.stringify({
            segments: [
                { start: 0, end: 4, text: "Alice poslala nůž a já nevím proč." },
                { start: 4, end: 9, text: "Kámo, to sklo prasklo v troubě." },
                { start: 40, end: 44, text: "This line is after the clip." },
            ],
        })
    );
});

afterEach(() => {
    if (home === undefined) {
        delete process.env.GENESIS_TOOLS_HOME;
    } else {
        process.env.GENESIS_TOOLS_HOME = home;
    }

    rmSync(folder, { recursive: true, force: true });
});

function fakeDoor(answers: unknown[]) {
    const prompts: string[] = [];
    const door: TitleDoor = {
        provider: "anthropic-sub",
        model: "claude-test",
        effort: "low",
        ask: async ({ prompt }) => {
            prompts.push(prompt);
            const object = answers[prompts.length - 1];

            if (object instanceof Error) {
                throw object;
            }

            return { object, costUsd: 0.001 };
        },
    };
    return { prompts, open: async () => door };
}

const line = (text: string, lines: number[]) => ({ text, lines });
const good = {
    hooks: [line("Sklo prasklo v troubě", [2]), line("Kámo, co to je", [2]), line("Já nevím proč", [1])],
    title: line("Prasklé sklo v troubě", [2]),
};

function chatFile(): string {
    const path = join(folder, "chat.jsonl");
    writeFileSync(path, `${SafeJSON.stringify({ offsetSec: 1, user: "alice", text: "hi" })}\n`);
    return path;
}

function clipWith(chat: string | null) {
    return saveClip({
        version: 1,
        id: "twitch-1-1",
        title: "A night",
        streamer: "streamer-a",
        language: "cs",
        movie,
        durationSec: 30,
        source: { site: "twitch", url: "https://www.twitch.tv/videos/1", fromSec: 0, toSec: 30, chat },
        candidateId: null,
        createdAt: "2026-01-01T00:00:00.000Z",
    });
}

describe("makeTitles", () => {
    test("sends numbered lines without viewer names, checks the answer and saves it", async () => {
        const clip = clipWith(chatFile());
        const door = fakeDoor([good]);
        const { file, saved } = await makeTitles({ movie, clip, durationSec: 30, door: door.open });

        expect(door.prompts[0]).toContain("1| [name] poslala nůž");
        expect(door.prompts[0]).not.toContain("Alice");
        expect(door.prompts[0]).not.toContain("after the clip");
        expect(door.prompts[0]).not.toContain(folder);
        expect(saved).toBe(false);
        expect(file.calls).toBe(1);
        expect(file.hooks).toHaveLength(3);
        expect(file.title?.fromSec).toBe(4);

        const second = await makeTitles({
            movie,
            clip,
            durationSec: 30,
            door: async () => {
                throw new Error("a saved answer must not open the door");
            },
        });
        expect(second.saved).toBe(true);
    });

    test("asks once more for what fails and leaves out what is still wrong", async () => {
        const bad = {
            hooks: [line("jedna dvě tři čtyři pět šest sedm", [2]), line("Sklo prasklo", [9]), line("Kámo", [2])],
            title: line("x".repeat(61), [2]),
        };
        const still = { ...bad, title: line("Alice to poslala", [1]) };
        const door = fakeDoor([bad, still]);
        const { file } = await makeTitles({ movie, clip: clipWith(chatFile()), durationSec: 30, door: door.open });

        expect(door.prompts[1]).toContain("at most 6 are allowed");
        expect(file.calls).toBe(2);
        expect(file.hooks.map((hook) => hook.text)).toEqual(["Kámo"]);
        expect(file.title).toBeNull();
        expect(file.leftOut.map((item) => item.why).join()).toContain("line 9 is not in the clip");
    });

    test("marks a name that no line holds", async () => {
        const door = fakeDoor([{ ...good, title: line("Sklo a Megan Fox", [2]) }]);
        const { file } = await makeTitles({ movie, clip: null, durationSec: 30, door: door.open });

        expect(file.title?.unheardNames).toEqual(["Megan", "Fox"]);
        expect(file.hooks[0].unheardNames).toEqual([]);
    });

    test("saves nothing when no answer has the shape", async () => {
        const door = fakeDoor([new BadAnswerError("no shape"), new BadAnswerError("no shape")]);

        await expect(makeTitles({ movie, clip: null, durationSec: 30, door: door.open })).rejects.toThrow(
            "Nothing was saved"
        );
        expect(door.prompts).toHaveLength(2);
    });

    test("keeps the streamer's own name", () => {
        expect(withoutViewers(new Set(["alice"]), "Alice")("Alice poslala nůž")).toBe("Alice poslala nůž");
    });
});

describe("the door", () => {
    test("takes only a named Claude subscription", async () => {
        const account = (id: string, provider: string, mode: string) => ({
            id,
            name: id.slice(4),
            provider,
            billing: { mode },
            enabled: true,
            credentials: {},
        });
        const dir = aiDataDir();
        mkdirSync(dir, { recursive: true });
        const write = (app: Record<string, unknown>) =>
            writeFileSync(
                join(dir, "config.json"),
                SafeJSON.stringify({
                    version: 4,
                    accounts: [
                        account("acc_work", "anthropic-sub", "subscription"),
                        account("acc_paid", "anthropic", "metered"),
                        account("acc_other", "openai-sub", "subscription"),
                    ],
                    defaults: { account: {}, task: {}, app },
                })
            );

        write({});
        const none = await AiConfigStore.readOnly();
        expect(() => titleAccount(none, {})).toThrow("No account is named");
        expect(() => titleAccount(none, { setting: "paid" })).toThrow("never use an API key");
        expect(() => titleAccount(none, { flag: "other" })).toThrow("never use an API key");

        write({ claude: { chat: { model: "@account/acc_work" } } });
        expect(titleAccount(await AiConfigStore.readOnly(), {}).id).toBe("acc_work");
    });

    test("puts low effort on the request and reaches no other host", async () => {
        const bodies: string[] = [];
        const answer = async (_input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
            bodies.push(String(init?.body));
            return new Response(
                SafeJSON.stringify({
                    type: "message",
                    id: "m1",
                    model: "claude-sonnet-5-6",
                    role: "assistant",
                    content: [{ type: "text", text: "ok" }],
                    stop_reason: "end_turn",
                    usage: { input_tokens: 1, output_tokens: 1 },
                }),
                { headers: { "content-type": "application/json" } }
            );
        };
        const base = Object.assign(answer, { preconnect: fetch.preconnect });
        const provider = createAnthropic({ apiKey: "test", fetch: onlyAnthropic(base) });
        await generateText({ model: atLowEffort(provider("claude-sonnet-5-6")), prompt: "hi" });

        expect(SafeJSON.parse(bodies[0], { strict: true }).output_config.effort).toBe("low");

        const elsewhere = createAnthropic({
            apiKey: "test",
            baseURL: "http://127.0.0.1:1/v1",
            fetch: onlyAnthropic(base),
        });
        await expect(
            generateText({ model: elsewhere("claude-sonnet-5-6"), prompt: "hi", maxRetries: 0 })
        ).rejects.toThrow();
        expect(bodies).toHaveLength(1);
    });
});

describe("hook text and caption", () => {
    async function withTitles() {
        const clip = clipWith(null);
        await makeTitles({ movie, clip, durationSec: 30, door: fakeDoor([good]).open });
        return clip;
    }

    test("offers each saved hook as a version, and another one replaces the first in the edit", async () => {
        expect(hookText.propose(factsWith([]), contextWith())).toEqual([]);

        await withTitles();
        writeProject(projectPathFor(movie), wholeProject({ video: movie, durationUs: 30_000_000, ...SOURCE }));
        saveFacts({ ...factsWith(heads(0, 30, () => WEBCAM)), movie });
        const found = (await proposeForMovie(movie)).proposals.find((item) => item.effect === "hook-text");
        expect(found?.variants?.map((item) => item.title)).toEqual(good.hooks.map((hook) => hook.text));

        await acceptProposals(movie, [`${found?.id}:hook-1`]);
        await acceptProposals(movie, [`${found?.id}:hook-2`]);
        const { openProject } = await import("@app/recorder/lib/edit");
        const texts = (await openProject(movie)).project.texts ?? [];
        expect(texts.map((note) => note.text)).toEqual([good.hooks[1].text]);
    });

    test("builds the caption from the saved title, the profile's link and the programme's tags", async () => {
        const clip = await withTitles();
        const profiles = join(folder, "profiles");
        mkdirSync(profiles);
        writeFileSync(
            join(profiles, "streamer-a.json"),
            SafeJSON.stringify({
                slug: "streamer-a",
                name: "StreamerA",
                mainPlatform: "kick",
                platforms: [{ platform: "kick", url: "https://kick.com/streamer-a" }],
                clippingPolicy: {
                    verdict: "bounty",
                    program: {
                        name: "p",
                        rules: { hashtags: ["#streamera"], mentions: ["https://www.tiktok.com/@streamera"] },
                    },
                },
            })
        );
        await setProfilesDir(profiles);
        const channel = { id: "c", name: "C", scope: { kind: "mixed" as const }, accounts: [] };
        const result = await postCaption({ clip, channel, platform: "tiktok" });

        expect(result.caption).toBe(
            "Prasklé sklo v troubě\n\nStreamerA: https://kick.com/streamer-a\n\n@streamera #streamera"
        );
        expect(result.notes).toEqual([]);
    });
});

/** A dialog, two accounts and a model that are all invented; no credential and no network. */
function inventedAccounts(answer: "done" | "declined", bind: (name: string) => void = () => undefined) {
    const binds: string[] = [];
    const notices: NotificationEvent[] = [];
    const refusing = new Set<string>(["work"]);
    const accounts = ["work", "personal"].map(
        (name) =>
            ({
                id: `acc_${name}`,
                name,
                provider: "anthropic-sub",
                enabled: true,
                billing: { mode: "subscription" },
            }) as AccountEntry
    );
    const model = (name: string) =>
        new MockLanguageModelV4({
            doGenerate: async () => {
                if (refusing.has(name)) {
                    const at = { url: "https://api.anthropic.com", requestBodyValues: {} };
                    throw new APICallError({ message: "limit", statusCode: 429, ...at });
                }

                return {
                    content: [{ type: "text", text: '{"word":"glass"}' }],
                    finishReason: { unified: "stop", raw: "end_turn" },
                    usage: {
                        inputTokens: { total: 46, noCache: 36, cacheRead: 0, cacheWrite: 10 },
                        outputTokens: { total: 4, text: 4, reasoning: 0 },
                    },
                    warnings: [],
                };
            },
        });
    const deps = {
        accounts: async () => accounts,
        target: async (account: AccountEntry, id: string) =>
            ({
                account,
                model: { id },
                via: "test",
                plugin: {
                    id: "anthropic-sub",
                    kind: "subscription",
                    bind: async () => {
                        binds.push(account.name);
                        bind(account.name);
                        return { language: () => model(account.name) };
                    },
                },
            }) as unknown as ResolvedTarget,
        snapshots: async () => [],
        ask: async (request: { id: string }) => ({
            id: request.id,
            status: answer,
            reason: null,
            via: "app-window" as const,
            picked: ["acc_work", "acc_personal"],
            remember: "1h",
        }),
        notify: async (event: NotificationEvent) => {
            notices.push(event);
        },
    };
    return { binds, notices, deps };
}

const word = { system: "Name one word.", prompt: "A word.", schema: z.object({ word: z.string() }) };
const asked = {
    use: "titles" as const,
    purpose: "It writes a title.",
    sends: { sources: [], text: "Name one word." },
    counted: null,
    startedBy: { kind: "command" as const, command: "tools clips titles" },
};

describe("the account of the titles", () => {
    test("binds nothing before the yes", async () => {
        const { binds, deps } = inventedAccounts("declined");

        await expect(openTitleDoor({ ...asked, deps })).rejects.toBeInstanceOf(AiUseStopped);
        expect(binds).toEqual([]);
    });

    test("goes to the next account after a 429, tags the call and tells the tokens", async () => {
        const { binds, notices, deps } = inventedAccounts("done");
        const door = await openTitleDoor({ ...asked, deps });

        expect((await door.ask(word)).object).toEqual({ word: "glass" });
        await door.close?.();
        expect(binds).toEqual(["work", "personal"]);
        const { events } = queryUsage({ from: "2026-01-01T00:00:00.000Z", to: "2100-01-01T00:00:00.000Z" });
        // The refused call stands in the log too, with its reason and no tokens.
        expect(
            events.map(({ accountId, meta }) => [accountId, meta?.use, typeof meta?.run, typeof meta?.failed])
        ).toEqual([
            ["acc_work", "titles", "string", "string"],
            ["acc_personal", "titles", "string", "undefined"],
        ]);
        expect(notices).toHaveLength(1);
        expect(notices[0].message).toContain("50 tokens");
    });

    test("stops at a refused vault and tries no other account", async () => {
        const { binds, deps } = inventedAccounts("done", () => {
            throw new VaultKeyDeniedError("clips", "denied in the approval window");
        });
        const door = await openTitleDoor({ ...asked, deps });

        await expect(door.ask(word)).rejects.toBeInstanceOf(VaultKeyDeniedError);
        expect(binds).toEqual(["work"]);
    });

    test("holds a job of the app until the limit ends, and fails a person's job", () => {
        const until = new Date("2026-12-30T10:00:00.000Z");
        const stopped = new Error("no answer", { cause: new AiUseStopped("limit", "At its limit.", until) });
        const by = (kind: "app" | "person") => ({ kind, name: null, session: null });

        expect(heldForLimit(stopped, by("app"))).toBeInstanceOf(HeldError);
        expect(heldForLimit(stopped, by("person"))).toBe(stopped);
    });
});
