/**
 * Next steps of recorded meetings. The app that recorded a meeting writes them into its summary, so the steps that name the
 * owner need no model. One that the owner chose reads the steps that name nobody, and says how urgent the others are.
 */
import type { NextStepsReader, RecordedMeeting, RecordedSummary, RecordMark } from "@app/meetings/lib/next-steps";
import { isJsonParseError } from "@genesiscz/utils/json";
import { sameName } from "@genesiscz/utils/transcribe/speakers";
import { defineIntegration } from "@genesiscz/utils/work/integrations/define";
import type { Finding, Integration, Thing, WithheldReason } from "@genesiscz/utils/work/integrations/types";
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

const TASK = `Each row is a next step from the summary of a meeting, and "place" is the meeting.
mine is true when the words show that the owner has to do it. mine is false when the words name another person, when it is for the whole team, and when nothing shows who does it.`;

function stepsOf(raw: Raw, { me, others }: Settings): Finding<never>[] {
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

        const formerly = parts.map((part) => `${part}#${hash}`);
        // The summary says it and cites no line, so there is no speaker and no quote. No link either: the one route to a
        // meeting plays its sound.
        const said = { who: null, place: title, quote: null, link: null, remote: null, at: start };

        if (who === null) {
            const owner = me.length > 0 ? ` The owner is ${me.join(" or ")}.` : "";
            return {
                kind: "maybe",
                id,
                formerly,
                title: text,
                text: `The summary names nobody for this step: ${text}${owner}`,
                said,
                otherwise: "unknown-person",
            };
        }

        const mine = me.length > 0 ? me.some((name) => sameName(name, who.name)) : who.account;

        if (!mine && others === "skip") {
            return withheld(id, "another-person");
        }

        return {
            kind: "item",
            id,
            formerly,
            title: text,
            text,
            type: "todo",
            said,
            ...(mine ? {} : { waitsFor: who.name }),
        };
    });
}

/** null: the record or its copied summary is cut or of another shape. One such record must not stop the others. */
function thingOf(
    reader: NextStepsReader,
    after: RecordMark,
    named: ReadonlySet<string>
): Thing<RecordMark, Raw> | null {
    try {
        const meeting = reader.meeting(after.id);

        if (meeting === null) {
            return null;
        }

        const { project, recording, start } = meeting;
        const open = project !== null && named.has(project);
        const raw: Raw = { ...meeting, record: after.id, summary: open ? meeting.summary() : null };
        return { id: recording ?? after.id, after, scope: project, at: start, raw };
    } catch (error) {
        // Every other error fails the run, which reads the record again: the mark must not pass what a full disk or a
        // defect in this code hid.
        if (!isJsonParseError(error)) {
            throw error;
        }

        // The error of a cut file can quote it, so it goes nowhere. The run counts the record.
        return null;
    }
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

                if (!reader.hasRecords) {
                    return {
                        kind: "blocked",
                        code: "nothing-to-read",
                        reason: "This Mac holds no meeting records.",
                        fix: {
                            command: "tools meetings watch",
                            sentence: "Record or import the meetings with the meetings tool first.",
                        },
                    };
                }

                const { records, more } = reader.changed(cursor, limit);
                const things: Thing<RecordMark, Raw>[] = [];
                const unreadable: string[] = [];

                for (const after of records) {
                    const thing = thingOf(reader, after, named);

                    if (thing === null) {
                        unreadable.push(after.id);
                    } else {
                        things.push(thing);
                    }
                }

                return { kind: "page", things, unreadable, end: records.at(-1) ?? null, more };
            },
            ai: {
                by: "off",
                does: "finds your steps among the ones that name nobody, and says which steps are urgent",
                task: TASK,
            },
            find: stepsOf,
        },
    });
}
