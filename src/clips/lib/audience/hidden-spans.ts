import type { ClipContext, HiddenSpan, ProposalsFile } from "../proposals";
import { hiddenIn, isBleep, mutedBy } from "./rude-words";

const textOf = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * What the hidden words of a list take from the voice, and what the captions write there. The mutes that they made
 * themselves are taken out of `muted`: when one of them goes, the word must not count as muted any more.
 */
export function soundsHidden(
    { muted = [] }: Pick<ClipContext, "muted">,
    file: ProposalsFile
): Pick<ClipContext, "muted" | "hidden"> {
    const own = new Set(
        Object.entries(file.made ?? {})
            .filter(([id]) => isBleep({ effect: id.replace(/-[\d.]+$/u, "") }))
            .flatMap(([, items]) => items.flatMap(({ kind, id }) => (kind === "mute" ? [id] : [])))
    );
    const hidden = hiddenIn(file).flatMap((item): HiddenSpan[] => {
        const { letters, instead, span } = item.values ?? {};
        return mutedBy(item).map((part) => ({
            ...part,
            wordSec: item.momentSec ?? item.atSec,
            isWhole: span !== null && span !== undefined,
            letters: textOf(letters) ?? "dots",
            instead: textOf(instead),
        }));
    });
    return { muted: muted.filter(({ id }) => id === undefined || !own.has(id)), hidden };
}
