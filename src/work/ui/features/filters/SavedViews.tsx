import {
    BUILTIN_VIEWS,
    hasFilter,
    newViewId,
    parseViewSearch,
    removeView,
    restoreView,
    upsertView,
    viewMatches,
    viewNamed,
    viewPatch,
    viewSearchString,
    viewsFor,
    type WebView,
    withParentScope,
} from "@app/work/ui/features/filters/filters";
import { BuiltinViews } from "@app/work/ui/features/filters/QuickViews";
import { useWebViews } from "@app/work/ui/features/filters/views-store";
import { formField, useKeptText } from "@app/work/ui/lib/drafts";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { useWorkSettings, type WebSettings } from "@app/work/ui/lib/settings";
import { pushUndo } from "@app/work/ui/lib/undo";
import { Button } from "@ui/arc/button/button";
import { Input } from "@ui/arc/input/input";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/arc/popover/popover";
import { Bookmark, Check, Pencil, RefreshCw, Trash2 } from "lucide-react";
import { useRef, useState } from "react";

interface SavedViewsProps {
    /** True while the popover shows; the filter line's "Save as view" opens it too. */
    open: boolean;
    onOpenChange: (open: boolean) => void;
    project: string;
    search: WorkSearch;
    onSearchChange: (patch: Partial<WorkSearch>) => void;
}

/** The name of the view the search shows now: a saved one first, then a built-in one. */
export function currentViewName(views: readonly WebView[], search: WorkSearch, today: Date): string | undefined {
    const saved = views.find((view) => viewMatches(parseViewSearch(view.search), search));

    if (saved !== undefined) {
        return saved.name;
    }

    return BUILTIN_VIEWS.find((view) => viewMatches(view.search(today), search))?.name;
}

/** The columns and sort a view brings, as a settings patch; nothing when the view saved none. */
export function viewDisplay(view: WebView, settings: WebSettings): Partial<WebSettings> {
    const patch: Partial<WebSettings> = {};

    if (view.columns !== undefined && view.columns.length > 0) {
        const wanted = view.columns;
        const shown = wanted.flatMap((id) => {
            const column = settings.columns.find((entry) => entry.id === id);
            return column === undefined ? [] : [{ ...column, visible: true }];
        });
        const rest = settings.columns
            .filter((column) => !wanted.includes(column.id))
            .map((column) => ({ ...column, visible: false }));
        patch.columns = [...shown, ...rest];
    }

    if (view.sort !== undefined) {
        patch.sort = view.sort;
    }

    return patch;
}

/** Takes a saved view off the list, with an undo note that puts it back in its place (W2-39). */
export function removeWithUndo(
    views: readonly WebView[],
    view: WebView,
    update: (change: (views: readonly WebView[]) => WebView[]) => Promise<void>
): void {
    const at = views.findIndex((entry) => entry.id === view.id);
    void update((list) => removeView(list, view.id));
    pushUndo({
        label: `Removed the view ${view.name}`,
        undo: () => update((list) => restoreView(list, view, at)),
        redo: () => update((list) => removeView(list, view.id)),
    });
}

/** The name a person types for a new saved view. */
const VIEW_NAME_FIELD = formField("view-name");

