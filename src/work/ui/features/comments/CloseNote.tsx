/**
 * The note of a close in the activity: what it is (the proof of the finish, why it was dropped or reopened), and its
 * markdown with mentions and bare references as links.
 */
import { CopyLineLink } from "@app/work/ui/features/detail/LineLink";
import { MARKDOWN_CLASS } from "@app/work/ui/features/detail/parts";
import { formatDate } from "@app/work/ui/lib/dates";
import type { CloseNote } from "./close-notes";
import { MentionMarkdown } from "./MentionMarkdown";

export function CloseNoteBody({
    note,
    onOpenItem,
    links,
    link,
}: {
    note: CloseNote;
    onOpenItem?: (ref: string) => void;
    /** The pages of the bare references the item's notes name (`show` gives them); undefined draws them as text. */
    links?: Readonly<Record<string, string>>;
    /** The address of the close's line; Copy link copies it. */
    link?: string;
}) {
    return (
        <div className="flex flex-col gap-1" data-close-note={note.id}>
            <MentionMarkdown md={note.text} className={MARKDOWN_CLASS} onOpenItem={onOpenItem} links={links} />
            <div className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                <span data-close-note-label="">{note.label}</span>
                {note.edited !== undefined && (
                    <span title={`Edited ${formatDate(note.edited, "dayTime")}`}>
                        · edited {formatDate(note.edited, "relative")}
                    </span>
                )}
                {link !== undefined && <CopyLineLink link={link} />}
            </div>
        </div>
    );
}
