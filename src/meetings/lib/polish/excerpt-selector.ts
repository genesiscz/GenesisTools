import { z } from "zod";
import { limits } from "../compute/contract";
import {
    type AutomaticPolishInput,
    type AutomaticPolishResult,
    buildAutomaticPolished,
    validateAutomaticClaims,
} from "./automatic";

const MAX_PASSAGES = 12;
const MAX_PASSAGE_BYTES = 480;
const MAX_TOTAL_BYTES = limits.excerptBytes;
const COMPARISON_TIMEOUT_MS = 2_000;

interface SelectionPassage {
    id: string;
    text: string;
}

interface ExcerptSelectionBinding {
    languages: readonly string[];
    select(input: { passages: readonly SelectionPassage[]; signal: AbortSignal }): Promise<unknown>;
}

const choicesSchema = z
    .array(z.strictObject({ id: z.string().max(12), choice: z.enum(["keep", "unknown"]) }))
    .max(MAX_PASSAGES);
type Choices = z.infer<typeof choicesSchema>;

interface SelectionReceipt {
    document: AutomaticPolishResult;
    offered: number;
    textBytes: number;
}

type SelectionResult = SelectionReceipt &
    (
        | { status: "compared"; choices: Choices }
        | {
              status: "fallback";
              reason:
                  | "cancelled"
                  | "deadline"
                  | "language-unavailable"
                  | "no-passages"
                  | "binding-failed"
                  | "invalid-reply"
                  | "invalid-source";
          }
    );

function boundedPassages(document: AutomaticPolishResult): { passages: SelectionPassage[]; textBytes: number } {
    const passages: SelectionPassage[] = [];
    const seen = new Set<number>();
    let textBytes = 0;
    for (const claim of document.claims) {
        if (claim.kind === "question" || claim.kind === "glossary" || seen.has(claim.citation.line)) {
            continue;
        }
        const bytes = Buffer.byteLength(claim.quote);
        if (bytes > MAX_PASSAGE_BYTES || textBytes + bytes > MAX_TOTAL_BYTES) {
            continue;
        }
        seen.add(claim.citation.line);
        textBytes += bytes;
        passages.push({ id: `p${passages.length + 1}`, text: claim.quote });
        if (passages.length >= MAX_PASSAGES) {
            break;
        }
    }
    return { passages, textBytes };
}

/** Comparison only. A bounded selector can mark a bounded numbered excerpt keep or unknown. */
export async function compareExcerptSelection(options: {
    input: AutomaticPolishInput;
    language: string;
    signal: AbortSignal;
    binding: ExcerptSelectionBinding;
}): Promise<SelectionResult> {
    const { input, language, binding } = options;
    const document = buildAutomaticPolished(input);
    const { passages, textBytes } = boundedPassages(document);
    const base = { document, offered: passages.length, textBytes };
    if (options.signal.aborted) {
        return { ...base, status: "fallback", reason: "cancelled" };
    }
    if (!binding.languages.includes(language)) {
        return { ...base, status: "fallback", reason: "language-unavailable" };
    }
    if (passages.length === 0) {
        return { ...base, status: "fallback", reason: "no-passages" };
    }
    if (validateAutomaticClaims(input, document.claims).length > 0) {
        return { ...base, status: "fallback", reason: "invalid-source" };
    }

    const signal = AbortSignal.any([options.signal, AbortSignal.timeout(COMPARISON_TIMEOUT_MS)]);
    const offeredIds = new Set(passages.map(({ id }) => id));
    const { promise: aborted, resolve } = Promise.withResolvers<null>();
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    try {
        // Supply a copy. The binding does not own the original claims or their provenance.
        const reply: unknown = await Promise.race([
            aborted,
            binding.select({ passages: passages.map((passage) => ({ ...passage })), signal }),
        ]);
        if (signal.aborted) {
            return { ...base, status: "fallback", reason: options.signal.aborted ? "cancelled" : "deadline" };
        }
        if (!Array.isArray(reply) || reply.length !== offeredIds.size) {
            return { ...base, status: "fallback", reason: "invalid-reply" };
        }
        const parsed = choicesSchema.safeParse(reply);
        if (!parsed.success || parsed.data.some(({ id }) => !offeredIds.delete(id))) {
            return { ...base, status: "fallback", reason: "invalid-reply" };
        }
        return { ...base, status: "compared", choices: parsed.data };
    } catch (_error) {
        // Never log a thrown reply, which may contain a private excerpt.
        const reason = options.signal.aborted ? "cancelled" : signal.aborted ? "deadline" : "binding-failed";
        return { ...base, status: "fallback", reason };
    } finally {
        signal.removeEventListener("abort", onAbort);
    }
}
