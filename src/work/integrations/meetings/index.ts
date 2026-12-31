/**
 * Next steps of recorded meetings. The app that recorded a meeting writes them into its summary, so no model reads
 * anything here, and `personal` keeps it so: the compiler refuses a finding of this source that a model must judge.
 */
import type { NextStepsReader, RecordedMeeting, RecordedSummary } from "@app/meetings/lib/next-steps";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Finding, Integration, WithheldReason } from "@genesiscz/utils/work/integrations/types";
import { z } from "zod";

const settingsSchema = z.strictObject({
    /** The owner's names in the summaries. Empty: the person whose account made the recording. */
    me: z.array(z.string().min(1)).default([]),
    /** The next step of somebody else: counted only, or an item that waits for them. */
    others: z.enum(["skip", "wait"]).default("skip"),
});
type Settings = z.output<typeof settingsSchema>;

interface Raw extends Omit<RecordedMeeting, "summary"> {
    record: string;
    /** null: the record keeps no copy, or its project is not one that the owner named and the copy was not opened. */
    summary: RecordedSummary | null;
}

/** Case, spaces and punctuation make no other step. The summary numbers nothing, so the words are the id. */
function stepHash(text: string): string {
    const words = text
        .normalize("NFC")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu);
    return new Bun.CryptoHasher("sha256")
        .update(words?.join(" ") ?? "")
        .digest("hex")
        .slice(0, 16);
}

function stepsOf(raw: Raw, { me, others }: Settings): Finding<never, "personal">[] {
    const { record, recording, parts, title, start, summary } = raw;
    const withheld = (id: string, why: WithheldReason) => ({ kind: "withheld", id, why }) as const;

    if (recording === null || summary === null) {
        return [withheld(record, "no-copy")];
    }

    if (summary.steps === null) {
        return [withheld(recording, "no-summary")];
    }

    return summary.steps.map(({ text, who }) => {
        const hash = stepHash(text);
        const id = `${recording}#${hash}`;

        if (me.length === 0 && !summary.accountKnown) {
            return withheld(id, "owner-not-known");
        }

        if (who === null) {
            return withheld(id, "unknown-person");
        }

        const mine = me.length > 0 ? me.some((name) => sameName(name, who.name)) : who.account;

        if (!mine && others === "skip") {
            return withheld(id, "another-person");
        }

        return {
            kind: "item",
            id,
            formerly: parts.map((part) => `${part}#${hash}`),
            title: text,
            type: "todo",
            // The summary says it and cites no line, so there is no speaker and no quote. No link either: the one route
            // to a meeting plays its sound.
            said: { who: null, place: title, quote: null, link: null, remote: null, at: start },
            ...(mine ? {} : { waitsFor: who.name }),
        };
    });
}

/** The meetings tool loads on the first read only: every `tools work` command imports this file. */
const meetingsTool = async () => (await import("@app/meetings/lib/next-steps")).nextStepsReader();

export function meetingsIntegration(load: () => Promise<NextStepsReader> = meetingsTool): Integration<"meetings"> {
    return defineIntegration({
        id: "meetings",
        label: "Meetings",
        glyph: "meeting",
        privacy: "personal",
        settings: settingsSchema,
        reads: {
            everyMinutes: 5,
            scopes: "named",
            cursor: z.strictObject({ changedMs: z.number(), id: z.string() }),
            async read({ cursor, named, limit }) {
                const reader = await load();
                const { records, more } = reader.changed(cursor, limit);
                const things = records.flatMap((after) => {
                    const meeting = reader.meeting(after.id);

                    if (meeting === null) {
                        return [];
                    }

                    const { project, recording, start } = meeting;
                    const open = project !== null && named.has(project);
                    const raw: Raw = { ...meeting, record: after.id, summary: open ? meeting.summary() : null };
                    return [{ id: recording ?? after.id, after, scope: project, at: start, raw }];
                });
                return { kind: "page", things, end: records.at(-1) ?? null, more };
            },
            find: stepsOf,
        },
    });
}
