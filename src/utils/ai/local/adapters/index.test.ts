import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import type { EmbeddingModel } from "ai";
import type { AccountEntry } from "../../config/schema";
import type { ProviderPlugin } from "../../providers/plugin-types";
import { ArtifactStore, HfSource } from "../artifacts";
import { createSupertonic } from "../runtimes/sherpa/supertonic";
import { descriptorsFor, localPlugins, modelStatesFor } from "./index";

function account(provider: string): AccountEntry {
    return {
        id: "acc_local_test",
        name: "local-test",
        provider,
        enabled: true,
        billing: { mode: "free" },
        credentials: {},
        useEnvApiKey: false,
    };
}

/** ai's EmbeddingModel is `string | EmbeddingModelV3`; only the object form has ids. */
function describeModel(model: EmbeddingModel | undefined): { modelId: string; provider: string } | undefined {
    if (!model || typeof model === "string") {
        return undefined;
    }

    return { modelId: model.modelId, provider: model.provider };
}

/**
 * Drive one real embed through the binding and report the URL it called.
 *
 * Asserting on the URL rather than reading a field is the point: `baseUrl` is
 * private to the runtime, and what matters is where the request actually goes.
 */
async function embedTarget(model: EmbeddingModel | undefined): Promise<string> {
    if (!model || typeof model === "string") {
        throw new Error("expected an embedding model object");
    }

    const original = globalThis.fetch;
    let called = "";

    globalThis.fetch = (async (input: string | URL | Request) => {
        called = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;

        return new Response(SafeJSON.stringify({ embeddings: [[0.1, 0.2]] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
        });
    }) as typeof fetch;

    try {
        await model.doEmbed({ values: ["hello"] });
    } finally {
        globalThis.fetch = original;
    }

    return called;
}

function plugin(id: string): ProviderPlugin {
    const found = localPlugins.find((candidate) => candidate.id === id);

    if (!found) {
        throw new Error(`no local plugin ${id}`);
    }

    return found;
}

describe("local provider plugins", () => {
    test("cover every on-device runtime and need no credential", () => {
        expect(localPlugins.map((p) => p.id).sort()).toEqual([
            "coreml",
            "darwinkit",
            "local-hf",
            "macos",
            "ollama",
            "supertonic",

            "zonos3",
        ]);

        for (const candidate of localPlugins) {
            expect(candidate.kind).toBe("local");
            expect(candidate.credential.fields).toEqual([]);
            expect(candidate.credential.envKeys).toEqual([]);
        }
    });

    test("binding an embedding runtime is lazy and cached per model", async () => {
        const binding = await plugin("local-hf").bind({ account: account("local-hf") });

        expect(binding.embedding).toBeDefined();

        const first = binding.embedding?.("Xenova/all-MiniLM-L6-v2");
        const second = binding.embedding?.("Xenova/all-MiniLM-L6-v2");

        expect(describeModel(first)).toEqual({
            modelId: "Xenova/all-MiniLM-L6-v2",
            provider: "local-hf",
        });
        // Same runtime behind both, so a second call loads no second model.
        expect(describeModel(second)).toEqual(describeModel(first));

        binding.dispose?.();
    });

    /**
     * The failure this pins is a silent one: asking a local runtime for chat used
     * to return whatever the caller assumed, so the error must name what the
     * provider actually does.
     */
    test("asking a local runtime for a chat model fails with what it does support", async () => {
        const binding = await plugin("coreml").bind({ account: account("coreml") });

        expect(() => binding.language("anything")).toThrow(/coreml has no chat model/);
        expect(() => binding.language("anything")).toThrow(/embed/);
    });

    /**
     * Capability-based selection routes a task to a plugin and then asks the
     * binding for the model. Declaring a verb the binding cannot serve therefore
     * turns "pick a provider" into a throw at the point of use, so every declared
     * capability must have a matching accessor on the binding.
     */
    test("no plugin declares a capability its binding cannot serve", async () => {
        const accessorFor: Record<string, (b: Awaited<ReturnType<ProviderPlugin["bind"]>>) => unknown> = {
            embed: (b) => b.embedding,
            transcribe: (b) => b.transcription,
            tts: (b) => b.speech,
        };

        for (const candidate of localPlugins) {
            const binding = await candidate.bind({ account: account(candidate.id) });

            for (const capability of candidate.capabilities) {
                const accessor = accessorFor[capability];

                // `classify`/`sentiment` are served off the runtime directly, not
                // through a binding accessor, so they have nothing to check here.
                if (accessor) {
                    expect(accessor(binding)).toBeDefined();
                }

                // Whatever the capability, it must not be one that needs the
                // language accessor, because no local runtime has one yet.
                expect(["summarize", "translate", "chat"]).not.toContain(capability);
            }

            binding.dispose?.();
        }
    });

    test("an ollama account reaches its own endpoint, not the localhost default", async () => {
        const remote = { ...account("ollama"), endpoint: "http://ollama.lan:11434" };
        const binding = await plugin("ollama").bind({ account: remote });
        const model = binding.embedding?.("nomic-embed-text");

        expect(describeModel(model)).toEqual({ modelId: "nomic-embed-text", provider: "ollama" });
        expect(await embedTarget(model)).toBe("http://ollama.lan:11434/api/embed");

        binding.dispose?.();
    });

    test("an ollama account with no endpoint keeps the localhost default", async () => {
        const binding = await plugin("ollama").bind({ account: account("ollama") });

        expect(await embedTarget(binding.embedding?.("nomic-embed-text"))).toBe("http://localhost:11434/api/embed");

        binding.dispose?.();
    });

    test("macos declares tts and nothing else, and has no embedder", async () => {
        const macos = plugin("macos");

        expect([...macos.capabilities]).toEqual(["tts"]);

        const binding = await macos.bind({ account: account("macos") });
        expect(binding.embedding).toBeUndefined();
    });

    test("dispose tears down every runtime the binding created", async () => {
        const binding = await plugin("ollama").bind({ account: account("ollama") });

        binding.embedding?.("nomic-embed-text");
        binding.embedding?.("mxbai-embed-large");

        // Nothing to assert beyond it being safe to call twice: the runtimes are
        // real objects, and a double dispose is what a `finally` block produces.
        expect(() => {
            binding.dispose?.();
            binding.dispose?.();
        }).not.toThrow();
    });
});

describe("descriptor-driven model listing", () => {
    test("every plugin's models come from the catalogue, keyed by provider", () => {
        expect(descriptorsFor("local-hf").every((d) => d.provider === "local-hf" && d.task === "embed")).toBe(true);
        expect(descriptorsFor("coreml").map((d) => d.id)).toEqual(["coreml-contextual"]);
        expect(descriptorsFor("darwinkit").map((d) => d.id)).toEqual(["darwinkit"]);
        expect(descriptorsFor("macos")).toEqual([]);
    });

    test("transformers.js models each carry the hf artifact the store resolves", () => {
        for (const descriptor of descriptorsFor("local-hf")) {
            expect(descriptor.runtime).toBe("transformers-js");
            expect(descriptor.artifacts).toEqual([{ source: "hf", locator: descriptor.id }]);
        }
    });

    test("cached-state is resolved through the artifact store, not guessed", async () => {
        const base = mkdtempSync(join(tmpdir(), "adapters-"));
        const hubDir = join(base, "hub");
        const downloaded = "Xenova/all-MiniLM-L6-v2";
        mkdirSync(join(hubDir, `models--${downloaded.replace(/\//g, "--")}`), { recursive: true });
        writeFileSync(join(hubDir, `models--${downloaded.replace(/\//g, "--")}`, "model.onnx"), Buffer.alloc(4));

        try {
            const store = new ArtifactStore({ root: join(base, "local-models"), hf: new HfSource(hubDir) });
            const states = await modelStatesFor("local-hf", store);
            const byId = new Map(states.map((s) => [s.descriptor.id, s.cached]));

            expect(byId.get(downloaded)).toBe(true);
            expect(byId.get("Xenova/multilingual-e5-small")).toBe(false);
            expect(states.length).toBe(descriptorsFor("local-hf").length);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    test("models with no artifacts of ours count as cached — nothing to download", async () => {
        const base = mkdtempSync(join(tmpdir(), "adapters-builtin-"));

        try {
            const store = new ArtifactStore({ root: base, hf: new HfSource(join(base, "hub")) });

            expect(await modelStatesFor("coreml", store)).toEqual([
                { descriptor: descriptorsFor("coreml")[0], cached: true },
            ]);
            expect(await modelStatesFor("darwinkit", store)).toEqual([
                { descriptor: descriptorsFor("darwinkit")[0], cached: true },
            ]);
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });
});

describe("supertonic", () => {
    const bytes = (text: string) => new TextEncoder().encode(text);
    const contents: Record<string, Uint8Array> = {
        LICENSE: bytes("licence"),
        "onnx/unicode_indexer.json": bytes("[7,8,9]"),
        "voice_styles/F1.json": bytes(
            '{"style_ttl":{"dims":[1,1,2],"data":[[[1,2]]]},"style_dp":{"dims":[1,1,1],"data":[[[3]]]}}'
        ),
        "voice_styles/M1.json": bytes(
            '{"style_ttl":{"dims":[1,1,2],"data":[[[4,5]]]},"style_dp":{"dims":[1,1,1],"data":[[[6]]]}}'
        ),
    };
    const files = Object.entries(contents).map(([path, data]) => ({
        path,
        bytes: data.length,
        sha256: createHash("sha256").update(data).digest("hex"),
    }));

    function fake() {
        const dir = mkdtempSync(join(tmpdir(), "supertonic-"));
        const fetched: string[] = [];
        const asked: unknown[] = [];
        let engines = 0;
        const model = createSupertonic({
            dir: () => dir,
            files,
            fetcher: async (url) => {
                const path = url.split(/\/resolve\/[0-9a-f]+\//)[1] ?? "";
                fetched.push(path);
                return new Response(Buffer.from(contents[path]!));
            },
            sherpa: () => ({
                GenerationConfig: class {
                    constructor(readonly options: unknown) {}
                },
                OfflineTts: {
                    createAsync: async () => {
                        engines++;
                        return {
                            generateAsync: async (request) => {
                                asked.push((request.generationConfig as { options: unknown }).options);
                                return { samples: new Float32Array([0, 0.5]), sampleRate: 44_100 };
                            },
                        };
                    },
                },
            }),
        });
        return { dir, fetched, asked, model, engines: () => engines };
    }

    const ask = { text: "Mrak.", voice: "M1", language: "cs" };

    test("without the files it says what is missing and downloads nothing by itself", async () => {
        const { dir, fetched, model } = fake();

        try {
            expect(model.present()).toBe(false);
            await expect(model.speak(ask)).rejects.toThrow(/not on this Mac yet. It is .*voice-model/);
            expect(fetched).toEqual([]);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("a load says how far it is inside a file, not only between files", async () => {
        const dir = mkdtempSync(join(tmpdir(), "supertonic-progress-"));
        const halves = (data: Uint8Array) =>
            new ReadableStream<Uint8Array>({
                start(controller) {
                    controller.enqueue(data.slice(0, 1));
                    controller.enqueue(data.slice(1));
                    controller.close();
                },
            });
        const model = createSupertonic({
            dir: () => dir,
            files,
            fetcher: async (url) => new Response(halves(contents[url.split(/\/resolve\/[0-9a-f]+\//)[1] ?? ""]!)),
        });
        const total = files.reduce((sum, { bytes }) => sum + bytes, 0);
        const said: number[] = [];

        try {
            await model.load({ onBytes: (done, of) => said.push(of === total ? done : -1) });
            expect(said[0]).toBe(1);
            expect(said).toEqual([...said].sort((a, b) => a - b));
            expect(said.at(-1)).toBe(total);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("a load fetches each file, replaces a cut one, and one engine speaks with the converted files", async () => {
        const { dir, fetched, asked, model, engines } = fake();

        try {
            await model.load();
            expect(model.present()).toBe(true);
            writeFileSync(join(dir, "LICENSE"), "lic");
            expect(model.present()).toBe(false);
            await model.load();
            expect(fetched).toEqual([...files.map(({ path }) => path), "LICENSE"]);

            const [first] = await Promise.all([model.speak(ask), model.speak({ ...ask, voice: "F1" })]);
            expect(first.sampleRate).toBe(44_100);
            expect(engines()).toBe(1);
            expect(asked).toEqual([
                { sid: 1, speed: 1.05, numSteps: 8, extra: { lang: "cs" } },
                { sid: 0, speed: 1.05, numSteps: 8, extra: { lang: "cs" } },
            ]);
            const indexer = new Int32Array(new Uint8Array(readFileSync(join(dir, "unicode_indexer.bin"))).buffer);
            expect([...indexer]).toEqual([7, 8, 9]);
            const styles = new Uint8Array(readFileSync(join(dir, "voice.bin"))).buffer;
            expect([...new BigInt64Array(styles, 0, 6)].map(Number)).toEqual([2, 1, 2, 2, 1, 1]);
            expect([...new Float32Array(styles, 48)]).toEqual([1, 2, 4, 5, 3, 6]);
            await expect(model.speak({ ...ask, voice: "X9" })).rejects.toThrow("no voice X9");
            await expect(model.speak({ ...ask, language: "de" })).rejects.toThrow("not de");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("tools say does not find it: the voices are for media orders only", () => {
        expect([...plugin("supertonic").capabilities]).toEqual([]);
        expect(plugin("supertonic").media?.download?.present()).toBe(false);
    });
});
