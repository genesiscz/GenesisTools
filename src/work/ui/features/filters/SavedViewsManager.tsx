import { LabelChip } from "@app/work/ui/components/LabelChip";
import { FilterValue } from "@app/work/ui/features/filters/FilterValue";
import {
    filterChips,
    parseViewSearch,
    upsertView,
    viewPatch,
    viewSearchString,
    type WebView,
    withParentScope,
} from "@app/work/ui/features/filters/filters";
import { removeWithUndo } from "@app/work/ui/features/filters/SavedViews";
import { useWebViews } from "@app/work/ui/features/filters/views-store";
import { useNavigate } from "@tanstack/react-router";
import { Button } from "@ui/arc/button/button";
import { Input } from "@ui/arc/input/input";
import { Fragment, useState } from "react";

/** The words of a view's filter, for a list: "Severity · High, Tag · perf", or "no filter". */
export function viewSummary(view: WebView): string {
    const search = parseViewSearch(view.search);
    const words = filterChips(search).map((chip) => `${chip.label} · ${chip.value}`);

    if (search.q !== undefined) {
        words.unshift(`"${search.q}"`);
    }

    return words.length === 0 ? "no filter" : words.join(", ");
}

/** The same summary drawn: a type, a severity or a project as its label (w_r87d4sl5), every other value as words. */
function ViewSummary({ view }: { view: WebView }) {
    const search = parseViewSearch(view.search);
    const chips = filterChips(search);
    const lead = search.q === undefined ? [] : [`"${search.q}"`];

    if (chips.length === 0 && lead.length === 0) {
        return <>no filter</>;
    }

    return (
        <>
            {lead}
            {chips.map((chip, index) => (
                <Fragment key={chip.id}>
                    {index > 0 || lead.length > 0 ? ", " : ""}
                    {chip.label} · {chip.faces === undefined ? chip.value : <FilterValue faces={chip.faces} />}
                </Fragment>
            ))}
        </>
    );
}

/**
 * Every saved view of the store, for the Settings page (W3-46): open one, rename it, edit its filter as the address
 * text, or remove it with an undo note.
 */
export function SavedViewsManager() {
    const navigate = useNavigate();
    const { views, update } = useWebViews();
    const [editing, setEditing] = useState<{ id: string; name: string; search: string } | undefined>();

    if (views.length === 0) {
        return (
            <p className="text-muted-foreground text-sm">
                No saved views yet. Save one from the Views menu of a project.
            </p>
        );
    }

    const open = (view: WebView) => {
        const search = viewPatch(parseViewSearch(view.search));

        if (view.scope === "all") {
            void navigate({ to: "/all", search });
            return;
        }

        void navigate({ to: "/p/$project", params: { project: view.scope }, search });
    };

    return (
        <ul className="flex flex-col" data-e2e="work-views-manager">
            {views.map((view) =>
                editing?.id === view.id ? (
                    <li key={view.id} className="py-2">
                        <form
                            className="flex flex-wrap items-end gap-2"
                            onSubmit={(event) => {
                                event.preventDefault();
                                const name = editing.name.trim();
                                const text = editing.search.trim();
                                const search = viewSearchString(
                                    parseViewSearch(text.startsWith("?") ? text : `?${text}`)
                                );

                                // A view for every project names no parent: an item belongs to one project.
                                if (name.length > 0) {
                                    const next = withParentScope({ ...view, name, search }, undefined);
                                    void update((list) => upsertView(list, next));
                                }

                                setEditing(undefined);
                            }}
                        >
                            <div className="w-48">
                                <Input
                                    label="Name"
                                    value={editing.name}
                                    autoFocus
                                    onChange={(event) => setEditing({ ...editing, name: event.target.value })}
                                />
                            </div>
                            <div className="min-w-64 flex-1">
                                <Input
                                    label="Filter, as the address writes it"
                                    value={editing.search}
                                    placeholder="severity=critical&tag=perf"
                                    onChange={(event) => setEditing({ ...editing, search: event.target.value })}
                                />
                            </div>
                            <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(undefined)}>
                                Cancel
                            </Button>
                            <Button type="submit" size="sm">
                                Save
                            </Button>
                        </form>
                    </li>
                ) : (
                    <li key={view.id} className="flex items-center gap-3 py-1.5">
                        <button
                            type="button"
                            className="work-link min-w-0 truncate text-start font-medium"
                            title={view.name}
                            onClick={() => open(view)}
                        >
                            {view.name}
                        </button>
                        <span
                            className="min-w-0 flex-1 truncate text-muted-foreground text-xs"
                            title={`${viewSummary(view)} · ${view.scope === "all" ? "Every project" : view.scope}`}
                        >
                            <ViewSummary view={view} /> ·{" "}
                            {view.scope === "all" ? "Every project" : <LabelChip kind="project" value={view.scope} />}
                        </span>
                        <Button
                            variant="ghost"
                            size="sm"
                            onClick={() =>
                                setEditing({ id: view.id, name: view.name, search: view.search.replace(/^\?/, "") })
                            }
                        >
                            Edit
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => removeWithUndo(views, view, update)}>
                            Remove
                        </Button>
                    </li>
                )
            )}
        </ul>
    );
}
