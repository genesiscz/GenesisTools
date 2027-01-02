/**
 * Which model reads for an integration, the same row for each one: no model, a subscription, a model of the ai-proxy, or
 * Jev. A choice that costs money for each call is saved only after a second click that names the price.
 */
import { InlineError } from "@app/work/ui/components/Failure";
import { readerGroups, readerKey, readerWords } from "@app/work/ui/features/settings/outside-model";
import { CONTROL_CLASS, NumberField } from "@app/work/ui/features/settings/parts";
import { workQuery } from "@app/work/ui/lib/hooks";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import {
    ABOUT_MAX,
    type IntegrationRow,
    type Reader,
    type ReaderOption,
} from "@genesiscz/utils/work/integrations/shapes";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

const READERS = { ...workQuery("readers", {}), staleTime: 60_000 };

export interface AiChange {
    reader?: Reader | null;
    callsPerDay?: number;
    about?: string;
    notes?: boolean;
}

export function ReaderSetting(props: {
    label: string;
    ai: NonNullable<IntegrationRow["ai"]>;
    disabled: boolean;
    onChange: (change: AiChange) => Promise<unknown>;
}) {
    const { label, ai, disabled, onChange } = props;
    const read = useQuery(READERS);
    const options = read.data?.readers ?? [];
    /** A choice that costs money and waits for the second click. */
    const [asked, setAsked] = useState<ReaderOption | null>(null);
    const [about, setAbout] = useState<string>();
    const now = readerKey(ai.reader);
    const reads = ai.reader.by !== "off";

    return (
        <div className="flex flex-col gap-2 text-[0.8125rem]" data-integration-reader={ai.reader.by}>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="min-w-36 flex-1">Who reads {label}</span>
                <select
                    className={`${CONTROL_CLASS} max-w-full`}
                    aria-label={`Who reads ${label}`}
                    aria-busy={read.isPending}
                    value={asked === null ? now : readerKey(asked.reader)}
                    disabled={disabled}
                    onChange={(event) => {
                        const next = options.find(({ reader }) => readerKey(reader) === event.currentTarget.value);

                        if (next === undefined) {
                            setAsked(null);
                        } else if (next.costs === "money" && readerKey(next.reader) !== now) {
                            setAsked(next);
                        } else {
                            setAsked(null);
                            onChange({ reader: next.reader });
                        }
                    }}
                >
                    {readerGroups(options, ai.reader).map(({ title, options: group }) => (
                        <optgroup key={title} label={title}>
                            {group.map((option) => (
                                <option key={readerKey(option.reader)} value={readerKey(option.reader)}>
                                    {option.title}
                                </option>
                            ))}
                        </optgroup>
                    ))}
                </select>
            </div>
            {asked !== null && (
                <div className="work-tone-warn flex flex-wrap items-center gap-x-3 gap-y-1" role="alert">
                    <span className="min-w-56 flex-1">
                        {asked.title} costs money for each call. {asked.note}
                    </span>
                    <Button
                        size="sm"
                        disabled={disabled}
                        onClick={() => {
                            onChange({ reader: asked.reader });
                            setAsked(null);
                        }}
                    >
                        Pay for each call
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => setAsked(null)}>
                        Keep the other
                    </Button>
                </div>
            )}
            <p className="text-[0.75rem] text-muted-foreground" data-integration-judge="">
                {readerWords(ai)}
            </p>
            {reads && (
                <>
                    <label className="flex flex-col gap-1">
                        <span>What matters to you there</span>
                        <textarea
                            className={`${CONTROL_CLASS} h-auto min-h-16 w-full resize-y py-1.5`}
                            maxLength={ABOUT_MAX}
                            placeholder="In your words: bills of the company yes, mails of the school yes, invitations to a webinar no."
                            value={about ?? ai.about}
                            disabled={disabled}
                            onChange={(event) => setAbout(event.currentTarget.value)}
                            onBlur={() => {
                                if (about === undefined || about.trim() === ai.about) {
                                    setAbout(undefined);
                                    return;
                                }

                                // The text stays until it is saved. The row shows a failure, and the text stays then.
                                onChange({ about: about.trim() }).then(
                                    () => setAbout((now) => (now === about ? undefined : now)),
                                    () => undefined
                                );
                            }}
                        />
                    </label>
                    {ai.reader.by !== "jev" && (
                        <label className="flex items-center gap-3">
                            <span className="min-w-0 flex-1">
                                It also reads your notes about yourself
                                <span className="block text-[0.75rem] text-muted-foreground">
                                    Goals, what is yours and who the people are, as far as you let a model read them.
                                </span>
                            </span>
                            <Switch
                                checked={ai.notes}
                                disabled={disabled}
                                aria-label={`A model reads your notes about yourself for ${label}`}
                                onCheckedChange={(notes) => onChange({ notes })}
                            />
                        </label>
                    )}
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                        <span className="min-w-0 flex-1">At most</span>
                        <NumberField
                            label={`Calls of a model for ${label} in a day`}
                            unit="calls a day"
                            min={1}
                            max={500}
                            value={ai.callsPerDay}
                            disabled={disabled}
                            onCommit={(callsPerDay) => onChange({ callsPerDay })}
                        />
                    </div>
                </>
            )}
            <InlineError error={read.error} typed={false} />
        </div>
    );
}
