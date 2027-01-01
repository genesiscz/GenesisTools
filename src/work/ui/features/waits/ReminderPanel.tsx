/**
 * The text of one reminder, in an editable field. The fixed text needs no model; "Write with a model" asks a
 * subscription account, only on that click. Nothing is sent: the owner copies the text and sends it himself.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { useCopied } from "@app/work/ui/features/share/clipboard";
import {
    modelWrote,
    offersMine,
    type ReminderEdit,
    toFixed,
    toMine,
    typed,
    writtenBy,
} from "@app/work/ui/features/waits/reminder-edits";
import { useMarkReminded } from "@app/work/ui/features/waits/use-reminded";
import { useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import {
    REMINDER_LANGUAGES,
    REMINDER_TONES,
    type ReminderLanguage,
    type ReminderTone,
} from "@genesiscz/utils/work/reminder/text";
import type { PersonWaits } from "@genesiscz/utils/work/wire";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import { Button } from "@ui/vitrinka/atoms/button";
import { Check, Copy, Sparkles } from "lucide-react";
import { useState } from "react";

const TONE_LABEL: Record<ReminderTone, string> = { friendly: "Friendly", neutral: "Neutral", firm: "Firm" };
const LANGUAGE_LABEL: Record<ReminderLanguage, string> = { cs: "Czech", sk: "Slovak", en: "English" };
const TONE_KEY = "work.reminder.tone";

const rememberedTone = (): ReminderTone => {
    const held = typeof localStorage === "undefined" ? null : localStorage.getItem(TONE_KEY);
    return REMINDER_TONES.find((tone) => tone === held) ?? "neutral";
};

export function ReminderPanel({ person, refs }: { person: PersonWaits; refs?: string[] }) {
    const [tone, setTone] = useState<ReminderTone>(rememberedTone);
    /** null: the language of the titles. */
    const [language, setLanguage] = useState<ReminderLanguage | null>(null);
    /** What he typed or a model wrote, per tone and language, so a switch and back loses nothing. */
    const [edits, setEdits] = useState<Record<string, ReminderEdit>>({});
    const asked = { who: person.who, tone, ...(refs ? { refs } : {}), ...(language ? { language } : {}) };
    const draft = useQuery({ ...workQuery("reminderDraft", asked), placeholderData: keepPreviousData });
    const model = useWorkWrite("reminderWrite");
    const mark = useMarkReminded();
    const [copied, copy] = useCopied();

    if (draft.data === undefined) {
        return draft.isError ? <ReadError what="The reminder" read={draft} /> : null;
    }

    const { text: fixed, language: shownLanguage, outside } = draft.data;
    // Each selection of items keeps its own text: a text about one item must not stand for all of them.
    const key = `${refs?.join(",") ?? "all"}:${tone}:${shownLanguage}`;
    const edit = edits[key];
    const text = edit?.text ?? fixed;
    const change = (next: (held: ReminderEdit | undefined) => ReminderEdit) =>
        setEdits((current) => ({ ...current, [key]: next(current[key]) }));
    const by = writtenBy(edit);
    // While the draft of another tone or language loads, the text on screen is the old one and belongs to no key.
    const loading = draft.isPlaceholderData;
    const writing = model.isPending;

    const writeWithModel = async () => {
        try {
            const reply = await model.mutateAsync({ params: { ...asked, language: shownLanguage }, undo: false });
            change((held) => modelWrote(held, reply.data));
        } catch {
            // The mutation holds the refusal, shown below.
        }
    };

    return (
        <div className="mt-2 flex max-w-2xl flex-col gap-2" data-reminder={person.who}>
            <div className="flex flex-wrap items-center gap-2">
                <SegmentedControl
                    label="Tone"
                    value={tone}
                    onValueChange={(next) => {
                        const picked = REMINDER_TONES.find((value) => value === next);

                        if (picked !== undefined) {
                            setTone(picked);
                            localStorage.setItem(TONE_KEY, picked);
                        }
                    }}
                    options={REMINDER_TONES.map((value) => ({ value, label: TONE_LABEL[value] }))}
                />
                <SegmentedControl
                    label="Language"
                    value={shownLanguage}
                    onValueChange={(next) => setLanguage(REMINDER_LANGUAGES.find((value) => value === next) ?? null)}
                    options={REMINDER_LANGUAGES.map((value) => ({ value, label: LANGUAGE_LABEL[value] }))}
                />
            </div>
            {outside !== undefined && (
                <p className="text-[0.75rem] text-muted-foreground">
                    A title in this text came from outside. Read it before you send it.
                </p>
            )}
            <textarea
                aria-label={`Reminder for ${person.who}`}
                className="field-sizing-content min-h-40 w-full rounded-md border border-[var(--work-hairline)] bg-transparent px-2 py-1.5 text-[0.8125rem]"
                value={text}
                readOnly={loading || writing}
                aria-busy={loading || writing}
                onChange={(event) => {
                    const value = event.currentTarget.value;
                    change((held) => typed(held, value));
                }}
            />
            {by !== null && <p className="text-[0.75rem] text-muted-foreground">Written by {by}.</p>}
            {writing && (
                <p role="status" className="text-[0.75rem] text-muted-foreground">
                    A model writes the text. You can edit it when it is done.
                </p>
            )}
            <div className="flex flex-wrap items-center gap-2">
                <Button
                    size="sm"
                    disabled={loading}
                    onClick={() => void copy("reminder", text, "Copied. Nothing was sent.")}
                >
                    {copied === "reminder" ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                    {copied === "reminder" ? "Copied" : "Copy"}
                </Button>
                <Button
                    size="sm"
                    variant="ghost"
                    disabled={writing || loading}
                    title="A subscription model writes the text from the titles, the days and the tone. It costs budget."
                    onClick={() => void writeWithModel()}
                >
                    <Sparkles className="size-3.5" aria-hidden="true" />
                    {model.isPending ? "Writing…" : "Write with a model"}
                </Button>
                {edit?.text !== undefined && (
                    <Button
                        size="sm"
                        variant="ghost"
                        disabled={writing}
                        onClick={() => change((held) => toFixed(held ?? {}))}
                    >
                        Back to the fixed text
                    </Button>
                )}
                {offersMine(edit) && (
                    <Button
                        size="sm"
                        variant="ghost"
                        disabled={writing}
                        onClick={() => change((held) => toMine(held ?? {}))}
                    >
                        Back to my text
                    </Button>
                )}
                <Button
                    size="sm"
                    variant="ghost"
                    disabled={mark.pending || loading}
                    onClick={() => void mark.run(person.who, refs)}
                >
                    Mark as reminded
                </Button>
            </div>
            {model.error !== null && (
                <p role="alert" className="text-[0.75rem] text-[var(--work-tone-danger)]">
                    {model.error.message}
                </p>
            )}
            {mark.error !== null && (
                <p role="alert" className="text-[0.75rem] text-[var(--work-tone-danger)]">
                    Not marked: {mark.error}
                </p>
            )}
        </div>
    );
}