/** The built-in views and the saved views of this store. Applying one replaces the filter in the URL. */
export function SavedViews({ open, onOpenChange, project, search, onSearchChange }: SavedViewsProps) {
    const [settings, setSettings] = useWorkSettings(project);
    const { views, source, update } = useWebViews();
    const nameRef = useRef<HTMLInputElement>(null);
    // The name typed for a new view waits as a draft of this page, so a reload or another page does not lose it.
    const [name, setName, clearName] = useKeptText(`views:${project === "" ? "all" : project}`, VIEW_NAME_FIELD);
    const [onlyHere, setOnlyHere] = useState(false);
    const [replacing, setReplacing] = useState<WebView | undefined>();
    const [renaming, setRenaming] = useState<{ id: string; name: string } | undefined>();
    // The parent opens and closes this popover too ("Save as view", an applied view), so a question or a rename left
    // half done is dropped on every change of `open`, not only on the trigger's.
    const [wasOpen, setWasOpen] = useState(open);

    if (wasOpen !== open) {
        setWasOpen(open);
        setReplacing(undefined);
        setRenaming(undefined);
    }

    const today = new Date();
    const saved = viewsFor(views, project);
    const trimmed = name.trim();
    const filtered = hasFilter(search);
    const current = currentViewName(saved, search, today);
    // A view that names a parent item belongs to that item's project. The page across projects names none: its views
    // work everywhere.
    const scope = project !== "" && (onlyHere || search.under !== undefined) ? project : "all";

    const apply = (view: Partial<WorkSearch>, saved?: WebView): void => {
        onSearchChange(viewPatch(view));

        if (saved !== undefined) {
            const display = viewDisplay(saved, settings);

            if (Object.keys(display).length > 0) {
                setSettings(display, saved.scope === "all" ? "global" : "project");
            }
        }

        onOpenChange(false);
    };

    const write = (id: string): void => {
        const visible = settings.columns.filter((column) => column.visible).map((column) => column.id);
        const view: WebView = {
            id,
            name: trimmed,
            scope,
            search: viewSearchString(search),
            columns: visible,
            sort: settings.sort,
        };
        void update((list) => upsertView(list, withParentScope(view, project)));
        clearName();
        setReplacing(undefined);
    };

    const save = (): void => {
        if (trimmed.length === 0 || !filtered) {
            return;
        }

        const same = viewNamed(views, trimmed, scope);

        if (same !== undefined && replacing?.id !== same.id) {
            // Saving over a name asks first (W2-38).
            setReplacing(same);
            return;
        }

        write(same?.id ?? newViewId());
    };

    return (
        <Popover open={open} onOpenChange={onOpenChange}>
            <PopoverTrigger asChild>
                <Button
                    variant="ghost"
                    size="sm"
                    data-e2e="work-saved-views"
                    aria-label={current === undefined ? "Views" : `Views: ${current} is shown`}
                    title={current === undefined ? "Built-in and saved views" : `${current} is shown`}
                >
                    <Bookmark className="size-3.5" aria-hidden="true" />
                    <span className="max-w-40 truncate">{current ?? "Views"}</span>
                </Button>
            </PopoverTrigger>
            <PopoverContent
                align="end"
                className="w-96"
                // With a filter on, the name field is what a person came for.
                onOpenAutoFocus={(event) => {
                    if (filtered && nameRef.current !== null) {
                        event.preventDefault();
                        nameRef.current.focus();
                    }
                }}
            >
                <div className="-mx-4 -mt-4 flex max-h-[60vh] flex-col overflow-auto pb-2" data-e2e="work-views-list">
                    <p className="px-4 pt-3 pb-1 text-muted-foreground text-xs">Built in</p>
                    <BuiltinViews project={project} search={search} onApply={(view) => apply(view)} />
                    {saved.length > 0 && (
                        <p className="px-4 pt-3 pb-1 text-muted-foreground text-xs">
                            {source === "server" ? "Saved on this store, in every browser" : "Saved in this browser"}
                        </p>
                    )}
                    {saved.length > 0 &&
                        saved.map((view) => {
                            const viewSearch = parseViewSearch(view.search);
                            const shown = viewMatches(viewSearch, search);

                            if (renaming?.id === view.id) {
                                return (
                                    <form
                                        key={view.id}
                                        className="flex items-end gap-2 px-4 py-1"
                                        onSubmit={(event) => {
                                            event.preventDefault();
                                            const next = renaming.name.trim();

                                            if (next.length > 0) {
                                                void update((list) => upsertView(list, { ...view, name: next }));
                                            }

                                            setRenaming(undefined);
                                        }}
                                    >
                                        <div className="min-w-0 flex-1">
                                            <Input
                                                label={`New name of ${view.name}`}
                                                value={renaming.name}
                                                autoFocus
                                                onChange={(event) =>
                                                    setRenaming({ id: view.id, name: event.target.value })
                                                }
                                            />
                                        </div>
                                        <Button type="submit" size="sm">
                                            Rename
                                        </Button>
                                    </form>
                                );
                            }

                            return (
                                <div
                                    key={view.id}
                                    className="work-row border-0 pe-2"
                                    aria-current={shown ? "true" : undefined}
                                    data-view={view.name}
                                >
                                    <button
                                        type="button"
                                        className="work-row-title flex items-center gap-2 text-start"
                                        onClick={() => apply(viewSearch, view)}
                                    >
                                        {view.name}
                                        {shown && <Check className="size-3.5 text-primary" aria-label="Shown now" />}
                                    </button>
                                    {view.scope !== "all" && <span className="work-ref">{view.scope}</span>}
                                    <span className="ms-auto flex items-center gap-3">
                                        <button
                                            type="button"
                                            className="work-link px-1"
                                            title={
                                                shown
                                                    ? "It shows this filter already"
                                                    : filtered
                                                      ? "Update it to the filter shown now"
                                                      : "Set a filter first, then update it to that filter"
                                            }
                                            aria-label={`Update the view ${view.name} to the filter shown now`}
                                            disabled={shown || !filtered}
                                            onClick={() => {
                                                const visible = settings.columns
                                                    .filter((c) => c.visible)
                                                    .map((c) => c.id);
                                                void update((list) =>
                                                    upsertView(
                                                        list,
                                                        withParentScope(
                                                            {
                                                                ...view,
                                                                search: viewSearchString(search),
                                                                columns: visible,
                                                                sort: settings.sort,
                                                            },
                                                            project
                                                        )
                                                    )
                                                );
                                            }}
                                        >
                                            <RefreshCw className="size-3.5" aria-hidden="true" />
                                        </button>
                                        <button
                                            type="button"
                                            className="work-link px-1"
                                            aria-label={`Rename the view ${view.name}`}
                                            onClick={() => setRenaming({ id: view.id, name: view.name })}
                                        >
                                            <Pencil className="size-3.5" aria-hidden="true" />
                                        </button>
                                        <button
                                            type="button"
                                            className="work-link px-1"
                                            aria-label={`Remove the view ${view.name}`}
                                            onClick={() => removeWithUndo(views, view, update)}
                                        >
                                            <Trash2 className="size-3.5" aria-hidden="true" />
                                        </button>
                                    </span>
                                </div>
                            );
                        })}
                </div>
                {/* With no saved view the hint stands under the list, never under its scroll edge (W-20). */}
                {saved.length === 0 && (
                    <div className="-mx-4 border-border border-t px-4 py-2 text-muted-foreground text-xs">
                        <p className="m-0">
                            {source === "server" ? "Saved on this store, in every browser" : "Saved in this browser"}
                        </p>
                        <p className="m-0 pt-1 text-foreground">
                            No saved views yet. Set a filter, name it below and press Save.
                        </p>
                    </div>
                )}
                {replacing === undefined ? (
                    <form
                        className="-mx-4 -mb-4 flex flex-col gap-2 border-border border-t p-4"
                        onSubmit={(event) => {
                            event.preventDefault();
                            save();
                        }}
                    >
                        <div className="flex items-end gap-2">
                            <div className="min-w-0 flex-1">
                                <Input
                                    ref={nameRef}
                                    label="Save this view as"
                                    value={name}
                                    onChange={(event) => setName(event.target.value)}
                                    placeholder={filtered ? "Name" : "Set a filter first"}
                                    disabled={!filtered}
                                    data-e2e="work-view-name"
                                />
                            </div>
                            <Button type="submit" size="md" disabled={trimmed.length === 0 || !filtered}>
                                Save
                            </Button>
                        </div>
                        {project !== "" && (
                            <label className="flex items-center gap-2 text-muted-foreground text-xs">
                                <input
                                    type="checkbox"
                                    checked={onlyHere || search.under !== undefined}
                                    disabled={search.under !== undefined}
                                    onChange={(event) => setOnlyHere(event.target.checked)}
                                />
                                Only in {project}
                            </label>
                        )}
                    </form>
                ) : (
                    <div className="-mx-4 -mb-4 flex flex-col gap-2 border-border border-t p-4" role="alert">
                        <p className="text-sm">
                            A view named {replacing.name} exists. Replace it with the filter shown now?
                        </p>
                        <div className="flex justify-end gap-2">
                            <Button variant="ghost" size="sm" onClick={() => setReplacing(undefined)}>
                                Keep the old one
                            </Button>
                            <Button size="sm" onClick={() => write(replacing.id)} autoFocus>
                                Replace
                            </Button>
                        </div>
                    </div>
                )}
            </PopoverContent>
        </Popover>
    );
}
