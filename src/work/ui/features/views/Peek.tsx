/**
 * The peek (M2-30): a small card of an item, its text, its last change, its references and its children, without
 * opening the detail that moves the list. Space on a focused grid row opens it and Space or Escape closes it; a
 * pointer resting on an item title (a grid row, a search result, a calendar chip) opens it after the delay of the
 * `peek` setting, which can turn hover off.
 */

import { InlineError } from "@app/work/ui/components/Failure";
import { ItemLink } from "@app/work/ui/components/ItemLink";
import { LabelChip, LabelIcon } from "@app/work/ui/components/LabelChip";
import { OriginLine } from "@app/work/ui/components/OriginLine";
import { PairedWords } from "@app/work/ui/components/PairingLink";
import { TimeCell } from "@app/work/ui/components/TimeCell";
import { WorkerName } from "@app/work/ui/components/WorkerName";
import { changeLine } from "@app/work/ui/features/detail/model";
import { CopyButton } from "@app/work/ui/features/detail/Outside";
import { useItem } from "@app/work/ui/lib/hooks";
import { labelWords } from "@app/work/ui/lib/labels";
import { useEscapeLayer } from "@app/work/ui/lib/layers";
import { knownPairing, type PairingFace } from "@app/work/ui/lib/pairing";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import type { TimeOptions } from "@app/work/ui/lib/time-tone";
import { stateFace, toneClass } from "@app/work/ui/lib/vocab";
import type { Change } from "@genesiscz/utils/work/model/change";
import type { ItemState } from "@genesiscz/utils/work/model/vocab";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { PinButton } from "./PinButton";
import { chainLinks, chainWords, plainText } from "./search-model";

/** What opens a peek: a grid row link (Space and hover) or any element that names an item for it (hover). */
const HOVER_TARGET = "[data-task-id], [data-peek-ref]";
const KEY_TARGET = "[data-row-link][data-task-id], [data-peek-ref]";
const CARD_WIDTH = 360;

function refOf(element: Element): string | undefined {
    if (!(element instanceof HTMLElement)) {
        return undefined;
    }

    return element.dataset.peekRef ?? element.dataset.taskId ?? undefined;
}

function typesText(target: EventTarget | null): boolean {
    return (
        target instanceof HTMLElement &&
        (target.isContentEditable || target.matches("input, textarea, select, [role=textbox], [role=combobox]"))
    );
}

interface PeekState {
    ref: string;
    anchor: HTMLElement;
    via: "key" | "hover";
}

/** The links the card lists before "Show N more". */
const LINKS_SHOWN = 5;

/** The last change as the item's activity says it: who, what, and when by the shared time cell. */
function LastChange({
    change,
    state,
    time,
    pairings,
}: {
    change: Change;
    state: ItemState;
    time: TimeOptions;
    pairings: readonly PairingFace[] | undefined;
}) {
    const line = changeLine(change);
    const text = line.text === undefined ? "" : plainText(line.text);

    return (
        <p className="m-0 flex min-w-0 flex-wrap items-center gap-x-1 text-xs text-muted-foreground" data-peek-last="">
            <WorkerName who={change.actor} className="max-w-[12rem]" />
            <span>
                {line.pairing !== undefined ? (
                    <PairedWords pairing={knownPairing(line.pairing, pairings)} />
                ) : (
                    line.title
                )}
                ,
            </span>
            <TimeCell at={change.ts} kind="updated" state={state} options={time} />
            {text !== "" && (
                <span className="w-full truncate" title={text}>
                    {text.length > 120 ? `${text.slice(0, 120)}…` : text}
                </span>
            )}
        </p>
    );
}

