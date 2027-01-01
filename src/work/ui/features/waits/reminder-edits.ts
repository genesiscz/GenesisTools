/** What stands in one reminder's field, and what a model's text must not lose. */
export interface ReminderEdit {
    /** The field's text, when it is not the fixed one. */
    text?: string;
    /** What he typed before a model wrote over it. */
    mine?: string;
    model?: { text: string; by: string };
}

export const typed = (edit: ReminderEdit | undefined, text: string): ReminderEdit => ({ ...edit, text });

export function modelWrote(edit: ReminderEdit | undefined, reply: { text: string; by: string }): ReminderEdit {
    const current = edit?.text;
    const mine = current !== undefined && current !== edit?.model?.text ? current : edit?.mine;

    return { text: reply.text, model: { text: reply.text, by: reply.by }, ...(mine === undefined ? {} : { mine }) };
}

export const toFixed = ({ text: _gone, ...rest }: ReminderEdit): ReminderEdit => rest;

export const toMine = (edit: ReminderEdit): ReminderEdit => ({ ...edit, text: edit.mine });

/** Who wrote the text in the field; null once it is another text. */
export const writtenBy = (edit: ReminderEdit | undefined): string | null =>
    edit?.model !== undefined && edit.text === edit.model.text ? edit.model.by : null;

/** Whether "Back to my text" has something to bring back. */
export const offersMine = (edit: ReminderEdit | undefined): boolean =>
    edit?.mine !== undefined && edit.mine !== edit.text;
