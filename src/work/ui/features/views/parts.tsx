/**
 * Pieces the view pages share: the detail beside the page (or over it), a project picker, and the open handler that
 * follows the "Where an item opens" setting.
 */
import { LabelIcon } from "@app/work/ui/components/LabelChip";
import { ItemPanel } from "@app/work/ui/features/detail/ItemPanel";
import { workQuery } from "@app/work/ui/lib/hooks";
import { useItemLinkOpensPage } from "@app/work/ui/lib/item-link";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@genesiscz/utils/ui/components/select";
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

/**
 * A view page with the open item beside it (the side panel setting) or over it (the dialog setting). With the page
 * setting a `?item=` link opens the item's own page, as on the project page.
 */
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
    useItemLinkOpensPage(item);

    return (
        <div className="work-body">
            <div className="work-main">{children}</div>
            {item !== undefined && settings.detailPlacement === "drawer" && (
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

/** The choice of every project; a select item cannot hold the empty value. */
const EVERY_PROJECT = "every-project";

/** Every project or one, each with its label's icon, in one line of the bar. */
export function ProjectSelect({
    value,
    onChange,
}: {
    value: string | undefined;
    onChange: (next: string | undefined) => void;
}) {
    const projects = useQuery(workQuery("projects", {}));
    const listed = projects.data ?? [];
    // A project the address names but the store no longer lists still shows as the choice, so the bar never goes blank.
    const names = value !== undefined && value !== ALL && !listed.includes(value) ? [value, ...listed] : listed;

    return (
        <Select
            value={value === undefined || value === ALL ? EVERY_PROJECT : value}
            onValueChange={(next) => onChange(next === EVERY_PROJECT ? undefined : next)}
        >
            <SelectTrigger className="h-7 w-auto gap-1 text-xs hover:bg-[var(--work-wash)]" aria-label="Project">
                <SelectValue />
            </SelectTrigger>
            <SelectContent>
                <SelectItem value={EVERY_PROJECT}>Every project</SelectItem>
                {names.map((name) => (
                    <SelectItem key={name} value={name}>
                        <span className="inline-flex min-w-0 items-center gap-1.5">
                            <LabelIcon kind="project" value={name} className="size-3.5" />
                            <span className="truncate">{name}</span>
                        </span>
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );
}

/** The outline read of one project or of all of them. */
export function scopeParams(project: string | undefined): { project: string } | { all: true } {
    return project === undefined ? { all: true } : { project };
}
