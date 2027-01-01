/** This Mac's side of a reminder draft: the owner's notes that a model may read, and a subscription model. */
import { askModel } from "@genesiscz/utils/ai/consent/ask-model";
import { TEXT_OFFERS } from "@genesiscz/utils/ai/consent/offers";
import type { AiUse } from "@genesiscz/utils/ai/consent/types";
import { logger } from "@genesiscz/utils/logger";
import type { ReminderWriterPort } from "@genesiscz/utils/work/reminder/doors";
import { type OwnerNotes, personPart } from "@genesiscz/utils/work/reminder/text";
import { z } from "zod";

const log = logger.child({ component: "work:reminder" });

const REMINDER: AiUse = {
    tool: "work",
    toolTitle: "Work",
    use: "reminder",
    title: "Write a reminder to a person",
    covers: "reminders to people who owe you something",
    notCovered: ["reading mail for tasks", "answers to your questions"],
    offers: TEXT_OFFERS,
};

/** The writing style and the note about the person, only while the owner let a model read his notes. */
async function notes(who: string): Promise<OwnerNotes> {
    const [{ brainDocument, closedTo }, { partsOf, readNotes }, { brainSources }] = await Promise.all([
        import("@app/brain/lib/settings"),
        import("@app/brain/lib/notes"),
        import("@app/brain/lib/sources"),
    ]);
    const none: OwnerNotes = { style: null, person: null };
    const config = brainDocument().read();

    if (closedTo(config, "notes", brainSources(config.folder).notes, "model") !== null || config.folder === undefined) {
        return none;
    }

    const read = readNotes(config.folder);

    if (read === null) {
        return none;
    }

    const style = read.notes.find(({ name: file }) => file === "Writing style")?.text.trim() ?? null;
    const people = read.notes.find(({ name: file }) => file === "People");
    const person = people ? personPart(partsOf(people), who) : null;
    return { style, person };
}

export function reminderWriterPort(): ReminderWriterPort {
    return {
        notes: async (who) => {
            try {
                return await notes(who);
            } catch (error) {
                log.warn({ error }, "the notes could not be read; the reminder is written without them");
                return { style: null, person: null };
            }
        },
        async write({ system, prompt, who, items, notes: noted, startedBy }) {
            const { object, by } = await askModel({
                use: REMINDER,
                purpose: `To write a reminder to ${who}.`,
                sources: [
                    { count: items.length, one: "work item", many: "work items" },
                    { count: noted, one: "note", many: "notes" },
                ],
                items,
                startedBy,
                system,
                prompt,
                schema: z.object({ text: z.string().min(1) }),
            });
            return { text: object.text, by };
        },
    };
}
