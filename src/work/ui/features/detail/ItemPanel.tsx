/**
 * The detail of one item in three hosts: beside the view (drawer), on its own page, or over the view (modal). The
 * host is the vitrinka record frame; inside it, in the spec's order: the path above, the head and the state, the
 * proof of a finished item, the properties, the text and the acceptance, the children, the references, the pointers
 * and pairings, one feed of activity, and the internals under "Details". The modal is wide, so it puts the
 * properties in a second column beside the text.
 */

import { BackendLinkScope } from "@app/work/ui/components/BackendLink";
import { InlineError, ReadFailureScope } from "@app/work/ui/components/Failure";
import { isPlainClick, itemHref } from "@app/work/ui/components/ItemLink";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { LoadingRows } from "@app/work/ui/components/notes";
import { OriginLine } from "@app/work/ui/components/OriginLine";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { Attachments } from "@app/work/ui/features/comments/Attachments";
import { checklistLabel, checklistOf } from "@app/work/ui/features/comments/checklist";
import { WatchButton } from "@app/work/ui/features/comments/WatchButton";
import { ItemCopyMenu } from "@app/work/ui/features/share/CopyMenus";
import { PinButton } from "@app/work/ui/features/views/PinButton";
import { isOwnRequest, WorkCallError } from "@app/work/ui/lib/api";
import type { ItemPanelProps } from "@app/work/ui/lib/contracts";
import { formatDate } from "@app/work/ui/lib/dates";
import { Term } from "@app/work/ui/lib/glossary";
import { useItem, useWorkWrite } from "@app/work/ui/lib/hooks";
import { typesText } from "@app/work/ui/lib/layers";
import { decodedSegment } from "@app/work/ui/lib/search";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { typeFace } from "@app/work/ui/lib/vocab";
import { SafeJSON } from "@genesiscz/utils/json";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { Link, useRouterState } from "@tanstack/react-router";
import { Breadcrumb } from "@ui/arc/breadcrumb/breadcrumb";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { EmptyState } from "@ui/vitrinka/layout/empty-state";
import { RecordFlow, RecordHost, RecordHostClose, RecordTitle } from "@ui/vitrinka/layout/record-host";
import { Section } from "@ui/vitrinka/layout/section";
import { FileQuestion, MessageSquareDashed, SquareArrowOutUpRight, X } from "lucide-react";
import {
    type MouseEvent,
    type ReactNode,
    type RefObject,
    useCallback,
    useDeferredValue,
    useEffect,
    useLayoutEffect,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";
import { Activity } from "./Activity";
import { AgentStart } from "./AgentStart";
import { ChildActions, Children, hangsBelow, useChildOutline } from "./Children";
import { revConflictOf } from "./conflict";
import { useDraft } from "./drafts";
import { EditPlacesProvider } from "./edit-place";
import { drawerBounds, drawerWidth, maxSeq, proofOf, type RemoteNotice, remoteNotice } from "./model";
import { OriginReply } from "./OriginReply";
import { outsidePointers, Pairings, Pointers, ProofBlock } from "./Outside";
import { Properties } from "./Properties";
import { InlineText } from "./parts";
import { References } from "./References";
import { StateControl } from "./StateControl";
import { asideStyle, DialogReadingColumn, type SavedWidth, SplitGrip, useAsideWidth, useReadingWidth } from "./sizing";
import { TextBlock } from "./TextBlock";
import { Waits } from "./Waits";

const CRUMB_CHARS = 40;
/** The page's side column before the first drag of its grip. */
const PAGE_ASIDE_WIDTH = 340;
/** A Page Down moves the panel by this share of what it shows, so a line of the last screen stays in view. */
const PAGE_SHARE = 0.85;

function noop(): void {}

function subscribeNothing(): () => void {
    return noop;
}

/**
 * False on the server and in the first render of the page in the browser, true after. The record frame builds its
 * portal from the document, so the server cannot render it; the panel waits for the browser.
 */
function useInBrowser(): boolean {
    return useSyncExternalStore(
        subscribeNothing,
        () => true,
        () => false
    );
}

function isMissing(error: unknown): boolean {
    return error instanceof WorkCallError && error.diagnostics.some((diagnostic) => diagnostic.code === "NOT_FOUND");
}

/** The project the address shows, when it shows one. */
function useRouteProject(): string | undefined {
    const pathname = useRouterState({ select: (state) => state.location.pathname });
    return projectOfPath(pathname);
}

export function projectOfPath(pathname: string): string | undefined {
    const match = /^\/p\/([^/]+)/.exec(pathname);
    return match === null ? undefined : decodedSegment(match[1]);
}

/** The element of the panel that scrolls: the record frame's body, or the first part of it that scrolls. */
function scrollerOf(root: Element | null): HTMLElement | null {
    if (root === null) {
        return null;
    }

    const body = root.querySelector<HTMLElement>(".kit-record-body");

    if (body !== null && body.scrollHeight > body.clientHeight) {
        return body;
    }

    for (const element of root.querySelectorAll<HTMLElement>("*")) {
        const overflow = getComputedStyle(element).overflowY;

        if ((overflow === "auto" || overflow === "scroll") && element.scrollHeight > element.clientHeight) {
            return element;
        }
    }

    return null;
}

/**
 * Page Down and Page Up scroll the drawer, the part a person reads, also while the focus is still on the row that
 * opened it. A text field keeps its own keys.
 */
function usePageKeys(active: boolean): void {
    useEffect(() => {
        if (!active) {
            return;
        }

        const onKeyDown = (event: KeyboardEvent): void => {
            if (
                (event.key !== "PageDown" && event.key !== "PageUp") ||
                event.defaultPrevented ||
                event.altKey ||
                event.metaKey ||
                event.ctrlKey ||
                typesText(event.target)
            ) {
                return;
            }

            const scroller = scrollerOf(document.querySelector('[data-e2e="work-item-panel"]'));

            if (scroller === null) {
                return;
            }

            event.preventDefault();
            const step = scroller.clientHeight * PAGE_SHARE;
            scroller.scrollBy({ top: event.key === "PageDown" ? step : -step });
        };

        document.addEventListener("keydown", onKeyDown);
        return () => document.removeEventListener("keydown", onKeyDown);
    }, [active]);
}

/** The item dialog: the record host's card with the dialog role. */
const ITEM_DIALOG = '[data-e2e="work-item-panel"][role="dialog"]';
/** What Tab can stop on inside the dialog. */
const TABBABLE =
    'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';
/** A popover, a menu or a list the dialog opened: portalled outside it, with Tab of its own. */
const OWN_LAYER = "[data-radix-popper-content-wrapper], [role='dialog'], [role='menu'], [role='listbox']";

/**
 * The dialog host takes the focus when it opens and keeps Tab inside, as a dialog does: Escape and the keys reach it,
 * a reader hears its name, and the view under the scrim takes no stray key. Closing gives the focus back to the row
 * or the button that opened it.
 */
function useDialogFocus(active: boolean): void {
    useEffect(() => {
        if (!active) {
            return;
        }

        const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        const frame = requestAnimationFrame(() => {
            document.querySelector<HTMLElement>(ITEM_DIALOG)?.focus({ preventScroll: true });
        });
        const onKeyDown = (event: KeyboardEvent): void => {
            const box = document.querySelector<HTMLElement>(ITEM_DIALOG);
            const focused = document.activeElement;

            if (event.key !== "Tab" || event.defaultPrevented || box === null) {
                return;
            }

            if (focused instanceof HTMLElement && !box.contains(focused) && focused.closest(OWN_LAYER) !== null) {
                return;
            }

            const stops = [...box.querySelectorAll<HTMLElement>(TABBABLE)].filter((stop) => stop.offsetParent !== null);
            const first = stops[0];
            const last = stops.at(-1);

            if (first === undefined || last === undefined) {
                return;
            }

            const leaving = event.shiftKey ? focused === first || focused === box : focused === last;

            if (leaving || !(focused instanceof Node) || !box.contains(focused)) {
                event.preventDefault();
                (event.shiftKey ? last : first).focus();
            }
        };

        document.addEventListener("keydown", onKeyDown);
        return () => {
            cancelAnimationFrame(frame);
            document.removeEventListener("keydown", onKeyDown);

            if (opener?.isConnected) {
                opener.focus({ preventScroll: true });
            }
        };
    }, [active]);
}

interface DrawerSizing {
    width?: number;
    widthBounds?: { min: number; max: number };
    onResize?: (width: number, done: boolean) => void;
    measure?: (card: HTMLElement | null) => void;
}

const subscribeViewport = (changed: () => void): (() => void) => {
    window.addEventListener("resize", changed);
    return () => window.removeEventListener("resize", changed);
};

/**
 * The side panel's width: the one its grip saved in the settings, or, before the first drag, the width CSS gives it
 * (measured once), held inside the bounds of the window. A page or a dialog takes nothing from here.
 */
function useDrawerWidth(on: boolean): DrawerSizing {
    const [settings, setSettings] = useWorkSettings();
    const viewport = useSyncExternalStore(
        subscribeViewport,
        () => window.innerWidth,
        () => 0
    );
    const [live, setLive] = useState<number>();
    const [measured, setMeasured] = useState<number>();
    const measure = useCallback((card: HTMLElement | null) => {
        if (card !== null) {
            setMeasured((now) => now ?? card.offsetWidth);
        }
    }, []);

    if (!on || viewport === 0) {
        return {};
    }

    const raw = live ?? settings.detailWidth.drawer ?? measured;

    return {
        width: raw === undefined ? undefined : drawerWidth(raw, viewport),
        widthBounds: drawerBounds(viewport),
        onResize: (next, done) => {
            const width = drawerWidth(next, viewport);
            setLive(width);

            if (done) {
                setSettings({ detailWidth: { ...settings.detailWidth, drawer: width } });
            }
        },
        measure,
    };
}

export function ItemPanel({ itemRef, host, lead, onClose, onOpenItem }: ItemPanelProps) {
    const shown = useItem(itemRef);
    // The levels below the item are read as soon as the item's read says something hangs below it, before its deferred
    // body draws; a leaf reads no tree.
    // keyed by the resolved id, as the Children block keys it, so an alias route ("<handoff>:<slot>") reads it once.
    useChildOutline(shown.data?.item.id, shown.data !== undefined && hangsBelow(shown.data));
    const inBrowser = useInBrowser();
    const close = onClose ?? noop;
    const data = shown.data;
    // The body draws in a deferred render (null until then): React builds the long detail in slices between frames, so
    // an open paints the panel at once instead of holding the page in one long task (w_jx04jrby). The bar and the
    // label follow the item at once.
    const deferred = useDeferredValue<ShowResult | null | undefined>(data, null);
    // On a step to another cached item the deferred value is still the last one for a moment. Its fields and buttons
    // write to that item, so it never shows under the new title.
    const body = deferred && data && deferred.item.id !== data.item.id ? null : deferred;
    const label = data === undefined ? `Item ${itemRef}` : `${typeFace(data.item.type).label} · ${data.item.title}`;
    usePageKeys(host === "drawer");
    useDialogFocus(host === "modal");
    const sizing = useDrawerWidth(host === "drawer");
    const dialogWidth = useReadingWidth("modal");
    // The card: the side panel measures it once, and the dialog's reading column sizes it while a grip drags.
    const card = useRef<HTMLElement | null>(null);
    const measure = sizing.measure;
    const cardRef = useCallback(
        (element: HTMLElement | null) => {
            card.current = element;
            measure?.(element);
        },
        [measure]
    );
    // The head under the bar holds the title while it is in sight; the bar takes it over once it scrolls away.
    const [headInView, setHeadInView] = useState(false);
    // A read that fails while the item is on screen keeps the item as it was last read (W-05): the detail, what was typed
    // in it, and the failure in words with Retry above it. Only an item the store no longer has, or one never read, is
    // replaced.
    const missing = shown.isError && isMissing(shown.error);
    const detailShown = !shown.isPending && body !== null && body !== undefined && !missing;

    if (!inBrowser) {
        return <LoadingRows />;
    }

    return (
        <RecordHost
            mode={host}
            label={label}
            push={host === "drawer"}
            ref={cardRef}
            width={host === "modal" ? (dialogWidth.saved ?? undefined) : sizing.width}
            widthBounds={sizing.widthBounds}
            onResize={sizing.onResize}
            className={cn("work-item-record", host === "drawer" && "h-full")}
            stepKey={itemRef}
            onPop={close}
            onClose={close}
            bar={
                <PanelBar
                    itemRef={itemRef}
                    data={data}
                    host={host}
                    lead={lead}
                    closable={onClose !== undefined}
                    titled={!(detailShown && headInView)}
                />
            }
            data-e2e="work-item-panel"
        >
            <HostColumn host={host} card={card} width={dialogWidth}>
                <ReadFailureScope>
                    {shown.isPending || body === null ? (
                        <LoadingRows />
                    ) : missing || (shown.isError && body === undefined) ? (
                        missing ? (
                            <EmptyState
                                glyph={<FileQuestion className="size-6" />}
                                title={`No item ${itemRef}`}
                                hint="It was removed, or the link names an item of another store."
                                action={
                                    onClose !== undefined ? (
                                        <Button size="sm" variant="secondary" onClick={onClose}>
                                            Close
                                        </Button>
                                    ) : (
                                        <Link to="/" className="work-link">
                                            Go to the overview
                                        </Link>
                                    )
                                }
                            />
                        ) : (
                            <div className="px-4 py-4">
                                <InlineError
                                    error={shown.error}
                                    verb="read"
                                    onRetry={shown.isFetching ? undefined : () => void shown.refetch()}
                                />
                            </div>
                        )
                    ) : (
                        body !== undefined && (
                            <>
                                {shown.isError && (
                                    <div
                                        className="mx-4 mt-3 rounded-md border border-[var(--work-hairline)] px-2 pb-1"
                                        data-e2e="work-item-stale"
                                    >
                                        <InlineError
                                            error={shown.error}
                                            verb="read"
                                            onRetry={shown.isFetching ? undefined : () => void shown.refetch()}
                                        />
                                    </div>
                                )}
                                <ItemDetail
                                    data={body}
                                    host={host}
                                    onOpenItem={onOpenItem}
                                    onHeadInView={setHeadInView}
                                />
                            </>
                        )
                    )}
                </ReadFailureScope>
            </HostColumn>
        </RecordHost>
    );
}

/**
 * The dialog holds the detail in a reading column with a grip on each edge; the side panel keeps its own grip, and the
 * page's column is the route's (PageReadingColumn).
 */
function HostColumn({
    host,
    card,
    width,
    children,
}: {
    host: ItemPanelProps["host"];
    card: RefObject<HTMLElement | null>;
    width: SavedWidth;
    children: ReactNode;
}) {
    if (host !== "modal") {
        return children;
    }

    return (
        <DialogReadingColumn card={card} width={width}>
            {children}
        </DialogReadingColumn>
    );
}

function PanelBar({
    itemRef,
    data,
    host,
    lead,
    closable,
    titled,
}: {
    itemRef: string;
    data: ShowResult | undefined;
    host: ItemPanelProps["host"];
    lead: ReactNode;
    closable: boolean;
    /** The bar shows the type and the title: while the item loads, and once the head's title has scrolled away. */
    titled: boolean;
}) {
    const face = data === undefined ? undefined : typeFace(data.item.type);
    const routeProject = useRouteProject();
    const project = data?.item.project;
    const elsewhere = project !== undefined && routeProject !== undefined && project !== routeProject;

    return (
        <div className="work-bar min-w-0 flex-nowrap">
            {lead}
            {/* The title comes into the bar once the head's title scrolls away, so a comment is never written to an unseen
                item and the page never reads the title twice. A fade only, so it holds under reduced motion. */}
            {lead === undefined && (
                <span
                    className={cn(
                        "flex min-w-0 flex-1 items-center gap-2 transition-opacity duration-150 motion-reduce:transition-none",
                        !titled && "opacity-0"
                    )}
                    aria-hidden={titled ? undefined : true}
                    data-bar-title={titled ? "shown" : "hidden"}
                >
                    {data !== undefined && face !== undefined && (
                        <span className="work-glyph flex-none" title={face.label}>
                            <LabelIcon kind="type" value={data.item.type} />
                        </span>
                    )}
                    <span className="min-w-0 flex-1 truncate text-[0.8125rem] font-medium" title={data?.item.title}>
                        {data?.item.title ?? itemRef}
                    </span>
                </span>
            )}
            {lead === undefined && <span className="work-ref flex-none">{itemRef}</span>}
            {data !== undefined && (
                <WatchButton itemRef={itemRef} project={data.item.project} watching={data.watching} compact />
            )}
            <PinButton kind="item" pinRef={itemRef} label={data?.item.title ?? itemRef} />
            <ItemCopyMenu itemRef={itemRef} title={data?.item.title} project={project} />
            {/* The project's own workspace names it in the header already; the bar keeps the room for the title. */}
            {project !== undefined && lead === undefined && (elsewhere || routeProject === undefined) && (
                <Link
                    to="/p/$project"
                    params={{ project }}
                    className={cn(
                        "inline-flex max-w-36 flex-none items-center rounded px-1 text-xs",
                        elsewhere ? "bg-[var(--work-wash-strong)] text-foreground" : "text-muted-foreground"
                    )}
                    title={elsewhere ? `This item belongs to ${project}, not to ${routeProject}` : `Project ${project}`}
                    data-e2e="work-item-project"
                >
                    <LabelChip kind="project" value={project} />
                </Link>
            )}
            {host !== "page" && (
                <Link
                    to="/item/$ref"
                    params={{ ref: itemRef }}
                    className="work-link inline-flex flex-none items-center"
                    aria-label="Open as page"
                    title="Open as page"
                >
                    <SquareArrowOutUpRight className="size-3.5" />
                </Link>
            )}
            {closable && <RecordHostClose />}
        </div>
    );
}

/**
 * Whether the head's title is still in sight under the bar: the bar shows the title only once it is not, so a page
 * never reads the title twice and a deep scroll still says which item a comment goes to. It follows every scroll of
 * the page or of the panel and every resize.
 */
function useHeadInView(head: { current: HTMLElement | null }, onChange: ((inView: boolean) => void) | undefined): void {
    // Measured before the first paint, so an open never fades the title out of the bar it should not have shown.
    useLayoutEffect(() => {
        const root = head.current;

        if (onChange === undefined || root === null) {
            return;
        }

        const title = root.querySelector<HTMLElement>('[data-e2e="work-item-title"]') ?? root;
        const bar = root.closest('[data-e2e="work-item-panel"]')?.querySelector<HTMLElement>(".work-bar") ?? null;
        let frame = 0;
        const measure = (): void => {
            frame = 0;
            const below = bar?.getBoundingClientRect().bottom ?? 0;
            onChange(title.getBoundingClientRect().bottom > below);
        };
        const schedule = (): void => {
            if (frame === 0) {
                frame = requestAnimationFrame(measure);
            }
        };
        measure();
        // A capture listener on the window hears the scroll of any scroller: the page, the drawer, the dialog.
        window.addEventListener("scroll", schedule, { capture: true, passive: true });
        window.addEventListener("resize", schedule, { passive: true });

        return () => {
            cancelAnimationFrame(frame);
            window.removeEventListener("scroll", schedule, { capture: true });
            window.removeEventListener("resize", schedule);
        };
    }, [head, onChange]);
}

/**
 * What other sessions changed on the open item since the panel showed it: the newest log entries that this tab did
 * not write. The notice stays until the person closes it or opens another item.
 */
function useRemoteNotice(data: ShowResult): [RemoteNotice | null, () => void] {
    const seen = useRef<{ ref: string; seq: number } | null>(null);
    const [notice, setNotice] = useState<RemoteNotice | null>(null);
    const head = maxSeq(data.log);
    const ref = data.item.id;
    const log = data.log;

    useEffect(() => {
        if (seen.current === null || seen.current.ref !== ref) {
            seen.current = { ref, seq: head };
            setNotice(null);
            return;
        }

        if (head > seen.current.seq) {
            const fresh = remoteNotice(log, seen.current.seq, isOwnRequest);
            seen.current = { ref, seq: head };

            if (fresh !== null) {
                setNotice(fresh);
            }
        }
    }, [ref, head, log]);

    return [notice, () => setNotice(null)];
}

function NoticeBar({ notice, onDismiss }: { notice: RemoteNotice; onDismiss: () => void }) {
    return (
        <div
            className="flex items-start gap-2 rounded-md border border-[var(--work-hairline)] bg-[var(--work-wash)] px-2 py-1.5 text-[0.8125rem]"
            role="status"
            data-e2e="work-remote-notice"
        >
            <p className="m-0 min-w-0 flex-1">
                {notice.dropped !== undefined ? (
                    <>
                        Dropped elsewhere by <WorkerName who={notice.actor} />
                        {notice.dropped.why !== undefined ? `: ${notice.dropped.why}` : "."}
                    </>
                ) : (
                    <>
                        Changed elsewhere by <WorkerName who={notice.actor} />: {notice.what.join(", ")}.
                    </>
                )}{" "}
                <span className="text-muted-foreground">{formatDate(notice.ts, "dayTime")}</span>
            </p>
            <IconButton size="sm" aria-label="Close the note" icon={<X className="size-3.5" />} onClick={onDismiss} />
        </div>
    );
}

/**
 * The mark of a comment that was typed on this item and not sent (W-01): it waits in the comment box, and a click goes
 * there with the caret in it.
 */
function UnsentComment({ itemRef, head }: { itemRef: string; head: RefObject<HTMLElement | null> }) {
    const draft = useDraft(itemRef, "comment");

    if (draft === undefined) {
        return null;
    }

    return (
        <button
            type="button"
            className="work-link inline-flex items-center gap-1 text-xs"
            title={`You wrote a comment here on ${formatDate(draft.ts, "dayTime")} and did not send it. It waits in the comment box.`}
            data-e2e="work-unsent-comment"
            onClick={() => {
                const box = head.current
                    ?.closest("[data-item]")
                    ?.querySelector<HTMLElement>('[data-section="activity"] [data-e2e="work-comment-composer"]');
                box?.scrollIntoView({ block: "center" });
                box?.querySelector<HTMLElement>('[contenteditable="true"], textarea')?.focus({ preventScroll: true });
            }}
        >
            <MessageSquareDashed className="size-3.5" aria-hidden="true" />
            Unsent comment
        </button>
    );
}

/**
 * Two columns of the detail, from the panel's own width of 56rem (a page or a dialog only); the side column is as wide
 * as the grip between them left it (`--work-aside`, styles.css).
 */
const SPLIT_GRID =
    "@min-[56rem]:grid @min-[56rem]:grid-cols-[minmax(0,1fr)_var(--work-aside)] @min-[56rem]:items-start @min-[56rem]:gap-x-10";
const SPLIT_COLUMN = "@min-[56rem]:flex @min-[56rem]:min-w-0 @min-[56rem]:flex-col @min-[56rem]:gap-5";

/**
 * One part of the detail at its place. In one column the parts stand in the spec's order (`order`); in two columns
 * each keeps its column, in the same order. A part with nothing to show takes no room.
 */
function Slot({ order, children }: { order: string; children: ReactNode }) {
    return <div className={cn("work-slot min-w-0 empty:hidden", order)}>{children}</div>;
}

function ItemDetail({
    data,
    host,
    onOpenItem,
    onHeadInView,
}: {
    data: ShowResult;
    host: ItemPanelProps["host"];
    onOpenItem: (ref: string) => void;
    /** Told whether the head's title is in sight under the bar, on every scroll and resize. */
    onHeadInView?: (inView: boolean) => void;
}) {
    const item = data.item;
    const edit = useWorkWrite("edit");
    const [notice, dismiss] = useRemoteNotice(data);
    // The revision and the title the title edit started from: a save names it, and a change since shows here.
    const titleBase = useRef({ rev: item.rev, title: item.title });
    const save = (patch: { title?: string; body?: string | null; acceptance?: string | null }, ifRev?: number) =>
        edit.mutateAsync({
            params: { ref: item.id, ...patch, ...(ifRev !== undefined ? { ifRev } : {}) },
            call: { project: item.project },
        });
    // The path above, then this item's ref: the breadcrumb takes its last crumb as the page itself, so without the ref
    // the parent would be plain text. The title stands right under it. A long title is cut, so the path stays one line.
    const above = data.ancestors.map((row) => ({
        label: row.title.length > CRUMB_CHARS ? `${row.title.slice(0, CRUMB_CHARS - 1)}…` : row.title,
        // A real link: Cmd-click opens the ancestor in a new tab, a plain click opens it here.
        href: itemHref(row.ref),
        onClick: (event: MouseEvent<HTMLElement>) => {
            if (!isPlainClick(event)) {
                return;
            }

            event.preventDefault();
            onOpenItem(row.ref);
        },
    }));
    const crumbs = [...above, { label: item.id }];
    const titleMoved = item.title !== titleBase.current.title;
    const headRef = useRef<HTMLDivElement>(null);
    useHeadInView(headRef, onHeadInView);
    // On its own page the title stands in the main column, the state beside it at the top of the rail, the proof in
    // the activity, and the path in the page's bar.
    const page = host === "page";
    // An item that an event outside ended says so under its title, with its Undo: nobody here said that it is done.
    const proof = proofOf(data.log);
    const proofOnTop = !page || (proof?.byEvent === true && item.state === proof.state);

    const stateControl = (
        <StateControl
            itemRef={item.id}
            title={item.title}
            state={item.state}
            project={item.project}
            outside={item.fields.blockers?.length ?? 0}
        />
    );

    const head = (
        <div className="flex flex-col gap-2" ref={headRef}>
            {!page && data.ancestors.length > 0 && (
                <div data-field="ancestors" className="min-w-0 text-xs">
                    <Breadcrumb items={crumbs} ariaLabel="Path above this item" />
                </div>
            )}
            <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {/* The type and the severity as their labels, in the look the settings give them (w_iuxbgqtw). */}
                <span className="inline-flex items-center" data-field="type-head">
                    <LabelChip kind="type" value={item.type} />
                </span>
                {item.severity !== undefined && (
                    <span className="inline-flex items-center" data-field="severity-head">
                        <LabelChip kind="severity" value={item.severity} />
                    </span>
                )}
                <span className="work-ref">{item.id}</span>
                <UnsentComment itemRef={item.id} head={headRef} />
            </div>
            <RecordTitle data-e2e="work-item-title">
                <InlineText
                    label="Title"
                    value={item.title}
                    placeholder="No title"
                    onStart={() => {
                        titleBase.current = { rev: item.rev, title: item.title };
                    }}
                    note={
                        titleMoved ? (
                            <p className="mt-1 text-xs work-tone-warn" role="status">
                                Changed elsewhere to “{item.title}”. Enter saves yours over it, Escape keeps theirs.
                            </p>
                        ) : null
                    }
                    onSave={async (title) => {
                        try {
                            await save({ title }, titleBase.current.rev);
                        } catch (error) {
                            const conflict = revConflictOf(error);

                            if (conflict === null) {
                                throw error;
                            }

                            // The next Enter is the person's answer: keep theirs by Escape, or save over it.
                            titleBase.current = { rev: conflict.rev, title: item.title };
                            throw new Error(
                                `${conflict.changedBy ?? "Another session"} changed this item while you edited the title. Enter saves yours over it, Escape keeps theirs.`
                            );
                        }
                    }}
                />
            </RecordTitle>
            <OriginLine origin={item.fields.origin} link age className="text-xs" />
            {typeof item.fields.origin?.quote === "string" && (
                <blockquote
                    className="m-0 border-s-2 border-border ps-3 text-sm text-muted-foreground [overflow-wrap:anywhere]"
                    data-field="origin-quote"
                >
                    {item.fields.origin.quote}
                </blockquote>
            )}
            <OriginReply key={`${item.id}:origin`} item={item} />
            <AgentStart key={`${item.id}:agent`} item={item} />
            {!page && stateControl}
            {notice !== null && <NoticeBar notice={notice} onDismiss={dismiss} />}
            {proofOnTop && <ProofBlock data={data} />}
        </div>
    );

    const text = (
        <TextBlock
            key={`${item.id}:body`}
            itemRef={item.id}
            rev={item.rev}
            label="Text"
            count={checklistLabel(checklistOf(item.body))}
            field="body"
            value={item.body}
            empty="No text yet."
            onOpenItem={onOpenItem}
            onSave={(body, ifRev) => save({ body }, ifRev)}
        />
    );

    const acceptance = (
        <TextBlock
            key={`${item.id}:acceptance`}
            itemRef={item.id}
            rev={item.rev}
            label="Acceptance"
            count={checklistLabel(checklistOf(item.acceptance))}
            field="acceptance"
            value={item.acceptance}
            empty="No acceptance yet."
            onOpenItem={onOpenItem}
            onSave={(acceptance, ifRev) => save({ acceptance }, ifRev)}
        />
    );

    const children = (
        <Section
            title="Children"
            count={data.children.length > 0 ? data.children.length : undefined}
            action={<ChildActions data={data} />}
        >
            <Children data={data} onOpenItem={onOpenItem} />
        </Section>
    );

    const references = (
        <Section title="References">
            <References data={data} onOpenItem={onOpenItem} />
        </Section>
    );

    const propertiesSection = (
        <Section title="Properties">
            <Properties data={data} onOpenItem={onOpenItem} variant={page ? "rail" : "all"} />
        </Section>
    );

    // Links and files are attachments; the Pointers count counts the rows under it (a section of attachments only
    // read "Pointers 2" over "No pointers").
    const pointerCount = outsidePointers(data).length;
    const outside = (
        <>
            <Slot order="order-7">
                <Section title="Attachments">
                    <Attachments data={data} />
                </Section>
            </Slot>
            {pointerCount > 0 && (
                <Slot order="order-8">
                    <Section title={<Term word="pointers" />} count={pointerCount}>
                        <Pointers data={data} />
                    </Section>
                </Slot>
            )}
            {(data.pairings ?? []).length > 0 && (
                <Slot order="order-9">
                    <Section title={<Term word="pairings" />}>
                        <Pairings data={data} />
                    </Section>
                </Slot>
            )}
        </>
    );

    const details = <StoreDetails data={data} />;

    const activity = (
        <Section title="Activity">
            <Activity data={data} onOpenItem={onOpenItem} proof={proofOnTop ? undefined : <ProofBlock data={data} />} />
        </Section>
    );

    // One layout for every host, laid out by the panel's own width (a container query), never the window's: one column
    // in the order of the spec, and from 56rem on, in a page or a dialog, the document, the children and the activity on
    // the left with the fields and the links on the right. The side panel stays one column at any width. The room at
    // the bottom keeps the last activity rows clear of a note that slides in over the corner.
    const split = host !== "drawer";
    const aside = useAsideWidth(host);
    const asideDefault = page ? PAGE_ASIDE_WIDTH : null;
    // The element, not a ref object: the grip measures it once it exists (SplitGrip).
    const [splitBox, setSplitBox] = useState<HTMLDivElement | null>(null);

    return (
        <RecordFlow className="flex flex-col gap-6 px-4 py-4 pb-16" data-item={item.id}>
            <BackendLinkScope root={data.repository?.root} project={item.project}>
                <EditPlacesProvider>
                    <div className="work-item-detail @container flex min-w-0 flex-col gap-5" data-variant={host}>
                        {!page && head}
                        <div
                            ref={setSplitBox}
                            className={cn(
                                "flex min-w-0 flex-col gap-5",
                                split && SPLIT_GRID,
                                split && "work-item-split"
                            )}
                            style={split ? asideStyle(aside.saved ?? asideDefault) : undefined}
                        >
                            {split && <SplitGrip container={splitBox} width={aside} defaultWidth={asideDefault} />}
                            <div className={cn("contents", split && SPLIT_COLUMN)} data-column="main">
                                {page && <Slot order="-order-2">{head}</Slot>}
                                {page && (
                                    <Slot order="order-2">
                                        <Properties data={data} onOpenItem={onOpenItem} variant="facts" />
                                    </Slot>
                                )}
                                <Slot order="order-3">{text}</Slot>
                                <Slot order="order-4">{acceptance}</Slot>
                                <Slot order="order-5">{children}</Slot>
                                <Slot order="order-10">{activity}</Slot>
                            </div>
                            <div className={cn("contents", split && SPLIT_COLUMN)} data-column="aside">
                                {page && <Slot order="-order-1">{stateControl}</Slot>}
                                <Slot order="order-1">{propertiesSection}</Slot>
                                <Slot order="order-2">
                                    <Waits data={data} />
                                </Slot>
                                <Slot order="order-6">{references}</Slot>
                                {outside}
                                <Slot order="order-11">{details}</Slot>
                            </div>
                        </div>
                    </div>
                </EditPlacesProvider>
            </BackendLinkScope>
        </RecordFlow>
    );
}

/** The revision, the rank and the raw read are for a person who debugs the store, so they sit folded at the end. */
function StoreDetails({ data }: { data: ShowResult }) {
    // The raw read holds the whole log, so it is written out only while someone looks at it.
    const [open, setOpen] = useState(false);
    const item = data.item;

    return (
        <details className="text-xs" data-section="details" onToggle={(event) => setOpen(event.currentTarget.open)}>
            <summary className="cursor-default text-muted-foreground">Details</summary>
            <dl className="mt-2 grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt className="text-muted-foreground">
                    <Term word="revision" />
                </dt>
                <dd className="work-ref">{item.rev}</dd>
                {item.rank !== undefined && (
                    <>
                        <dt className="text-muted-foreground">
                            <Term word="rank" />
                        </dt>
                        <dd className="work-ref">{item.rank}</dd>
                    </>
                )}
            </dl>
            {open && (
                <pre className="mt-2 max-h-96 overflow-auto rounded border border-[var(--work-hairline)] p-2 font-mono text-[0.6875rem]">
                    {SafeJSON.stringify(data, { strict: true }, 2)}
                </pre>
            )}
        </details>
    );
}
