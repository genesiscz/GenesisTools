import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AiConfigStore } from "@genesiscz/utils/ai/config/AiConfigStore";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { APPROVAL_TIMEOUT_MS } from "@genesiscz/utils/ai/gate/approve";
import { ai } from "@genesiscz/utils/ai/tasks/facade";
import { bookSpeech } from "@genesiscz/utils/ai/tasks/speech-booking";
import { queryUsage } from "@genesiscz/utils/ai/usage";
import { speakForSay } from "@genesiscz/utils/ai/voices/say-voice";
import { saveVoice } from "@genesiscz/utils/ai/voices/store";
import type { LearnedVoice } from "@genesiscz/utils/ai/voices/types";
import { env } from "@genesiscz/utils/env";
import {
    _resetMasterKeyProviders,
    _resetSecretsForTest,
    _setMasterKeyProvidersForTest,
    type MasterKeyProvider,
    secrets,
} from "@genesiscz/utils/security";
import {
    checkSayAccountCredential,
    checkSayCredential,
    findSayAccount,
    SayAccountError,
    sayAccountKey,
} from "./credential";
import { speakWithProfile } from "./speak";

// A copy: `mock.module` rewrites the live namespace, and the fake below calls the real execTool through it.
const realCli = { ...(await import("@genesiscz/utils/cli")) };

type ExecResult = Awaited<ReturnType<typeof realCli.execTool>>;

const gateRequests: Array<{ args: string[]; timeout: number | undefined }> = [];

mock.module("@genesiscz/utils/cli", () => ({
    ...realCli,
    // `tools ai gate request` waits for Touch ID in a child process. This one never answers, like a gate with nobody at
    // the Mac or a child that never exits: it settles only through the caller's deadline, the way execTool's timeout
    // settles a real child (collectOutput in src/utils/cli/tools.ts). Every other tool runs for real.
    execTool: (...[args, options]: Parameters<typeof realCli.execTool>): Promise<ExecResult> => {
        if (args[0] !== "ai" || args[1] !== "gate") {
            return realCli.execTool(args, options);
        }

        gateRequests.push({ args, timeout: options?.timeout });

        if (options?.timeout === undefined) {
            return new Promise<ExecResult>(() => {});
        }

        return Promise.resolve({ success: false, stdout: "", stderr: "", exitCode: 124, timedOut: true });
    },
}));