export function PeekCard({ itemRef, onOpen }: { itemRef: string; onOpen: (ref: string) => void }) {
    const shown = useItem(itemRef);
    const { settings } = useWorkSettings(shown.data?.item.project);
    const [allLinks, setAllLinks] = useState(false);

    if (shown.data === undefined) {
        return shown.error === null ? (
            <p className="m-0 text-xs text-muted-foreground">Reading…</p>
        ) : (
            <InlineError error={shown.error} verb="read" onRetry={() => void shown.refetch()} className="m-0" />
        );
    }

    const { item, log, refs, children, rollup } = shown.data;
    const state = stateFace(item.state);
    const body = item.body === undefined ? "" : plainText(item.body);
    const last = log.at(-1);
    const links = chainLinks(refs);
    const shownLinks = allLinks ? links : links.slice(0, LINKS_SHOWN);
    const open = rollup?.open ?? children.filter((child) => child.state !== "done" && child.state !== "dropped").length;
    const total = rollup?.total ?? children.length;
    const assignee = item.fields.assignee;

    return (
        <div className="flex flex-col gap-2 text-[0.8125rem]">
            {/* The chips wrap to a second line whole, never cut inside their word (X-12); the ref, which its copy
                control keeps, is the only part that may shorten. */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                <LabelIcon kind="type" value={item.type} />
                <span className="sr-only">{labelWords("type", item.type)}</span>
                <span className="work-ref min-w-0 truncate" title={item.id}>
                    {item.id}
                </span>
                <CopyButton text={item.id} label="Copy the ref" />
                <span className={toneClass(state.tone)}>{state.label}</span>
                {item.severity !== undefined && (
                    <LabelChip kind="severity" value={item.severity} className="flex-none" />
                )}
                <LabelChip kind="project" value={item.project} className="flex-none" />
                <span className="ml-auto">
                    <PinButton kind="item" pinRef={item.id} label={item.title} />
                </span>
            </div>
            <p className="m-0 font-medium leading-5 text-foreground">{item.title}</p>
            <OriginLine origin={item.fields.origin} link age className="text-xs" />
            {(item.worker !== undefined || assignee !== undefined) && (
                <p className="m-0 flex min-w-0 items-center gap-1 text-xs text-muted-foreground" data-peek-who="">
                    {item.worker !== undefined ? "Claimed by" : "Given to"}
                    <WorkerName who={item.worker ?? assignee ?? ""} className="min-w-0" />
                </p>
            )}
            <p className="m-0 line-clamp-4 text-muted-foreground">
                {body.length === 0 ? "No text." : body.length > 280 ? `${body.slice(0, 280)}…` : body}
            </p>
            {total > 0 && (
                <p className="m-0 text-xs text-muted-foreground">
                    {total === 1 ? "1 item below" : `${total} items below`}, {open} open
                </p>
            )}
            {links.length > 0 && (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs" data-peek-links="">
                    {shownLinks.map((link) => (
                        <li key={`${link.direction}:${link.kind}:${link.ref}`}>
                            <span className="text-muted-foreground">{chainWords(link)} </span>
                            <ItemLink
                                itemRef={link.ref}
                                onOpen={onOpen}
                                className="work-ref hover:underline"
                                data-peek-ref={link.ref}
                            >
                                {link.ref}
                            </ItemLink>
                        </li>
                    ))}
                    {links.length > LINKS_SHOWN && (
                        <li>
                            <button
                                type="button"
                                className="work-link px-0 text-xs"
                                aria-expanded={allLinks}
                                onClick={() => setAllLinks((shownAll) => !shownAll)}
                            >
                                {allLinks ? "Show fewer" : `Show ${links.length - LINKS_SHOWN} more`}
                            </button>
                        </li>
                    )}
                </ul>
            )}
            {last !== undefined && (
                <LastChange change={last} state={item.state} time={settings.time} pairings={shown.data.pairings} />
            )}
            <div className="flex items-center gap-3 pt-1 text-xs">
                <button type="button" className="work-link" onClick={() => onOpen(item.id)}>
                    Open
                </button>
                <span className="text-muted-foreground">Space or Escape closes it</span>
            </div>
        </div>
    );
}

/** Listens for Space on grid rows and for a pointer resting on item titles, and draws the one peek card. */
export function PeekHost() {
    const { settings } = useWorkSettings();
    const [peek, setPeek] = useState<PeekState | null>(null);
    const timer = useRef<number | undefined>(undefined);
    const card = useRef<HTMLDivElement | null>(null);
    const navigate = useNavigate();
    const place = useRouterState({ select: (state) => state.location.href });
    const hover = settings.peek.hover;
    const delay = settings.peek.delayMs;

    const close = (refocus: boolean) => {
        setPeek((current) => {
            if (refocus && current?.via === "key") {
                current.anchor.focus();
            }

            return null;
        });
    };

    useEscapeLayer(peek !== null, () => close(true));

    // A new place (an item opened, a filter) leaves the card behind.
    useEffect(() => {
        setPeek(null);
    }, [place]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== " " || event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) {
                return;
            }

            if (typesText(event.target) || !(event.target instanceof Element)) {
                return;
            }

            const anchor = event.target.closest<HTMLElement>(KEY_TARGET);
            const ref = anchor === null ? undefined : refOf(anchor);

            if (anchor === null || ref === undefined) {
                return;
            }

            event.preventDefault();
            setPeek((current) => (current?.ref === ref ? null : { ref, anchor, via: "key" }));
        };

        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, []);

    useEffect(() => {
        if (!hover) {
            return;
        }

        // A card opens only after the pointer moved onto a title and stayed there (Y-07). Rows that appear or move under
        // a resting pointer ("6 more children", a list that grows, a scroll) fire `pointerover` with no move, so the
        // host follows `pointermove`, and a move to the point it already had (sent after a layout change) is no move.
        let over: Element | null = null;
        let at: { x: number; y: number } | null = null;
        const stop = () => window.clearTimeout(timer.current);
        const onMove = (event: PointerEvent) => {
            if (event.pointerType === "touch" || !(event.target instanceof Element)) {
                return;
            }

            if (at !== null && at.x === event.clientX && at.y === event.clientY) {
                return;
            }

            at = { x: event.clientX, y: event.clientY };

            if (card.current?.contains(event.target)) {
                over = card.current;
                stop();
                return;
            }

            const anchor = event.target.closest<HTMLElement>(HOVER_TARGET);

            // Still on the same title, or still off every title: the timer that runs goes on.
            if (anchor === over) {
                return;
            }

            over = anchor;
            const ref = anchor === null ? undefined : refOf(anchor);
            stop();

            if (anchor === null || ref === undefined) {
                // Off the title and off the card: a hover card goes after a short grace.
                timer.current = window.setTimeout(
                    () => setPeek((current) => (current?.via === "hover" ? null : current)),
                    250
                );
                return;
            }

            timer.current = window.setTimeout(() => {
                // A person typing (the add row, a title, a search) gets no card over the field.
                if (typesText(document.activeElement)) {
                    return;
                }

                setPeek((current) => (current?.via === "key" ? current : { ref, anchor, via: "hover" }));
            }, delay);
        };

        document.addEventListener("pointermove", onMove, { passive: true });
        return () => {
            stop();
            document.removeEventListener("pointermove", onMove);
        };
    }, [hover, delay]);

    if (peek === null || typeof document === "undefined" || !peek.anchor.isConnected) {
        return null;
    }

    const rect = peek.anchor.getBoundingClientRect();
    const below = rect.bottom + 300 < window.innerHeight;
    const left = Math.min(Math.max(8, rect.left), window.innerWidth - CARD_WIDTH - 8);

    return createPortal(
        <div
            ref={card}
            role="dialog"
            aria-label={`Peek of ${peek.ref}`}
            data-peek={peek.ref}
            className="fixed z-50 rounded-md border border-border bg-popover p-3 text-popover-foreground shadow-lg"
            style={{
                width: CARD_WIDTH,
                left,
                ...(below ? { top: rect.bottom + 6 } : { bottom: window.innerHeight - rect.top + 6 }),
            }}
        >
            <PeekCard
                itemRef={peek.ref}
                onOpen={(ref) => {
                    setPeek(null);

                    // The row's own link opens it where the settings say; elsewhere the item's page.
                    if (peek.anchor.matches("[data-row-link]")) {
                        peek.anchor.click();
                        return;
                    }

                    void navigate({ to: "/item/$ref", params: { ref } });
                }}
            />
        </div>,
        document.body
    );
}
