/** The reminder methods: who is waited for, the text for one person, and the note that the reminder went out. */
import type { StartedBy } from "@genesiscz/utils/ai/consent/types";
import { workWaitsCommand } from "@genesiscz/utils/genesis-tools/tools/work";
import { errorDiagnostic, failReply, okReply, type Reply } from "@genesiscz/utils/output/reply";
import { OUTSIDE_TEXT } from "../model/origin";
import type { WorkContext } from "../service";
import { pageOf } from "../started-by";
import type { PersonWaits, ReminderChange, ReminderDraftResult, ReminderWriteResult, WaitedItem } from "../wire";
import { waitsByPerson } from "./people";
import {
    fixedReminder,
    type OwnerNotes,
    type ReminderLanguage,
    type ReminderTone,
    reminderLanguage,
    reminderPrompt,
} from "./text";

/** The parts of the Mac that a model draft needs: the owner's notes that a model may read, and a subscription model. */
export interface ReminderWriterPort {
    notes(who: string): Promise<OwnerNotes>;
    /** `items`: the ids it writes about, for the log of the AI runs. `notes`: how many of the owner's notes the prompt holds. */
    write(ask: {
        system: string;
        prompt: string;
        who: string;
        items: string[];
        notes: number;
        startedBy: StartedBy | undefined;
    }): Promise<{ text: string; by: string }>;
}

export interface WriterRefusal {
    /** What is wrong and how the owner repairs it. */
    message: string;
}

export function waitsReply(ask: { ctx: WorkContext; now: Date; days: number; who?: string }): Reply<PersonWaits[]> {
    return okReply("waits", waitsByPerson({ db: ask.ctx.db, now: ask.now, days: ask.days, who: ask.who }));
}

/** Everything one person owes, or the named items of it. */
export function owedBy(
    verb: string,
    ask: { ctx: WorkContext; now: Date; who: string; refs?: readonly string[] }
): { person: PersonWaits; items: WaitedItem[] } | { refused: Reply<never> } {
    const [person] = waitsByPerson({ db: ask.ctx.db, now: ask.now, days: 0, who: ask.who });

    if (person === undefined) {
        const message = `Nothing waits for "${ask.who}". List the people with ${workWaitsCommand()}.`;
        return { refused: failReply(verb, [errorDiagnostic("NOT_WAITING", message, "who")]) };
    }

    if (ask.refs === undefined) {
        return { person, items: person.items };
    }

    const missing = ask.refs.filter((ref) => !person.items.some((item) => item.ref === ref));

    if (missing.length > 0) {
        const message = `${missing.join(", ")} does not wait for ${person.who}. Take the refs from ${workWaitsCommand()}.`;
        return { refused: failReply(verb, [errorDiagnostic("NOT_WAITING", message, "refs")]) };
    }

    return { person, items: person.items.filter((item) => ask.refs?.includes(item.ref)) };
}

interface DraftAsk {
    ctx: WorkContext;
    now: Date;
    who: string;
    refs?: readonly string[];
    tone: ReminderTone;
    language?: ReminderLanguage;
}

export function draftReply(ask: DraftAsk): Reply<ReminderDraftResult> {
    const owed = owedBy("reminderDraft", ask);

    if ("refused" in owed) {
        return owed.refused;
    }

    const language = ask.language ?? reminderLanguage(owed.items.map(({ title }) => title));
    const open = owed.person.open;
    return okReply("reminderDraft", {
        who: owed.person.who,
        tone: ask.tone,
        language,
        text: fixedReminder({ entries: owed.items, tone: ask.tone, language, now: ask.now }),
        refs: owed.items.map(({ ref }) => ref),
        ...(open !== undefined ? { open } : {}),
        ...(owed.items.some(({ unaccepted }) => unaccepted) ? { outside: OUTSIDE_TEXT } : {}),
    });
}

