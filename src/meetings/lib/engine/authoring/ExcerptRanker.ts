import { release } from "node:os";
import { isAbsolute } from "node:path";
import { sha256File } from "@genesiscz/utils/fs/hash";
import { sha256Json } from "@genesiscz/utils/hash";
import { localCompute } from "../../compute/local";
import { excerptBinding, type SelectionOptions, type Selector, selectionWorker } from "../../compute/selection";
import type { AutomaticPolishInput } from "../../polish/automatic";
import { compareExcerptSelection } from "../../polish/excerpt-selector";

export interface ExcerptRanker extends SelectionOptions {
    readonly language: string;
}

export type SelectionReport = { offered: number; textBytes: number } & (
    | { status: "compared"; selected: string[] }
    | { status: "fallback"; reason: string }
);

/** The observer receives only comparison keys. A ranking cannot rewrite a claim or add an owner. */
export class ExcerptTrial {
    constructor(private readonly ranker: ExcerptRanker) {}

    async compare(input: AutomaticPolishInput, signal: AbortSignal): Promise<SelectionReport> {
        try {
            const { language, profile } = this.ranker;
            const worker = selectionWorker({
                profile,
                approved: () => this.ranker.approved(),
                open: (s) => this.ranker.open(s),
            });
            const result = await compareExcerptSelection({
                input,
                language,
                signal,
                binding: excerptBinding({ compute: localCompute({ worker }), profile, languages: [language] }),
            });
            const counts = { offered: result.offered, textBytes: result.textBytes };
            if (result.status === "fallback") {
                return { ...counts, status: "fallback", reason: result.reason };
            }
            const selected = result.choices.filter((choice) => choice.choice === "keep").map((choice) => choice.id);
            return { ...counts, status: "compared", selected };
        } catch {
            return { status: "fallback", offered: 0, textBytes: 0, reason: "comparison-unavailable" };
        }
    }
}

const prompt = {
    en: "We agreed on the next step. I will follow up.",
    cs: "Dohodli jsme se na dalším kroku. Pošlu podklady.",
};

/** Rank up to three lines by sentence distance. Never acquire a missing helper or substitute a language. */
export class LocalExcerptRanker implements ExcerptRanker {
    readonly profile;
    constructor(
        readonly language: keyof typeof prompt,
        private readonly helper: string,
        private readonly digest: string
    ) {
        this.profile = {
            kind: "select" as const,
            id: "local-excerpts-v1",
            implementationHash: sha256Json([sha256File(import.meta.path), prompt[language]]),
            modelHashes: [sha256Json(["sentence", language, release(), digest])],
        };
    }

    approved() {
        return process.platform === "darwin" && isAbsolute(this.helper) && !!prompt[this.language];
    }

    async open(signal: AbortSignal): Promise<Selector> {
        const { GuardedDarwinKit } = await import("@genesiscz/utils/macos/darwinkit");
        signal.throwIfAborted();
        if (!this.approved() || sha256File(this.helper) !== this.digest) {
            throw new Error("Missing approved local sentence model helper");
        }
        const kit = new GuardedDarwinKit(
            { binary: this.helper, timeout: 1500 },
            { connectMs: 1500, replyGraceMs: 100 }
        );
        const stop = () => kit.close();
        signal.addEventListener("abort", stop, { once: true });
        return {
            id: this.profile.id,
            choose: async ({ candidates }) => {
                const scores = [];
                for (const { key, excerpt } of candidates) {
                    signal.throwIfAborted();
                    const { distance } = await kit.nlp.distance({
                        text1: prompt[this.language],
                        text2: excerpt,
                        language: this.language,
                        type: "sentence",
                    });
                    if (!Number.isFinite(distance) || distance < 0 || distance > 2) {
                        throw new Error("Invalid local sentence distance");
                    }
                    scores.push({ key, distance });
                }
                return scores
                    .sort((a, b) => a.distance - b.distance || a.key - b.key)
                    .slice(0, 3)
                    .map((s) => s.key);
            },
            dispose() {
                signal.removeEventListener("abort", stop);
                stop();
            },
        };
    }
}
