/** This Mac's side of a reminder draft: the owner's notes that a model may read, and a subscription model. */
import { randomUUID } from "node:crypto";
import { askSubscriptionModel } from "@genesiscz/utils/ai/core/subscription-call";
import { logger } from "@genesiscz/utils/logger";
import type { ReminderWriterPort } from "@genesiscz/utils/work/reminder/doors";
import { type OwnerNotes, personPart } from "@genesiscz/utils/work/reminder/text";
import { z } from "zod";

const log = logger.child({ component: "work:reminder" });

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
        async write({ system, prompt, items }) {
            const { object, by } = await askSubscriptionModel({
                app: "work",
                system,
                prompt,
                schema: z.object({ text: z.string().min(1) }),
                subscriptionOnly: true,
                usageTag: {
                    use: "reminder",
                    run: randomUUID(),
                    about: `It wrote a reminder about ${items.length} ${items.length === 1 ? "item" : "items"}.`,
                    items,
                },
            });
            return { text: object.text, by };
        },
    };
}