export async function writeReply(
    ask: DraftAsk & { writer: ReminderWriterPort | undefined; dryRun: boolean }
): Promise<Reply<ReminderWriteResult>> {
    // A model call costs budget and reads the owner's notes, so only he asks for one.
    if (ask.ctx.actor.kind === "agent" && !ask.dryRun && !ask.ctx.ownerSaid?.trim()) {
        const message =
            'A model draft costs budget, so only the owner asks for one. Take reminder-draft, or ask him and pass --owner-said "<his words>" (MCP: ownerSaid).';
        return failReply("reminderWrite", [errorDiagnostic("OWNER_ONLY", message)]);
    }

    const owed = owedBy("reminderWrite", ask);

    if ("refused" in owed) {
        return owed.refused;
    }

    if (ask.writer === undefined) {
        const message =
            "This door has no model. Run it on the Mac of the owner, or take the fixed text of reminder-draft.";
        return failReply("reminderWrite", [errorDiagnostic("WRITER_MISSING", message)]);
    }

    const language = ask.language ?? reminderLanguage(owed.items.map(({ title }) => title));
    const result = { who: owed.person.who, tone: ask.tone, language, refs: owed.items.map(({ ref }) => ref) };

    if (ask.dryRun) {
        return okReply(
            "reminderWrite",
            { ...result, text: "", by: "nobody (a dry run asks no model)" },
            { dryRun: true }
        );
    }

    try {
        const notes = await ask.writer.notes(owed.person.who);
        const { system, prompt } = reminderPrompt({
            entries: owed.items,
            tone: ask.tone,
            language,
            notes,
            now: ask.now,
        });
        const { text, by } = await ask.writer.write({
            system,
            prompt,
            who: owed.person.who,
            items: result.refs,
            notes: [notes.style, notes.person].filter((note) => note !== null).length,
            startedBy: pageOf(ask.ctx.actor),
        });
        return okReply("reminderWrite", { ...result, text: text.trim(), by });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        // A refused account says how to repair it; the class is not imported, so this door loads no AI code.
        const fix = error instanceof Error && "fix" in error && typeof error.fix === "string" ? ` ${error.fix}` : "";
        return failReply("reminderWrite", [
            errorDiagnostic("WRITE_FAILED", `${message}${fix} The fixed text of reminder-draft still works.`),
        ]);
    }
}

/** A time or "none" as the store holds it; null for a text that is neither. */
function noteOf(written: string): { note: string | null } | null {
    if (written === "none") {
        return { note: null };
    }

    return Number.isNaN(Date.parse(written)) ? null : { note: new Date(written).toISOString() };
}

/**
 * The change of each item's note of the last reminder; "none" takes a note back, which is how Undo works. With
 * `expect`, only a note that still holds that value changes; an item that the person no longer owes is `gone`.
 */
export function marksOf(ask: {
    ctx: WorkContext;
    now: Date;
    who: string;
    refs?: readonly string[];
    at?: string;
    expect?: string;
    dryRun: boolean;
}): { who: string; marks: ReminderChange[]; gone: string[] } | { refused: Reply<never> } {
    // A person marked as reminded leaves the list for days, so nobody but the owner says that he sent it.
    if (ask.ctx.actor.kind === "agent" && !ask.dryRun && !ask.ctx.ownerSaid?.trim()) {
        const message =
            'Only the owner knows that he sent a reminder. Ask him, then repeat with --owner-said "<his words>" (MCP: ownerSaid).';
        return { refused: failReply("reminded", [errorDiagnostic("OWNER_REQUIRED", message)]) };
    }

    // An undo or redo takes what still waits; one item that does not wait any more stops none of the others.
    const undoing = ask.expect !== undefined;
    const owed = owedBy("reminded", undoing ? { ctx: ask.ctx, now: ask.now, who: ask.who } : ask);

    if ("refused" in owed && !undoing) {
        return owed;
    }

    const at = ask.at === undefined ? { note: ask.now.toISOString() } : noteOf(ask.at);

    if (at === null) {
        const message = `--at takes a time (2026-12-01T10:00:00Z) or none, not "${ask.at}".`;
        return { refused: failReply("reminded", [errorDiagnostic("INVALID_DATE", message, "at")]) };
    }

    const expected = ask.expect === undefined ? undefined : noteOf(ask.expect);

    if (expected === null) {
        const message = `expect takes a time (2026-12-01T10:00:00Z) or none, not "${ask.expect}".`;
        return { refused: failReply("reminded", [errorDiagnostic("INVALID_DATE", message, "expect")]) };
    }

    const waiting = "refused" in owed ? [] : owed.items;
    const asked = ask.refs ?? waiting.map(({ ref }) => ref);
    const marks = waiting
        .filter(({ ref }) => asked.includes(ref))
        .map(({ ref, remindedAt }) => ({
            ref,
            from: remindedAt ?? null,
            to: at.note,
            ...(expected === undefined ? {} : { expect: expected.note }),
        }));
    const gone = asked.filter((ref) => !waiting.some((item) => item.ref === ref));
    return { who: "refused" in owed ? ask.who : owed.person.who, marks, gone };
}