/** True when `work` settles within `ms`; false when it is still pending then. Leaves no timer behind. */
async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), ms);
    });

    try {
        return await Promise.race([work.then(() => true), late]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * `tools say` spawned by Genesis.app has no shell exports, so the xAI key must
 * come from an AI account. These tests walk the real path the CLI takes
 * (`checkSayCredential`, then `ai.synthesize`, which is what `speakCached` calls)
 * against a scratch home, a fake keyring and a fetch spy that THROWS, so no
 * test can spend a cloud request or touch the real keychain.
 */

const MASTER_KEY = randomBytes(32);
const ENV_KEY = "xai-fixture-from-env";
const VAULT_KEY = "xai-fixture-from-vault";
const OPENAI_VAULT_KEY = "openai-fixture-from-vault";
const KEY_VARIABLES = ["XAI_API_KEY", "X_AI_API_KEY", "OPENAI_API_KEY"] as const;

// The 401 is load-bearing: `shouldRetrySynthesize` treats it as final, so the
// engine does not sleep through three backoff attempts before failing.
const SPY_REFUSAL = "401 fetch spy: a test tried to reach a real provider";

interface SpiedRequest {
    url: string;
    authorization: string | null;
}

let requests: SpiedRequest[] = [];
let keyringReads = 0;
let envSnapshot: ReturnType<typeof env.testing.snapshot>;
const originalFetch = globalThis.fetch;

function fakeKeyring(): MasterKeyProvider[] {
    return [
        {
            id: "keychain",
            available: async () => true,
            get: async () => {
                keyringReads++;
                return MASTER_KEY;
            },
            getSync: () => {
                keyringReads++;
                return MASTER_KEY;
            },
            set: async () => {},
        },
    ];
}

function account(overrides: Partial<AccountEntry> & Pick<AccountEntry, "id" | "name">): AccountEntry {
    return {
        provider: "xai",
        enabled: true,
        billing: { mode: "metered" },
        credentials: {},
        useEnvApiKey: false,
        ...overrides,
    };
}

/** The layout the seeding migration leaves behind: an env-only account with no stored key. */
const ENV_ONLY = account({ id: "acc_env_only", name: "env-only", useEnvApiKey: ["XAI_API_KEY"] });

async function addAccounts(accounts: AccountEntry[]): Promise<void> {
    const store = await AiConfigStore.load();
    await store.mutate((data) => {
        data.accounts.push(...accounts);
    });
}

/**
 * Storing a fixture key reads the master key and caches it. Drop both caches so
 * the code under test starts the way a new `tools say` process does, and a
 * keyring read it makes is counted.
 */
function freshProcess(): void {
    _setMasterKeyProvidersForTest(fakeKeyring());
    _resetSecretsForTest();
    keyringReads = 0;
}

async function vaultAccount(args: { id: string; name: string; provider: string; key: string }): Promise<AccountEntry> {
    const ref = await (await secrets()).set(`ai/${args.id}/apiKey`, args.key);
    return account({ id: args.id, name: args.name, provider: args.provider, credentials: { apiKey: ref } });
}

beforeEach(() => {
    envSnapshot = env.testing.snapshot();

    // The developer's shell may export real keys; every case below decides its own.
    for (const name of KEY_VARIABLES) {
        env.testing.unset(name);
    }

    env.testing.set("GENESIS_TOOLS_HOME", mkdtempSync(join(tmpdir(), "gt-say-cred-")));
    freshProcess();
    AiConfigStore.invalidate();

    requests = [];
    gateRequests.length = 0;
    const spy = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        requests.push({ url, authorization: new Headers(init?.headers).get("authorization") });
        throw new Error(SPY_REFUSAL);
    };
    globalThis.fetch = Object.assign(spy, { preconnect: originalFetch.preconnect });
});

afterEach(() => {
    globalThis.fetch = originalFetch;
    AiConfigStore.invalidate();
    _resetMasterKeyProviders();
    _resetSecretsForTest();
    env.testing.restore(envSnapshot);
});

describe("tools say: the xAI key", () => {
    test("an exported XAI_API_KEY still speaks, exactly as before, with no vault read", async () => {
        env.testing.set("XAI_API_KEY", ENV_KEY);
        await addAccounts([ENV_ONLY]);

        const check = await checkSayCredential({ provider: "xai", fallback: false });
        expect(check).toEqual({ kind: "ok", accountId: ENV_ONLY.id });
        await expect(ai.synthesize("hello", { provider: "xai" })).rejects.toThrow(SPY_REFUSAL);

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe("https://api.x.ai/v1/tts");
        expect(requests[0].authorization).toBe(`Bearer ${ENV_KEY}`);
        expect(keyringReads).toBe(0);
    });

    test("with no variable exported, a key stored on an xai account speaks", async () => {
        await addAccounts([
            ENV_ONLY,
            await vaultAccount({ id: "acc_shop", name: "shop", provider: "xai", key: VAULT_KEY }),
        ]);
        freshProcess();

        const check = await checkSayCredential({ provider: "xai", fallback: false });
        expect(check).toEqual({ kind: "ok", accountId: "acc_shop" });
        await expect(ai.synthesize("hello", { provider: "xai" })).rejects.toThrow(SPY_REFUSAL);

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe("https://api.x.ai/v1/tts");
        expect(requests[0].authorization).toBe(`Bearer ${VAULT_KEY}`);
        expect(keyringReads).toBeGreaterThan(0);
    });

    test("with neither, it falls back to macos and names the command that fixes it", async () => {
        await addAccounts([ENV_ONLY]);

        const check = await checkSayCredential({ provider: "xai", fallback: true });

        expect(check.kind).toBe("fallback");
        if (check.kind !== "fallback") {
            return;
        }

        expect(check.line).toStartWith("[say] xai has no usable key, falling back to macos.");
        expect(check.line).toContain("no key in account env-only");
        expect(check.line).toContain(
            `printf '%s' "$XAI_API_KEY" | tools ai config account edit env-only --api-key-stdin`
        );
        expect(check.line).not.toContain("secret set");
        expect(check.line).not.toContain("\n");

        // The engine refuses on its own too, before any request leaves the process.
        await expect(ai.synthesize("hello", { provider: "xai" })).rejects.toThrow(/not available/);
        expect(requests).toHaveLength(0);
    });

    test("with neither and --no-fallback, it fails with the same fix command", async () => {
        const check = await checkSayCredential({ provider: "xai", fallback: false });

        expect(check.kind).toBe("fail");
        if (check.kind !== "fail") {
            return;
        }

        expect(check.line).toStartWith("[say] xai has no usable key.");
        expect(check.reason).toContain("no account and none of XAI_API_KEY, X_AI_API_KEY is set");
        expect(check.reason).toContain(
            `printf '%s' "$XAI_API_KEY" | tools ai config account add --provider xai --name xai --api-key-stdin`
        );
        expect(requests).toHaveLength(0);
    });

    test("macos needs no key and never consults the account ladder", async () => {
        expect(await checkSayCredential({ provider: "macos", fallback: false })).toEqual({ kind: "ok" });
        expect(keyringReads).toBe(0);
    });
});

describe("tools say: the OpenAI key", () => {
    test("with OPENAI_API_KEY unset, a key stored on an openai account reaches the engine", async () => {
        await addAccounts([
            await vaultAccount({ id: "acc_side", name: "side", provider: "openai", key: OPENAI_VAULT_KEY }),
        ]);
        freshProcess();

        const check = await checkSayCredential({ provider: "openai", fallback: false });
        expect(check).toEqual({ kind: "ok", accountId: "acc_side" });
        await expect(ai.synthesize("hello", { provider: "openai" })).rejects.toThrow(SPY_REFUSAL);

        expect(requests).toHaveLength(1);
        expect(requests[0].url).toBe("https://api.openai.com/v1/audio/speech");
        expect(requests[0].authorization).toBe(`Bearer ${OPENAI_VAULT_KEY}`);
    });

    test("an exported OPENAI_API_KEY with no account still reaches the engine", async () => {
        env.testing.set("OPENAI_API_KEY", "openai-fixture-from-env");

        await expect(ai.synthesize("hello", { provider: "openai" })).rejects.toThrow(SPY_REFUSAL);

        expect(requests[0].authorization).toBe("Bearer openai-fixture-from-env");
        expect(keyringReads).toBe(0);
    });
});

describe("tools say --account", () => {
    const SECOND_KEY = "xai-fixture-second-account";

    async function twoXaiAccounts(): Promise<void> {
        await addAccounts([
            await vaultAccount({ id: "acc_shop", name: "shop", provider: "xai", key: VAULT_KEY }),
            await vaultAccount({ id: "acc_work", name: "work", provider: "xai", key: SECOND_KEY }),
        ]);
        freshProcess();
    }

    test("the named account's key reaches the engine, not the provider's first account", async () => {
        await twoXaiAccounts();

        const account = await findSayAccount("work");
        const check = await checkSayAccountCredential({ account, fallback: false });

        expect(account.provider).toBe("xai");
        expect(check).toEqual({ kind: "ok", apiKey: SECOND_KEY, accountId: account.entry.id });
        await expect(ai.synthesize("hello", { provider: "xai", apiKey: SECOND_KEY })).rejects.toThrow(SPY_REFUSAL);
        expect(requests[0].authorization).toBe(`Bearer ${SECOND_KEY}`);
    });

    test("without an account the ladder still picks the first account (negative control)", async () => {
        await twoXaiAccounts();

        await expect(ai.synthesize("hello", { provider: "xai" })).rejects.toThrow(SPY_REFUSAL);
        expect(requests[0].authorization).toBe(`Bearer ${VAULT_KEY}`);
    });

    test("finds by id, and refuses unknown, disabled and non-speech accounts", async () => {
        await addAccounts([
            account({ id: "acc_side", name: "side", enabled: false }),
            account({ id: "acc_personal", name: "personal", provider: "anthropic-sub" }),
            ENV_ONLY,
        ]);

        expect((await findSayAccount("acc_env_only")).entry.name).toBe("env-only");
        await expect(findSayAccount("nobody")).rejects.toThrow('no AI account "nobody"');
        await expect(findSayAccount("side")).rejects.toThrow("is disabled");
        await expect(findSayAccount("personal")).rejects.toThrow("is anthropic-sub");
    });

    test("a gate-only account asks the gate and never reads the vault itself", async () => {
        const gated = account({ id: "acc_gated", name: "shop", tags: ["gate-only"] });
        const asked: string[] = [];
        const key = await sayAccountKey(
            { entry: gated, provider: "xai" },
            {
                requestGate: async (entry) => {
                    asked.push(entry.id);
                    return "xai-fixture-from-gate";
                },
                resolveKey: async () => {
                    throw new Error("a gate-only key must not be read directly");
                },
            }
        );

        expect(key).toBe("xai-fixture-from-gate");
        expect(asked).toEqual(["acc_gated"]);
    });

    test("an ordinary account never asks the gate", async () => {
        const key = await sayAccountKey(
            { entry: account({ id: "acc_work", name: "work" }), provider: "xai" },
            {
                requestGate: async () => {
                    throw new Error("an ordinary account must not ask the gate");
                },
                resolveKey: async () => "xai-fixture-direct",
            }
        );

        expect(key).toBe("xai-fixture-direct");
    });

    test("a refused gate falls back to macos, or fails with --no-fallback", async () => {
        const deps = {
            requestGate: async () => {
                throw new SayAccountError("denied: Access was denied");
            },
        };
        const gated = {
            entry: account({ id: "acc_gated", name: "shop", tags: ["gate-only"] }),
            provider: "xai" as const,
        };

        const soft = await checkSayAccountCredential({ account: gated, fallback: true, deps });
        const hard = await checkSayAccountCredential({ account: gated, fallback: false, deps });

        expect(soft.kind).toBe("fallback");
        expect(hard.kind).toBe("fail");
        expect(hard.kind === "fail" ? hard.line : "").toStartWith("[say] account shop has no usable key.");
    });

    test("a gate request that never answers ends at its deadline as a refused key, not a hang", async () => {
        const gated = {
            entry: account({ id: "acc_gated", name: "shop", tags: ["gate-only"] }),
            provider: "xai" as const,
        };
        const check = checkSayAccountCredential({ account: gated, fallback: true });

        expect(await settlesWithin(check, 400)).toBe(true);
        const result = await check;
        expect(result.kind).toBe("fallback");
        expect(result.kind === "fallback" ? result.reason : "").toContain("no answer within");
        expect(gateRequests).toHaveLength(1);
        // The deadline outlasts the approval window, so a slow Touch ID is not cut short.
        expect(gateRequests[0].timeout).toBeGreaterThan(APPROVAL_TIMEOUT_MS);
    });

    test("a spoken call books usage on the chosen account", async () => {
        const chosen = { entry: account({ id: "acc_work", name: "work" }), provider: "xai" as const };
        const day = new Date().toISOString().slice(0, 10);
        // Up to tomorrow, not a far year: queryUsage reads every day file in the range, and to 2999 that took 2.2 s of
        // synchronous reads alone and up to 9 s in a parallel run, past the 5 s test timeout.
        const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

        const booking = bookSpeech({ app: "say", provider: "xai", accountId: chosen.entry.id, text: "Hello" });
        booking.onRequest({ model: "xai-tts", characters: 5, ms: 12 });
        await booking.done();

        const result = queryUsage({ from: day, to: tomorrow, app: "say", accountId: "acc_work" });
        expect(result.events).toHaveLength(1);
        expect(result.events[0]).toMatchObject({
            provider: "xai",
            modelId: "xai-tts",
            meta: { kind: "tts", characters: 5, ms: 12 },
        });
    });
});

describe("speakWithProfile with a learned voice", () => {
    const learned = (voice: Pick<LearnedVoice, "id" | "provider" | "model" | "held">): void =>
        saveVoice(
            {
                version: 1,
                name: "Alice",
                way: "test",
                language: "cs",
                learnedAt: "2026-12-30T12:00:00.000Z",
                recording: { sha256: "0".repeat(64), seconds: 20 },
                consent: { by: "person", kind: "own-voice", at: "2026-12-30T12:00:00.000Z" },
                ...voice,
            },
            []
        );

    test("a voice of this Mac speaks for its profile, and the voice of macOS when it cannot", async () => {
        learned({ id: "alice-1", provider: "zonos3", model: "zonos3-mini" });
        await speakForSay({ app: "work", id: "alice-1" });
        const speak = spyOn(ai, "speak").mockResolvedValue(undefined);

        try {
            await speakWithProfile({ text: "Ahoj", app: "work" });
            expect(speak.mock.calls.map(([, how]) => [how?.provider, how?.voice, how?.language])).toEqual([
                ["zonos3", "alice-1", "auto"],
            ]);

            speak.mockRejectedValueOnce(new Error("The program is not here"));
            await speakWithProfile({ text: "Ahoj", app: "work" });
            expect(speak.mock.calls.slice(1).map(([, how]) => [how?.provider, how?.voice])).toEqual([
                ["zonos3", "alice-1"],
                ["local", undefined],
            ]);

            speak.mockImplementationOnce(async (_text, how) => {
                how?.onAudio?.();
                throw new Error("The sound stopped");
            });
            await expect(speakWithProfile({ text: "Ahoj", app: "work" })).rejects.toThrow("The sound stopped");
            expect(speak).toHaveBeenCalledTimes(4);
        } finally {
            speak.mockRestore();
        }
    });

    test("a copy for a rented GPU is heard also when the voice that stands in for it fails", async () => {
        learned({ id: "alice-mac", provider: "zonos3", model: "zonos3-mini" });
        saveVoice(
            {
                version: 1,
                id: "alice-rented",
                name: "Alice rented",
                provider: "gpu",
                model: "zonos3-small",
                way: "codes",
                language: "cs",
                learnedAt: "2026-12-30T12:00:00.000Z",
                recording: { sha256: "0".repeat(64), seconds: 20 },
                consent: { by: "person", kind: "own-voice", at: "2026-12-30T12:00:00.000Z" },
                rented: { accountId: "acc_gpu", standIn: "alice-mac" },
            },
            []
        );
        await speakForSay({ app: "work", id: "alice-rented" });
        const speak = spyOn(ai, "speak")
            .mockResolvedValue(undefined)
            .mockRejectedValueOnce(new Error("The program is not here"));

        try {
            await speakWithProfile({ text: "Ahoj", app: "work" });
            expect(speak.mock.calls.map(([, how]) => [how?.provider, how?.voice])).toEqual([
                ["zonos3", "alice-mac"],
                ["local", undefined],
            ]);
        } finally {
            speak.mockRestore();
        }
    });

    test("a voice that an account holds speaks with the key of that account, which books it", async () => {
        const key = "elevenlabs-fixture-from-vault";
        await addAccounts([await vaultAccount({ id: "acc_voice", name: "voice", provider: "elevenlabs", key })]);
        freshProcess();
        learned({
            id: "alice-2",
            provider: "elevenlabs",
            model: "eleven_v3",
            held: { accountId: "acc_voice", voiceId: "v_alice" },
        });
        await speakForSay({ app: "work", id: "alice-2" });
        const speak = spyOn(ai, "speak").mockImplementation(async (_text, how) => {
            how?.onRequest?.({ model: how.model ?? "", characters: 4, ms: 12 });
            how?.onAudio?.();
        });

        try {
            await speakWithProfile({ text: "Ahoj", app: "work" });
            const [, how] = speak.mock.calls[0] ?? [];
            expect([how?.provider, how?.voice, how?.apiKey]).toEqual(["elevenlabs", "v_alice", key]);
            expect(speak).toHaveBeenCalledTimes(1);
            const range = {
                from: new Date(Date.now() - 86_400_000).toISOString(),
                to: new Date(Date.now() + 86_400_000).toISOString(),
            };
            const { events } = queryUsage({ ...range, app: "say", accountId: "acc_voice" });
            expect(events).toMatchObject([{ provider: "elevenlabs", modelId: "eleven_v3" }]);
        } finally {
            speak.mockRestore();
        }
    });
});

describe("tools say: child processes", () => {
    // On the GitHub Linux runner (2026-10-14) the file lock under AiConfigStore asked `ps` for this process's command
    // and start time, and from then on every test of this file timed out at 20 s on a child whose exit never came.
    test("checking keys, finding an account and booking its usage start no child process", async () => {
        const spawnSync = spyOn(Bun, "spawnSync");
        const spawn = spyOn(Bun, "spawn");

        try {
            await addAccounts([
                ENV_ONLY,
                await vaultAccount({ id: "acc_work", name: "work", provider: "xai", key: VAULT_KEY }),
            ]);
            freshProcess();

            expect(await checkSayCredential({ provider: "xai", fallback: false })).toEqual({
                kind: "ok",
                accountId: "acc_work",
            });
            const work = await findSayAccount("work");
            expect(await checkSayAccountCredential({ account: work, fallback: false })).toEqual({
                kind: "ok",
                apiKey: VAULT_KEY,
                accountId: "acc_work",
            });
            const booking = bookSpeech({ app: "say", provider: "xai", accountId: work.entry.id, text: "Hello" });
            booking.onRequest({ model: "xai-tts", characters: 5, ms: 12 });
            await booking.done();

            expect(spawnSync).not.toHaveBeenCalled();
            expect(spawn).not.toHaveBeenCalled();
        } finally {
            spawnSync.mockRestore();
            spawn.mockRestore();
        }
    });
});
