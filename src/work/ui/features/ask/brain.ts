/** The calls of the ask page. `tools brain` runs behind this page's own server, also when the tab shows a joined store. */
import type { BrainMethodName } from "@app/brain/lib/api";
import type { BrainResults } from "@app/brain/lib/service";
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

/** A word without its ending, so that the mark also lands on another form of it. */
export const marksOf = (words: readonly string[]): string[] =>
    words.map((word) => (word.length > 5 ? word.slice(0, -2) : word));

/** The item behind a link to this page's own store. */
export const itemRefOf = (url: string | null): string | null =>
    url === null ? null : (/^http:\/\/127\.0\.0\.1:\d+\/item\/([^/?#]+)$/.exec(url)?.[1] ?? null);
