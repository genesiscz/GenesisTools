import { existsSync, readFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { z } from "zod";
import type { FactOf, FactsFile } from "./facts";
import { factsOf } from "./facts";
import { wordMatcher } from "./words";

/** A message this long before the clip can still be the one that saw it coming. */
const BEFORE_SEC = 60;
const MAX_LINES = 1500;

const lineSchema = z.object({
    offsetSec: z.number(),
    type: z.string().optional(),
    user: z.object({ id: z.string().optional(), name: z.string() }).nullable().optional(),
    text: z.string(),
    emotes: z.array(z.object({ id: z.string().optional(), name: z.string() })).default([]),
});

export type ChatLineFact = FactOf<"chat-line">;

const round = (value: number) => Math.round(value * 1000) / 1000;

/**
 * Each viewer message of the clip and of the minute before it, at the time it was written. People are numbers, so no
 * name reaches the facts file.
 */
export function chatLineFacts({
    path,
    fromSec,
    toSec,
}: {
    path: string;
    fromSec: number;
    toSec: number;
}): ChatLineFact[] {
    if (!existsSync(path)) {
        return [];
    }

    const matcher = wordMatcher();
    const people = new Map<string, number>();
    const rows: z.infer<typeof lineSchema>[] = [];

    for (const raw of readFileSync(path, "utf8").split("\n")) {
        const parsed = raw ? lineSchema.safeParse(SafeJSON.parse(raw, { strict: true })) : null;

        if (!parsed?.success) {
            continue;
        }

        const { offsetSec, user, text, type } = parsed.data;
        const written = offsetSec >= fromSec - BEFORE_SEC && offsetSec < toSec;
        const human = user && !matcher.isBot(user.name);

        if (written && human && !text.startsWith("!") && (!type || type === "message" || type === "reply")) {
            rows.push(parsed.data);
        }
    }

    return rows
        .sort((a, b) => a.offsetSec - b.offsetSec)
        .slice(-MAX_LINES)
        .map((row) => {
            const who = row.user?.id ?? row.user?.name ?? "";
            const by = people.get(who) ?? people.size;
            people.set(who, by);
            const at = row.offsetSec - fromSec;
            // Rounding must not move a message out of its side of the start, or past the end of the clip.
            return {
                kind: "chat-line",
                atSec: at < 0 ? 0 : Math.max(0, Math.min(round(at), round(toSec - fromSec - 0.001))),
                ...(at < 0 ? { earlierSec: Math.max(0.001, round(-at)) } : {}),
                text: row.text,
                by,
                emotes: row.emotes.flatMap(({ id, name }) => (id ? [{ id, name }] : [])),
            };
        });
}

/** The messages written while the clip plays. */
export function liveLines(facts: FactsFile): ChatLineFact[] {
    return factsOf(facts, "chat-line").filter((line) => line.earlierSec === undefined);
}

/** Seconds into the clip; negative for a message from before it. */
export const writtenAt = (line: ChatLineFact) => (line.earlierSec === undefined ? line.atSec : -line.earlierSec);
