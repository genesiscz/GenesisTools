/** The calls of the ask page. `tools brain` runs behind this page's own server, also when the tab shows a joined store. */
import type { BrainMethodName } from "@app/brain/lib/api";
import type { BrainResults } from "@app/brain/lib/service";
import { highlightParts, type TextPart } from "@app/work/ui/features/views/search-model";
import { SafeJSON } from "@genesiscz/utils/json";

export type { BrainResults };

export async function callBrain<M extends BrainMethodName>(
    method: M,
    params: Record<string, unknown>,
    signal?: AbortSignal
): Promise<BrainResults[M]> {
    const response = await fetch(`/api/brain/call/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-work-surface": "web" },
        body: SafeJSON.stringify(params, { strict: true }),
        ...(signal ? { signal } : {}),
    });
    const body = (await response.json().catch(() => null)) as {
        data?: BrainResults[M];
        error?: string;
        fix?: string | null;
    } | null;

    if (!response.ok || body?.data === undefined) {
        throw new Error(
            [body?.error ?? `Ask works on the Mac that runs this page (${response.status}).`, body?.fix]
                .filter(Boolean)
                .join(" ")
        );
    }

    return body.data;
}

/** The text with the asked words marked whole, also where it holds another form of one. */
export function markedParts(text: string, words: readonly string[]): TextPart[] {
    const stems = words.map((word) => (word.length > 5 ? word.slice(0, -2) : word));
    const parts = highlightParts(text, stems);

    for (const [at, part] of parts.entries()) {
        const next = parts[at + 1];
        const ending = part.hit && next?.hit === false ? (/^\p{L}+/u.exec(next.text)?.[0] ?? "") : "";

        if (next !== undefined && ending !== "") {
            part.text += ending;
            next.text = next.text.slice(ending.length);
        }
    }

    return parts.filter(({ text: piece }) => piece !== "");
}

/** The item behind a link to this page's own store. */
export const itemRefOf = (url: string | null): string | null =>
    url === null ? null : (/^http:\/\/127\.0\.0\.1:\d+\/item\/([^/?#]+)$/.exec(url)?.[1] ?? null);
