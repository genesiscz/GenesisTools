/**
 * Where an integration found an item: a picture, "Meetings · Harbor sync" and the age. One quiet line that a list row, a
 * board card, the triage page, the peek and the detail share. A new integration changes nothing here: it names one of
 * the pictures below.
 */
import { BackendLink } from "@app/work/ui/components/BackendLink";
import { EventTime } from "@app/work/ui/components/EventTime";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { type OriginGlyph, originText, type RowOrigin } from "@genesiscz/utils/work/model/origin";
import {
    CalendarDays,
    GitPullRequest,
    Inbox,
    type LucideIcon,
    Mail,
    MessageSquare,
    StickyNote,
    Ticket,
    Users,
} from "lucide-react";

const GLYPH: Readonly<Record<OriginGlyph, LucideIcon>> = {
    meeting: Users,
    chat: MessageSquare,
    mail: Mail,
    code: GitPullRequest,
    tracker: Ticket,
    calendar: CalendarDays,
    note: StickyNote,
    other: Inbox,
};

export interface OriginLineProps {
    origin: RowOrigin | undefined;
    /** The words open the source; off where the row or the card around the line is the link. */
    link?: boolean;
    /** The age after the words. */
    age?: boolean;
    className?: string;
}

export function OriginLine({ origin, link = false, age = false, className }: OriginLineProps) {
    if (origin === undefined) {
        return null;
    }

    const Glyph = GLYPH[origin.glyph];
    const words = originText(origin);

    return (
        <span
            className={cn("flex min-w-0 items-center gap-1 overflow-hidden text-muted-foreground", className)}
            title={words}
            data-origin={origin.glyph}
        >
            <Glyph className="size-3 flex-none" aria-hidden="true" />
            {link && origin.link !== null ? (
                <BackendLink target={origin.link} className="min-w-0 truncate underline-offset-2 hover:underline">
                    {words}
                </BackendLink>
            ) : (
                <span className="min-w-0 truncate">{words}</span>
            )}
            {age && (
                <>
                    <span aria-hidden="true">·</span>
                    <EventTime at={origin.at} label="Said" />
                </>
            )}
        </span>
    );
}
