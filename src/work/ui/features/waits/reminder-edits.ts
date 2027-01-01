/** What stands in one reminder's field, and what neither a model's text nor a button may lose. */
export interface ReminderEdit {
    /** The field's text, when it is not the fixed one. */
    text?: string;
    /** What he typed and no longer stands in the field, the newest last. */
    mine?: string[];
    model?: { text: string; by: string };
}

export const typed = (edit: ReminderEdit | undefined, text: string): ReminderEdit => ({ ...edit, text });

/** His own text of the field joins the kept ones; a model's text that he did not change is no text of his. */
function kept(edit: ReminderEdit | undefined): string[] {
    const { text, mine = [], model } = edit ?? {};

    return text === undefined || text === model?.text || mine.includes(text) ? mine : [...mine, text];
}

export const modelWrote = (edit: ReminderEdit | undefined, reply: { text: string; by: string }): ReminderEdit => ({
    text: reply.text,
    model: { text: reply.text, by: reply.by },
    mine: kept(edit),
});

export const toFixed = (edit: ReminderEdit): ReminderEdit => ({ model: edit.model, mine: kept(edit) });

/** The newest text of his own, and with each further call the one before it, around again at the end. */
export function toMine(edit: ReminderEdit): ReminderEdit {
    const mine = kept(edit);
    const at = edit.text === undefined ? -1 : mine.indexOf(edit.text);

    return { ...edit, mine, text: mine.at(at <= 0 ? -1 : at - 1) };
}

/** Who wrote the text in the field; null once it is another text. */
export const writtenBy = (edit: ReminderEdit | undefined): string | null =>
    edit?.model !== undefined && edit.text === edit.model.text ? edit.model.by : null;

/** Whether "Back to my text" has something to bring back. */
export const offersMine = (edit: ReminderEdit | undefined): boolean =>
    edit?.mine?.some((text) => text !== edit.text) ?? false;
