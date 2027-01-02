/**
 * Whom the owner waits for, by person, because one message covers all that a person owes. Nothing here sends: the text
 * is copied, and "Mark as reminded" only notes the time.
 */
import { ReadError } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { ReminderPanel } from "@app/work/ui/features/waits/ReminderPanel";
import { useMarkReminded } from "@app/work/ui/features/waits/use-reminded";
import { formatDate } from "@app/work/ui/lib/dates";
import { workQuery } from "@app/work/ui/lib/hooks";
import { EmptyState } from "@genesiscz/utils/ui/vitrinka/layout/empty-state";
import type { PersonWaits } from "@genesiscz/utils/work/wire";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@ui/vitrinka/atoms/button";
import { BellRing, ExternalLink, Hourglass } from "lucide-react";
import { useState } from "react";

const HTTP = /^https?:\/\//i;

export function WaitsPage({ who, itemRef }: { who?: string; itemRef?: string }) {
    const [all, setAll] = useState(false);
    // One person named in the address shows every wait, however young it is or however lately they were reminded.
    const everything = all || who !== undefined;
    const waits = useQuery(
        workQuery("waits", { ...(who === undefined ? {} : { who }), ...(everything ? { days: 0 } : {}) })
    );
    const [open, setOpen] = useState<string | null>(who ?? null);
    const afterDays = useQuery(workQuery("triggers", {})).data?.reminders.wait.afterDays;

    return (
        <div className="flex flex-col" data-waits>
            <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] pb-3">
                <h1 className="text-base font-medium">Waits</h1>
                {who === undefined ? (
                    <>
                        <span className="text-[0.75rem] text-muted-foreground">
                            {all
                                ? "Every wait, however young"
                                : `People who owe you something for ${afterDays ?? 7} days or more`}
                        </span>
                        <Button size="sm" variant="ghost" aria-pressed={all} onClick={() => setAll((on) => !on)}>
                            {all ? "Show only the late ones" : "Show all waits"}
                        </Button>
                    </>
                ) : (
                    <span className="flex items-center gap-2 text-[0.8125rem]">
                        <span className="rounded-md border border-[var(--work-hairline)] px-2 py-0.5">Only {who}</span>
                        <Link to="/waits" className="work-link">
                            Show everybody
                        </Link>
                    </span>
                )}
            </header>
            {waits.isError && <ReadError what="Waits" read={waits} />}
            {waits.data === undefined ? (
                waits.isError ? null : (
                    <LoadingRows />
                )
            ) : waits.data.length === 0 ? (
                <EmptyState
                    className="py-12"
                    glyph={<Hourglass />}
                    title={who === undefined ? "Nobody is late" : `Nothing waits for ${who}`}
                    hint={
                        who === undefined
                            ? "A person shows here when one wait is old enough and you did not remind them lately. Set who an item waits for in its panel."
                            : "Set who an item waits for in its panel."
                    }
                />
            ) : (
                waits.data.map((person) => (
                    <PersonRow
                        key={person.who}
                        person={person}
                        open={open?.toLowerCase() === person.who.toLowerCase()}
                        only={itemRef}
                        // A named item that nobody here holds: with one person in the address, that person does not.
                        gone={
                            itemRef !== undefined &&
                            !holds(person, itemRef) &&
                            (who !== undefined || !waits.data.some((other) => holds(other, itemRef)))
                        }
                        onToggle={() =>
                            setOpen((current) =>
                                current?.toLowerCase() === person.who.toLowerCase() ? null : person.who
                            )
                        }
                    />
                ))
            )}
        </div>
    );
}

const holds = (person: PersonWaits, ref: string) => person.items.some((item) => item.ref === ref);

function PersonRow({
    person,
    open,
    only,
    gone,
    onToggle,
}: {
    person: PersonWaits;
    open: boolean;
    only?: string;
    gone: boolean;
    onToggle: () => void;
}) {
    const mark = useMarkReminded();
    const refs = only === undefined || !holds(person, only) ? undefined : [only];
    const chat = person.open !== undefined && HTTP.test(person.open) ? person.open : undefined;

    return (
        <section
            className="border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-3"
            data-person={person.who}
        >
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <h2 className="text-[0.875rem] font-medium">{person.who}</h2>
                <span className="text-[0.75rem] text-muted-foreground">
                    {person.items.length} waiting, the longest {person.days === 1 ? "1 day" : `${person.days} days`}
                    {person.remindedAt !== null && `, reminded ${formatDate(person.remindedAt, "dayTime")}`}
                </span>
                <span className="ml-auto flex flex-wrap items-center gap-2">
                    {!gone && (
                        <Button size="sm" aria-expanded={open} onClick={onToggle}>
                            <BellRing className="size-3.5" aria-hidden="true" />
                            {open ? "Close the reminder" : "Write a reminder"}
                        </Button>
                    )}
                    {chat !== undefined && (
                        <a
                            href={chat}
                            target="_blank"
                            rel="noreferrer"
                            className="work-link inline-flex items-center gap-1"
                        >
                            Open the chat
                            <ExternalLink className="size-3.5" aria-hidden="true" />
                        </a>
                    )}
                    {/* The open reminder has its own button below the text. */}
                    {!open && !gone && (
                        <Button
                            size="sm"
                            variant="ghost"
                            disabled={mark.pending}
                            title="Note that you sent a reminder. Nothing is sent. Cmd Z takes it back."
                            onClick={() => void mark.run(person.who, refs)}
                        >
                            Mark as reminded
                        </Button>
                    )}
                </span>
            </div>
            {gone && (
                <p role="status" className="mt-1 text-[0.8125rem]">
                    The item {only} no longer waits for {person.who}.{" "}
                    <Link to="/waits" search={{ who: person.who }} className="work-link">
                        Show all waits of {person.who}
                    </Link>
                </p>
            )}
            <ul className="mt-1.5 flex flex-col">
                {person.items.map((item) => (
                    <li key={item.ref} className="flex min-w-0 items-baseline gap-2 text-[0.8125rem]">
                        <Link
                            to="/item/$ref"
                            params={{ ref: item.ref }}
                            className="work-link min-w-0 truncate"
                            title={item.title}
                        >
                            {item.title}
                        </Link>
                        <span className="shrink-0 text-[0.75rem] text-muted-foreground">
                            {item.what}, since {formatDate(item.since, "day")}
                            {item.days > 0 && `, ${item.days === 1 ? "1 day" : `${item.days} days`}`}
                            {item.unaccepted && ", not accepted yet"}
                        </span>
                    </li>
                ))}
            </ul>
            {mark.error !== null && (
                <p role="alert" className="mt-1 text-[0.75rem] text-[var(--work-tone-danger)]">
                    Not marked: {mark.error}
                </p>
            )}
            {open && !gone && <ReminderPanel person={person} refs={refs} />}
        </section>
    );
}
