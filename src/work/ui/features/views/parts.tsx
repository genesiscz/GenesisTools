/**
 * Pieces the view pages share: the detail beside the page (or over it), a project picker, and the open handler that
 * follows the "Where an item opens" setting.
 */
import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";

export const ALL = "";

/** The item opens where the settings say: its own page, or beside or over the page through `?item=`. */
export function useOpenItem(setItem: (ref: string | undefined) => void): (ref: string) => void {
    const { settings } = useWorkSettings();
    const navigate = useNavigate();

    return (ref) => {
        if (settings.detailPlacement === "page") {
            void navigate({ to: "/item/$ref", params: { ref } });
            return;
        }

        setItem(ref);
    };
}

/** A view page with the open item beside it (or over it as a dialog). */
export function WithDetail({
    item,
    onClose,
    onOpenItem,
    children,
}: {
    item: string | undefined;
    onClose: () => void;
    onOpenItem: (ref: string) => void;
    children: ReactNode;
}) {
    const { settings } = useWorkSettings();

    return (
        <div className="work-body">
            <div className="work-main">{children}</div>
            {item !== undefined && settings.detailPlacement !== "modal" && (
                <aside className="work-detail" aria-label="Item detail">
                    <ItemPanel itemRef={item} host="drawer" onClose={onClose} onOpenItem={onOpenItem} />
                </aside>
            )}
            {item !== undefined && settings.detailPlacement === "modal" && (
                <ItemPanel itemRef={item} host="modal" onClose={onClose} onOpenItem={onOpenItem} />
            )}
        </div>
    );
}

/** Every project or one: a native select, so it stays one line in the bar. */
export function ProjectSelect({
    value,
    onChange,
}: {
    value: string | undefined;
    onChange: (next: string | undefined) => void;
}) {
    const projects = useQuery(workQuery("projects", {}));

    return (
        <select
            aria-label="Project"
            className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
            value={value ?? ALL}
            onChange={(event) => onChange(event.currentTarget.value === ALL ? undefined : event.currentTarget.value)}
        >
            <option value={ALL}>Every project</option>
            {(projects.data ?? []).map((name) => (
                <option key={name} value={name}>
                    {name}
                </option>
            ))}
        </select>
    );
}

/** The outline read of one project or of all of them. */
export function scopeParams(project: string | undefined): { project: string } | { all: true } {
    return project === undefined ? { all: true } : { project };
}
