/**
 * Where the create dialog lives: one host in the shell listens to `openCreate`, registers the create commands for
 * the command menu, and gives the c and Shift C keys a meaning on every page (M1-1). A view that handles c itself
 * (the grid's inline add beside a row) takes the press first; the host acts only on a press nobody took.
 */

import { PowerHost } from "@app/work/ui/features/power";
import { registerCommands } from "@app/work/ui/lib/commands";
import { type CreatePrefill, openCreate, useCreateRequest } from "@app/work/ui/lib/create";
import { letterKeysOn } from "@app/work/ui/lib/keys";
import { typesText } from "@app/work/ui/lib/layers";
import { SafeJSON } from "@genesiscz/utils/json";
import { Button } from "@ui/vitrinka/atoms/button";
import { Plus } from "lucide-react";
import { useEffect, useRef } from "react";
import { CreateDialog } from "./CreateDialog";

export interface CreateHostProps {
    /** The project of the page; the dialog starts in it. */
    project?: string;
    /** The item on screen (its page or the detail beside a view); Shift C and "New item under" add below it. */
    item?: string;
    itemTitle?: string;
}

/** True while any dialog is open: a key then belongs to it, never to the page behind. */
function dialogOpen(): boolean {
    // A closed panel can stay in the page, inert and hidden (the undo toast's panel); it does not count.
    return [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')].some(
        (element) => element.closest("[inert]") === null && element.getClientRects().length > 0
    );
}

export function CreateHost({ project, item, itemTitle }: CreateHostProps) {
    const [request, close] = useCreateRequest();
    const place = useRef({ project, item });
    place.current = { project, item };

    useEffect(() => {
        const under = (): CreatePrefill => ({ project: place.current.project, parent: place.current.item });

        return registerCommands([
            { id: "create-item", title: "New item", keys: ["c"], group: "Create", run: () => openCreate({ project }) },
            {
                id: "create-child",
                title: itemTitle === undefined ? "New item under the open item" : `New item under "${itemTitle}"`,
                keys: ["shift+c"],
                group: "Create",
                when: () => place.current.item !== undefined,
                run: () => openCreate(under()),
            },
            {
                id: "create-epic",
                title: "New epic",
                group: "Create",
                run: () => openCreate({ project, type: "epic" }),
            },
            { id: "create-bug", title: "New bug", group: "Create", run: () => openCreate({ project, type: "bug" }) },
        ]);
    }, [project, itemTitle]);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent): void => {
            if (event.metaKey || event.ctrlKey || event.altKey || event.key.toLowerCase() !== "c") {
                return;
            }

            if (!letterKeysOn() || typesText(event.target) || dialogOpen()) {
                return;
            }

            // After every listener of this press ran: a view that handled c (and marked the press) keeps it.
            setTimeout(() => {
                if (event.defaultPrevented) {
                    return;
                }

                const { project: now, item: open } = place.current;
                openCreate(event.shiftKey && open !== undefined ? { project: now, parent: open } : { project: now });
            }, 0);
        };

        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, []);

    return (
        <>
            {/* The power dialogs (paste many, duplicate, split, convert, hand off, spot) share this host's place. */}
            <PowerHost project={project} item={item} itemTitle={itemTitle} />
            {request !== null && (
                <CreateDialog key={SafeJSON.stringify(request)} prefill={request} project={project} onClose={close} />
            )}
        </>
    );
}

/** The top bar's New button: a clear primary action on every page (W1-10). */
export function NewItemButton({ project }: { project?: string }) {
    return (
        <Button
            variant="primary"
            size="sm"
            title="New item (C)"
            aria-label="New item"
            data-e2e="work-new-item"
            onClick={() => openCreate({ project })}
        >
            <Plus aria-hidden="true" className="size-3.5" />
            <span className="hidden sm:inline">New</span>
        </Button>
    );
}

/** The button of an empty state: "New task", "New epic", with the place it was opened from. */
export function CreateAction({ label, prefill }: { label: string; prefill: CreatePrefill }) {
    return (
        <Button variant="secondary" size="sm" data-e2e="work-create-action" onClick={() => openCreate(prefill)}>
            <Plus aria-hidden="true" className="size-3.5" />
            {label}
        </Button>
    );
}
