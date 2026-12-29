import { isPlainClick, itemHref } from "@app/work/ui/components/ItemLink";
import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { PageReadingColumn } from "@app/work/ui/features/detail/sizing";
import { ItemPageKeys } from "@app/work/ui/features/filters/ItemKeys";
import { useItem } from "@app/work/ui/lib/hooks";
import { keyHint, useWorkKeys } from "@app/work/ui/lib/keys";
import { dropWantedRow, useListOrder, wantRow } from "@app/work/ui/lib/list-order";
import { createFileRoute, Link, useCanGoBack, useRouter } from "@tanstack/react-router";
import { Breadcrumb } from "@ui/arc/breadcrumb/breadcrumb";
import { IconButton } from "@ui/vitrinka/atoms/button";
import { ArrowLeft, ChevronDown, ChevronUp } from "lucide-react";
import type { MouseEvent } from "react";

export const Route = createFileRoute("/item/$ref")({
    // Bundled with the shell, not split off: a page opens while the server is away (Y-03, router.tsx).
    codeSplitGroupings: [],
    component: ItemPage,
});

const CRUMB_CHARS = 40;
function cut(title: string): string {
    return title.length > CRUMB_CHARS ? `${title.slice(0, CRUMB_CHARS - 1)}…` : title;
}

/** How many frames the list may take to draw the row a close returns to (about two seconds). */
const ROW_FRAMES = 120;

/**
 * Puts the cursor of the list back on the item that was open: the grid takes its cursor from the row that has the
 * focus. It waits for the list to come back; a row the list no longer draws (filtered out, or far off) is left alone.
 */
function returnToRow(ref: string): void {
    // A windowed list has not drawn a row far from where it was left: it takes the ref and draws it.
    wantRow(ref);
    let frames = 0;
    const find = (): void => {
        const row = document.querySelector<HTMLElement>(`.work-main [data-task-id="${CSS.escape(ref)}"]`);

        if (row !== null) {
            row.scrollIntoView({ block: "nearest" });
            row.focus({ preventScroll: true });
            dropWantedRow(ref);
            return;
        }

        if (frames < ROW_FRAMES) {
            frames += 1;
            requestAnimationFrame(find);
            return;
        }

        // A later filter change must not move the cursor to a row asked for long ago.
        dropWantedRow(ref);
    };
    requestAnimationFrame(find);
}

/**
 * An item on its own page. A bar above it holds the way back to the list (Escape), the path above the item, and its
 * place in the list the person came from, which J and K walk.
 */
function ItemPage() {
    const { ref } = Route.useParams();
    const navigate = Route.useNavigate();
    const router = useRouter();
    const canGoBack = useCanGoBack();
    const read = useItem(ref).data;
    const project = read?.item.project;
    const order = useListOrder();
    const itemRef = read?.item.id ?? ref;
    const at = order.index(itemRef);

    const open = (next: string, replace = false): void => {
        void navigate({ to: "/item/$ref", params: { ref: next }, replace });
    };
    // A walk replaces the entry, so Escape and Back return to the list however far the walk went.
    const walk = (direction: 1 | -1): void => {
        const next = at < 0 ? undefined : order.refs[at + direction];

        if (next !== undefined) {
            open(next, true);
        }
    };
    const back = (): void => {
        if (canGoBack) {
            router.history.back();
        } else if (project !== undefined) {
            void navigate({ to: "/p/$project", params: { project } });
        } else {
            void navigate({ to: "/" });
        }

        returnToRow(itemRef);
    };

    useWorkKeys({ next: () => walk(1), previous: () => walk(-1), close: back });

    const above = (read?.ancestors ?? []).map((row) => ({
        label: cut(row.title),
        // A real link: Cmd-click opens the ancestor in a new tab, a plain click opens it here.
        href: itemHref(row.ref),
        onClick: (event: MouseEvent<HTMLElement>) => {
            if (!isPlainClick(event)) {
                return;
            }

            event.preventDefault();
            open(row.ref);
        },
    }));
    const title = read?.item.title ?? ref;

    return (
        <div className="work-scroll work-scroll-item">
            <PageReadingColumn>
                {/* The page's one heading; the title itself is an editable field below. */}
                <h1 className="sr-only">{title}</h1>
                {project !== undefined && (
                    <nav className="work-bar flex-nowrap" aria-label="Where this item belongs">
                        {canGoBack ? (
                            <button
                                type="button"
                                className="work-link inline-flex flex-none items-center gap-1"
                                title={`Back to the list (${keyHint("close")})`}
                                onClick={back}
                            >
                                <ArrowLeft className="size-3.5" aria-hidden="true" />
                                Back to {project}
                                <kbd className="rounded border border-[var(--work-hairline)] px-1 font-mono text-[0.625rem] text-muted-foreground">
                                    {keyHint("close")}
                                </kbd>
                            </button>
                        ) : (
                            <Link
                                to="/p/$project"
                                params={{ project }}
                                className="work-link inline-flex flex-none items-center gap-1"
                            >
                                <ArrowLeft className="size-3.5" aria-hidden="true" />
                                {project}
                            </Link>
                        )}
                        <div className="min-w-0 flex-1 overflow-hidden text-xs" data-field="ancestors">
                            <Breadcrumb items={[...above, { label: cut(title) }]} ariaLabel="Path above this item" />
                        </div>
                        {at >= 0 && (
                            <div className="flex flex-none items-center gap-1" data-list-place="">
                                <span className="text-xs tabular-nums text-muted-foreground">
                                    {at + 1} / {order.refs.length}
                                </span>
                                <IconButton
                                    size="sm"
                                    aria-label="Previous item of the list"
                                    title={`Previous item (${keyHint("previous")})`}
                                    disabled={at === 0}
                                    icon={<ChevronUp className="size-3.5" />}
                                    onClick={() => walk(-1)}
                                />
                                <IconButton
                                    size="sm"
                                    aria-label="Next item of the list"
                                    title={`Next item (${keyHint("next")})`}
                                    disabled={at === order.refs.length - 1}
                                    icon={<ChevronDown className="size-3.5" />}
                                    onClick={() => walk(1)}
                                />
                            </div>
                        )}
                    </nav>
                )}
                <ItemPanel itemRef={ref} host="page" onOpenItem={(next) => open(next)} />
                {project !== undefined && <ItemPageKeys key={itemRef} itemRef={itemRef} project={project} />}
            </PageReadingColumn>
        </div>
    );
}
