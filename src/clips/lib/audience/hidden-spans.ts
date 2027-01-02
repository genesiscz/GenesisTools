import type { FactsFile } from "../facts";
import type { ClipContext, HiddenSpan, ProposalsFile } from "../proposals";
import { hiddenIn, isHiding, mutedBy } from "./rude-words";
import { saidFinder } from "./said-rudely";

const textOf = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * What the hidden words of a list take from the voice, and what is written there. The mutes that they made themselves are
 * taken out of `muted`: when one of them goes, the word must not count as muted any more. `list` is the clip's own one, also
 * for the clip in another shape.
 */
export function soundsHidden(
    context: Pick<ClipContext, "muted" | "streamer" | "swears">,
    list: Pick<ProposalsFile, "proposals" | "made">,
    facts: FactsFile
): Pick<ClipContext, "muted" | "hidden"> {
    const own = new Set(
        Object.entries(list.made ?? {})
            .filter(([id]) => isHiding({ effect: id.replace(/-[\d.]+$/u, "") }))
            .flatMap(([, items]) => items.flatMap(({ kind, id }) => (kind === "mute" ? [id] : [])))
    );
    const saidAt = saidFinder(facts, context);
    const hidden = hiddenIn(list).flatMap((item): HiddenSpan[] => {
        const { letters, instead, span } = item.values ?? {};
        const wordSec = item.momentSec ?? item.atSec;
        const { text } = saidAt(wordSec + 0.001);
        return mutedBy(item).map((part) => ({
            ...part,
            ...{ wordSec, text, isWhole: span !== null && span !== undefined },
            letters: textOf(letters) ?? "dots",
            instead: textOf(instead),
        }));
    });
    return { muted: (context.muted ?? []).filter(({ id }) => id === undefined || !own.has(id)), hidden };
}
