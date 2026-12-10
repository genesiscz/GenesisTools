/**
 * The peek (M2-30): a small card of an item, its text, its last change, its references and its children, without
 * opening the detail that moves the list. Space on a focused grid row opens it and Space or Escape closes it; a
 * pointer resting on an item title (a grid row, a search result, a calendar chip) opens it after the delay of the
 * `peek` setting, which can turn hover off.
 */

import { formatDate } from "@app/work/ui/lib/dates";
import { useItem } from "@app/work/ui/lib/hooks";
import { useEscapeLayer } from "@app/work/ui/lib/layers";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { stateFace, toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { cn } from "@genesiscz/utils/ui/lib/utils";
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

/** One line for a change of the log. */
function lastChangeText(change: { kind: string; payload: unknown; ts: string }): string {
    const payload: Record<string, unknown> =
        typeof change.payload === "object" && change.payload !== null ? { ...change.payload } : {};
    const when = formatDate(change.ts, "relative");

    if (change.kind === "moved" && typeof payload.to === "string") {
        return `Moved to ${stateFace(payload.to).label.toLowerCase()}, ${when}`;
    }

    if (change.kind === "commented" && typeof payload.text === "string") {
        const text = plainText(payload.text);
        return `Comment, ${when}: ${text.length > 120 ? `${text.slice(0, 120)}…` : text}`;
    }

    if (change.kind === "edited" && typeof payload.set === "object" && payload.set !== null) {
        return `Edited ${Object.keys(payload.set).join(", ")}, ${when}`;
    }

    return `${change.kind[0]?.toUpperCase() ?? ""}${change.kind.slice(1)}, ${when}`;
}

export function PeekCard({ itemRef, onOpen }: { itemRef: string; onOpen: (ref: string) => void }) {
    const shown = useItem(itemRef);

    if (shown.data === undefined) {
        return (
            <p className="m-0 text-xs text-muted-foreground">{shown.error === null ? "Reading…" : "Not readable."}</p>
        );
    }

    const { item, log, refs, children, rollup } = shown.data;
    const type = typeFace(item.type);
    const state = stateFace(item.state);
    const TypeIcon = type.icon;
    const body = item.body === undefined ? "" : plainText(item.body);
    const last = log.at(-1);
    const links = chainLinks(refs);
    const open = rollup?.open ?? children.filter((child) => child.state !== "done" && child.state !== "dropped").length;
    const total = rollup?.total ?? children.length;

    return (
        <div className="flex flex-col gap-2 text-[0.8125rem]">
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
                <TypeIcon className={cn("size-3.5", toneClass(type.tone))} />
                <span className="work-ref">{item.id}</span>
                <span className={toneClass(state.tone)}>{state.label}</span>
                <span className="truncate">{item.project}</span>
                <span className="ml-auto">
                    <PinButton kind="item" pinRef={item.id} label={item.title} />
                </span>
            </div>
            <p className="m-0 font-medium leading-5 text-foreground">{item.title}</p>
            <p className="m-0 line-clamp-4 text-muted-foreground">
                {body.length === 0 ? "No text." : body.length > 280 ? `${body.slice(0, 280)}…` : body}
            </p>
            {total > 0 && (
                <p className="m-0 text-xs text-muted-foreground">
                    {total === 1 ? "1 item below" : `${total} items below`}, {open} open
                </p>
            )}
            {links.length > 0 && (
                <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-xs">
                    {links.slice(0, 5).map((link) => (
                        <li key={`${link.direction}:${link.kind}:${link.ref}`}>
                            <span className="text-muted-foreground">{chainWords(link)} </span>
                            <span className="work-ref">{link.ref}</span>
                        </li>
                    ))}
                    {links.length > 5 && <li className="text-muted-foreground">and {links.length - 5} more</li>}
                </ul>
            )}
            {last !== undefined && <p className="m-0 text-xs text-muted-foreground">{lastChangeText(last)}</p>}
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

        const stop = () => window.clearTimeout(timer.current);
        const onOver = (event: PointerEvent) => {
            if (event.pointerType === "touch" || !(event.target instanceof Element)) {
                return;
            }

            if (card.current?.contains(event.target)) {
                stop();
                return;
            }

            const anchor = event.target.closest<HTMLElement>(HOVER_TARGET);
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

        document.addEventListener("pointerover", onOver);
        return () => {
            stop();
            document.removeEventListener("pointerover", onOver);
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
