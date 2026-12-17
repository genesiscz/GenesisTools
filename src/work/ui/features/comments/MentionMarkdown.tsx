/**
 * A comment as markdown, with its item refs and its @mentions drawn as links: a ref opens the item in the dashboard,
 * a person goes to My work (the owner), a session to its card on the Workers page, anyone else to the items given to
 * them (W-10). With `links` (`show` answers them), a bare reference
 * that resolved ("!12", a commit, "File.ts:12") is a link too; one that did not stays text.
 */

import { useBackendAnchors } from "@app/work/ui/components/BackendLink";
import { MARKDOWN_HEADING_OFFSET } from "@app/work/ui/features/detail/parts";
import { linkifyRefs } from "@genesiscz/utils/work/linkify";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { Markdown } from "@ui/components/markdown";
import { useLayoutEffect, useMemo, useRef } from "react";
import { isPersonHref, linkMentions } from "./mentions";

const ITEM_HREF = /^\/item\/(w_[a-z0-9]{8})$/;
const MENTION_CLASS = "rounded bg-[var(--work-wash-strong)] px-1 text-foreground no-underline";

export function MentionMarkdown({
    md,
    className,
    onOpenItem,
    links,
}: {
    md: string;
    className?: string;
    onOpenItem?: (ref: string) => void;
    /** The pages of the bare references the text names, by `linkify.ts` key (`show` gives them as `links`). */
    links?: Readonly<Record<string, string>>;
}) {
    const linked = useMemo(() => {
        const mentioned = linkMentions(md);
        return links === undefined ? mentioned : linkifyRefs(mentioned, links);
    }, [md, links]);
    const navigate = useNavigate();
    const router = useRouter();
    const box = useRef<HTMLDivElement>(null);

    // The shared markdown opens every link in a new tab; a mention stays in this one.
    useLayoutEffect(() => {
        for (const anchor of Array.from(box.current?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? [])) {
            const href = anchor.getAttribute("href") ?? "";

            if (ITEM_HREF.test(href) || isPersonHref(href)) {
                anchor.removeAttribute("target");
                anchor.removeAttribute("rel");
                anchor.className = ITEM_HREF.test(href) ? `${MENTION_CLASS} font-mono text-[0.75rem]` : MENTION_CLASS;
                anchor.dataset.mention = ITEM_HREF.test(href) ? "item" : "person";
                // A resting pointer opens the item's peek card, as on a grid row (M2-30).
                const item = ITEM_HREF.exec(href)?.[1];

                if (item !== undefined) {
                    anchor.dataset.peekRef = item;
                }
            }
        }
    }, [linked]);
    // A link to a path of this Mac (a written one, or a "File.ts:12" the server found) opens in the chosen app.
    useBackendAnchors(box, linked);

    return (
        <div ref={box}>
            <Markdown
                md={linked}
                className={className}
                headingOffset={MARKDOWN_HEADING_OFFSET}
                onClick={(event) => {
                    const target = event.target instanceof Element ? event.target.closest("a") : null;
                    const href = target?.getAttribute("href") ?? "";
                    const item = ITEM_HREF.exec(href);

                    if (event.metaKey || event.ctrlKey || event.shiftKey) {
                        return;
                    }

                    if (item !== null) {
                        event.preventDefault();

                        if (onOpenItem !== undefined) {
                            onOpenItem(item[1]);
                        } else {
                            void navigate({ to: "/item/$ref", params: { ref: item[1] } });
                        }

                        return;
                    }

                    if (isPersonHref(href)) {
                        event.preventDefault();
                        router.history.push(href);
                    }
                }}
            />
        </div>
    );
}
