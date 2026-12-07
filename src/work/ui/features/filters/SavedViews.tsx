import {
    BUILTIN_VIEWS,
    parseViewSearch,
    removeView,
    upsertView,
    viewMatches,
    viewPatch,
    viewSearchString,
    viewsFor,
} from "@app/work/ui/features/filters/filters";
import type { WorkSearch } from "@app/work/ui/lib/search";
import { type SavedView, useWorkSettings } from "@app/work/ui/lib/settings";
import { Button } from "@ui/arc/button/button";
import { Input } from "@ui/arc/input/input";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/arc/popover/popover";
import { Bookmark, Check, X } from "lucide-react";
import { useState } from "react";

interface SavedViewsProps {
    project: string;
    search: WorkSearch;
    onSearchChange: (patch: Partial<WorkSearch>) => void;
}

function viewKey(view: SavedView): string {
    return `${view.project ?? ""}/${view.name}`;
}

/** The built-in views and the named views of this browser. Applying one replaces the filter in the URL. */
export function SavedViews({ project, search, onSearchChange }: SavedViewsProps) {
    const { settings, updateSettings } = useWorkSettings();
    const [open, setOpen] = useState(false);
    const [name, setName] = useState("");
    const today = new Date();
    const saved = viewsFor(settings.savedViews, project);
    const trimmed = name.trim();

    const apply = (view: Partial<WorkSearch>): void => {
        onSearchChange(viewPatch(view));
        setOpen(false);
    };

    const save = (): void => {
        if (trimmed.length === 0) {
            return;
        }

        // A view that names a parent item belongs to that item's project; any other view works in every project.
        const view: SavedView =
            search.under === undefined
                ? { name: trimmed, search: viewSearchString(search) }
                : { name: trimmed, project, search: viewSearchString(search) };
        updateSettings({ savedViews: upsertView(settings.savedViews, view) });
        setName("");
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button variant="ghost" size="sm" data-e2e="work-saved-views">
                    <Bookmark className="size-3.5" aria-hidden="true" />
                    Views
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-80">
                <div className="-mx-4 -mt-4 flex flex-col pb-2" data-e2e="work-views-list">
                    <p className="px-4 pt-3 pb-1 text-muted-foreground text-xs">Built in</p>
                    {BUILTIN_VIEWS.map((view) => {
                        const viewSearch = view.search(today);
                        const current = viewMatches(viewSearch, search);

                        return (
                            <button
                                key={view.id}
                                type="button"
                                className="work-row border-0"
                                aria-current={current ? "true" : undefined}
                                onClick={() => apply(viewSearch)}
                            >
                                <span className="work-row-title">{view.name}</span>
                                {current && <Check className="size-3.5 text-muted-foreground" aria-label="Shown now" />}
                            </button>
                        );
                    })}
                    <p className="px-4 pt-3 pb-1 text-muted-foreground text-xs">Saved in this browser</p>
                    {saved.length === 0 ? (
                        <p className="px-4 py-1 text-muted-foreground text-xs">
                            No saved views yet. Set a filter, name it below and press Save.
                        </p>
                    ) : (
                        saved.map((view) => {
                            const viewSearch = parseViewSearch(view.search);
                            const current = viewMatches(viewSearch, search);

                            return (
                                <div
                                    key={viewKey(view)}
                                    className="work-row border-0 pe-2"
                                    aria-current={current ? "true" : undefined}
                                    data-view={view.name}
                                >
                                    <button
                                        type="button"
                                        className="work-row-title text-start"
                                        onClick={() => apply(viewSearch)}
                                    >
                                        {view.name}
                                    </button>
                                    {view.project !== undefined && <span className="work-ref">{view.project}</span>}
                                    <button
                                        type="button"
                                        className="work-link px-1"
                                        aria-label={`Remove the view ${view.name}`}
                                        onClick={() =>
                                            updateSettings({ savedViews: removeView(settings.savedViews, view) })
                                        }
                                    >
                                        <X className="size-3.5" aria-hidden="true" />
                                    </button>
                                </div>
                            );
                        })
                    )}
                </div>
                <form
                    className="-mx-4 -mb-4 flex items-end gap-2 border-border border-t p-4"
                    onSubmit={(event) => {
                        event.preventDefault();
                        save();
                    }}
                >
                    <div className="min-w-0 flex-1">
                        <Input
                            label="Save this view as"
                            value={name}
                            onChange={(event) => setName(event.target.value)}
                            placeholder="Name"
                            data-e2e="work-view-name"
                        />
                    </div>
                    <Button type="submit" size="md" disabled={trimmed.length === 0}>
                        Save
                    </Button>
                </form>
            </PopoverContent>
        </Popover>
    );
}
