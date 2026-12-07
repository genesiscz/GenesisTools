/**
 * One feed of the item's comments, attempts and changes, newest first, with a field to comment. The store's comments
 * are flat and kept as written, so the feed offers no reply, edit or reaction.
 */
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Timeline, type TimelineEvent } from "@ui/arc/timeline/timeline";
import { Markdown } from "@ui/components/markdown";
import { Button } from "@ui/vitrinka/atoms/button";
import { useEffect, useMemo, useState } from "react";
import { changeLine } from "./model";
import { Hint, InlineError, MARKDOWN_CLASS } from "./parts";

const MINUTE_MS = 60_000;
const TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

function useNow(): number {
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), MINUTE_MS);
        return () => clearInterval(timer);
    }, []);

    return now;
}

export function Activity({ data }: { data: ShowResult }) {
    const now = useNow();
    const lines = useMemo(() => data.log.map(changeLine), [data.log]);
    const comments = lines.filter((line) => line.text !== undefined).map((line) => line.id);
    const events = useMemo<TimelineEvent[]>(
        () =>
            lines.map((line) => ({
                id: line.id,
                at: line.at,
                actor: line.actor,
                title: line.title,
                ...(line.text !== undefined
                    ? { detail: <Markdown md={line.text} className={MARKDOWN_CLASS} /> }
                    : line.meta !== undefined
                      ? { meta: line.meta }
                      : {}),
                ...(line.tone !== undefined ? { tone: line.tone } : {}),
            })),
        [lines]
    );

    return (
        <div className="flex flex-col gap-3" data-section="activity">
            <Composer itemRef={data.item.id} project={data.item.project} />
            {events.length === 0 ? (
                <Hint>Nothing happened to this item yet.</Hint>
            ) : (
                <Timeline
                    // A new comment opens expanded: the feed takes the open rows only when it mounts.
                    key={comments.join(" ")}
                    events={events}
                    now={now}
                    label="Activity"
                    timeZone={TIME_ZONE}
                    locale="en-GB"
                    defaultExpanded={comments}
                    headingLevel={4}
                />
            )}
        </div>
    );
}

function Composer({ itemRef, project }: { itemRef: string; project: string }) {
    const comment = useWorkWrite("comment");
    const [text, setText] = useState("");

    const send = (): void => {
        if (text.trim().length === 0) {
            return;
        }

        comment.mutate(
            { params: { ref: itemRef, text: text.trim() }, call: { project } },
            { onSuccess: () => setText("") }
        );
    };

    return (
        <form
            className="flex flex-col gap-2"
            onSubmit={(event) => {
                event.preventDefault();
                send();
            }}
        >
            <Textarea
                label="Comment"
                rows={3}
                value={text}
                placeholder="Write a comment. Markdown works."
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        send();
                    }
                }}
            />
            <div className="flex justify-end">
                <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    shortcut="⌘↵"
                    disabled={comment.isPending || text.trim().length === 0}
                >
                    Comment
                </Button>
            </div>
            <InlineError error={comment.error} />
        </form>
    );
}
