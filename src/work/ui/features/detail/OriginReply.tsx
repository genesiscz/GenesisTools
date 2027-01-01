/**
 * What went to the outside page that an item came from, or waits for a yes, and a form that sends a comment there. The
 * person writes it here, so Send is his yes; a text of an agent asks him in a window first.
 */
import { InlineError, ReadError } from "@app/work/ui/components/Failure";
import { workQuery, writeWork } from "@app/work/ui/lib/hooks";
import type { OutboxRow } from "@genesiscz/utils/work/integrations/shapes";
import type { Item } from "@genesiscz/utils/work/model/item";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { MessageSquareReply } from "lucide-react";
import { useState } from "react";
import { stillSent, useDraft, useKeptText } from "./drafts";

const WORDS: Readonly<Record<OutboxRow["state"], string>> = {
    asked: "waits for your yes in its window",
    sending: "nobody knows whether it arrived, so look there; it is not sent again",
    sent: "sent",
    failed: "was not taken",
    declined: "you said no",
    lapsed: "was not sent, the question got no yes",
};

export function OriginReply({ item }: { item: Item }) {
    const client = useQueryClient();
    const { origin } = item.fields;
    const enabled = origin !== undefined && origin.link !== null;
    const outbox = workQuery("outbox", { ref: item.id });
    const integrations = useQuery({ ...workQuery("integrations", {}), enabled });
    const sentRead = useQuery({ ...outbox, enabled });
    const rows = sentRead.data?.rows ?? [];
    const [writing, setWriting] = useState(false);
    // A text typed before a close or a reload opens its form again.
    const waiting = useDraft(item.id, "origin-reply") !== undefined;
    const [text, setText, clearText] = useKeptText(item.id, "origin-reply");
    const send = useMutation({
        mutationFn: (sent: string) =>
            writeWork(client, "reply", { params: { ref: item.id, text: sent }, call: { project: item.project } }),
        onSuccess(_reply, sent) {
            if (stillSent(item.id, "origin-reply", sent)) {
                clearText();
            }

            setWriting(false);
        },
        onSettled: () => client.invalidateQueries({ queryKey: outbox.queryKey }),
    });

    if (!enabled) {
        return null;
    }

    const integration = integrations.data?.integrations.find(({ id }) => origin.key.startsWith(`${id}:`));
    const comment = integration?.actions.find(({ id }) => id === "comment");
    const may = integration?.enabled === true && comment !== undefined && comment.level !== "off";

    return (
        <div className="flex flex-col gap-1.5" data-section="origin-reply">
            {/* Without these lines a failed read looks like "nothing was sent" or "no answer from here". */}
            {sentRead.isError && <ReadError what="The sent comments" read={sentRead} className="px-0" />}
            {integrations.isError && <ReadError what="The integrations" read={integrations} className="px-0" />}
            {rows.map((row) => (
                <p key={row.id} className="text-xs text-muted-foreground" data-outbox={row.state}>
                    Comment to {row.place}: {WORDS[row.state]}
                    {row.state === "sent" && row.note !== null && URL.canParse(row.note) ? (
                        <>
                            {" · "}
                            <a href={row.note} target="_blank" rel="noreferrer" className="hover:underline">
                                open it
                            </a>
                        </>
                    ) : (
                        row.note !== null && ` (${row.note})`
                    )}
                </p>
            ))}
            {may && !writing && !waiting && (
                <div>
                    <Button size="sm" variant="ghost" onClick={() => setWriting(true)}>
                        <MessageSquareReply className="size-3.5" aria-hidden="true" />
                        Answer in {origin.label}
                    </Button>
                </div>
            )}
            {may && (writing || waiting) && (
                <form
                    className="flex flex-col gap-2 rounded-md border border-[var(--work-hairline)] p-2"
                    aria-label={`Answer in ${origin.label}`}
                    onSubmit={(submitted) => {
                        submitted.preventDefault();

                        if (!send.isPending && text.trim() !== "") {
                            send.mutate(text);
                        }
                    }}
                >
                    <Textarea
                        // The person pressed "Answer" to type it. A form that opens by itself takes no focus.
                        autoFocus={writing}
                        label={`Comment to ${origin.place}`}
                        description="Other people read it there, and this page cannot take it back."
                        value={text}
                        rows={3}
                        disabled={send.isPending}
                        onChange={(changed) => setText(changed.target.value)}
                    />
                    <InlineError error={send.error} verb="sent" typed />
                    <div className="flex items-center gap-2">
                        <Button
                            type="submit"
                            size="sm"
                            variant="primary"
                            disabled={send.isPending || text.trim() === ""}
                        >
                            {send.isPending ? "Sending…" : `Send to ${origin.label}`}
                        </Button>
                        <Button
                            size="sm"
                            variant="ghost"
                            disabled={send.isPending}
                            onClick={() => {
                                clearText();
                                setWriting(false);
                                send.reset();
                            }}
                        >
                            Cancel
                        </Button>
                    </div>
                </form>
            )}
        </div>
    );
}
