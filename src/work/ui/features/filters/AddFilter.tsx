import type { FilterFieldSpec } from "@app/work/ui/features/filters/fields";
import type { WorkSearch } from "@app/work/ui/lib/search";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@genesiscz/utils/ui/components/command";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Button } from "@ui/arc/button/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/arc/popover/popover";
import { Ban, Check, ChevronLeft, ChevronRight, ListFilter } from "lucide-react";
import { useState } from "react";

interface AddFilterProps {
    specs: FilterFieldSpec[];
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSearchChange: (patch: Partial<WorkSearch>) => void;
}

const ITEM_CLASS = "data-[selected=true]:bg-[var(--work-wash-strong)] data-[selected=true]:text-foreground";

/**
 * The add-filter menu. A field opens its values as a checklist: a pick keeps the menu open, so Critical and High go
 * in one visit (W2-35). A tag row has a "Not" switch, and the tag list asks for any or all of the picked tags.
 */
export function AddFilter({ specs, open, onOpenChange, onSearchChange }: AddFilterProps) {
    const [fieldId, setFieldId] = useState<string | undefined>();
    const [query, setQuery] = useState("");
    const field = specs.find((entry) => entry.id === fieldId);

    const choose = (id: string | undefined) => {
        setFieldId(id);
        setQuery("");
    };

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                onOpenChange(next);
                choose(undefined);
            }}
        >
            <PopoverTrigger asChild>
                <Button variant="ghost" size="sm" data-filter-trigger="" data-e2e="work-add-filter">
                    <ListFilter className="size-3.5" aria-hidden="true" />
                    Add filter
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-72 p-0">
                <Command loop className="bg-background">
                    <CommandInput
                        placeholder={field === undefined ? "Filter by" : `${field.label}`}
                        value={query}
                        onValueChange={setQuery}
                        onKeyDown={(event) => {
                            if (event.key === "Backspace" && query === "" && field !== undefined) {
                                event.preventDefault();
                                choose(undefined);
                            }
                        }}
                    />
                    <CommandList className="max-h-80">
                        <CommandEmpty>
                            <span className="flex flex-col items-center gap-2 px-2">
                                {field === undefined
                                    ? "No filter has these words."
                                    : `No ${field.label.toLowerCase()} has these words.`}
                                {query.trim() !== "" && (
                                    <button
                                        type="button"
                                        className="work-link"
                                        onClick={() => {
                                            onSearchChange({ q: query.trim() });
                                            onOpenChange(false);
                                            choose(undefined);
                                        }}
                                    >
                                        Search the items for “{query.trim()}”
                                    </button>
                                )}
                            </span>
                        </CommandEmpty>
                        {field === undefined ? (
                            <CommandGroup>
                                {specs.map((entry) => {
                                    const picked = entry.options.filter((option) => option.on || option.not).length;

                                    return (
                                        <CommandItem
                                            key={entry.id}
                                            value={entry.label}
                                            className={ITEM_CLASS}
                                            onSelect={() => choose(entry.id)}
                                            data-filter-field={entry.id}
                                        >
                                            <span className="work-row-title">{entry.label}</span>
                                            {picked > 0 && entry.multi && <span className="work-count">{picked}</span>}
                                            <ChevronRight
                                                className="ms-auto size-3.5 text-muted-foreground"
                                                aria-hidden="true"
                                            />
                                        </CommandItem>
                                    );
                                })}
                            </CommandGroup>
                        ) : (
                            <>
                                <CommandGroup>
                                    <CommandItem
                                        value="__back"
                                        className={ITEM_CLASS}
                                        onSelect={() => choose(undefined)}
                                    >
                                        <ChevronLeft className="size-3.5" aria-hidden="true" />
                                        <span className="text-muted-foreground">All fields</span>
                                    </CommandItem>
                                </CommandGroup>
                                {field.mode !== undefined && (
                                    <div
                                        className="flex items-center gap-1 px-3 py-1 text-xs"
                                        role="radiogroup"
                                        aria-label="Which items"
                                    >
                                        {(["any", "all"] as const).map((mode) => (
                                            <button
                                                key={mode}
                                                type="button"
                                                role="radio"
                                                aria-checked={field.mode?.value === mode}
                                                className={cn(
                                                    "rounded px-2 py-0.5",
                                                    field.mode?.value === mode
                                                        ? "bg-[var(--work-wash-strong)] font-medium"
                                                        : "text-muted-foreground"
                                                )}
                                                onClick={() => field.mode && onSearchChange(field.mode.set(mode))}
                                            >
                                                {mode === "any" ? "Any of them" : "All of them"}
                                            </button>
                                        ))}
                                    </div>
                                )}
                                <CommandGroup heading={field.multi ? `${field.label}: pick one or more` : field.label}>
                                    {field.options.map((option) => (
                                        <CommandItem
                                            key={option.value}
                                            value={`${option.label} ${option.value}`}
                                            className={ITEM_CLASS}
                                            data-filter-option={option.value}
                                            aria-checked={option.on}
                                            onSelect={() => {
                                                onSearchChange(field.toggle(option.value));

                                                if (!field.multi) {
                                                    onOpenChange(false);
                                                    choose(undefined);
                                                }
                                            }}
                                        >
                                            <span
                                                className={cn(
                                                    "flex size-4 flex-none items-center justify-center rounded border border-border",
                                                    option.on && "border-primary bg-primary text-primary-foreground",
                                                    option.not && "border-[var(--work-danger,currentColor)]"
                                                )}
                                                aria-hidden="true"
                                            >
                                                {option.on && <Check className="size-3" />}
                                                {option.not && <Ban className="size-3" />}
                                            </span>
                                            {option.icon}
                                            <span className={cn("work-row-title", option.not && "line-through")}>
                                                {option.face ?? option.label}
                                            </span>
                                            {option.count !== undefined && (
                                                <span className="work-count ms-auto">{option.count}</span>
                                            )}
                                            {field.exclude !== undefined && (
                                                <button
                                                    type="button"
                                                    className={cn(
                                                        "work-link px-1 text-xs",
                                                        option.count === undefined && "ms-auto"
                                                    )}
                                                    aria-pressed={option.not === true}
                                                    aria-label={`Without the tag ${option.label}`}
                                                    title="Show the items without this tag"
                                                    onPointerDown={(event) => event.preventDefault()}
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        const exclude = field.exclude;

                                                        if (exclude !== undefined) {
                                                            onSearchChange(exclude(option.value));
                                                        }
                                                    }}
                                                >
                                                    Not
                                                </button>
                                            )}
                                        </CommandItem>
                                    ))}
                                </CommandGroup>
                            </>
                        )}
                    </CommandList>
                </Command>
            </PopoverContent>
        </Popover>
    );
}
