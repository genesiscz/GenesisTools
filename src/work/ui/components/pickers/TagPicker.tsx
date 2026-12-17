/**
 * The tag field: the item's tags as chips and one search box. Without typing it lists the saved tags with their
 * counts; typing finds saved and ad hoc tags alike, and a word that is no tag yet offers "Create". A tag that matches
 * one in the registry, in any case, takes the registry's spelling, so "Perf" and "perf" stay one tag.
 */
import { sameTag, type TagOption, useTagOptions } from "@app/work/ui/components/pickers/data";
import { TagChip } from "@app/work/ui/components/pickers/TagChip";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { cn } from "@ui/vitrinka/core/cn";
import { X } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";

export interface TagPickerProps {
    project?: string;
    value: string[];
    onChange(v: string[]): void;
    autoFocus?: boolean;
}

const SEARCH_DELAY_MS = 150;
const SHOWN = 20;

type Choice = { kind: "tag"; tag: TagOption } | { kind: "create"; name: string };

export function TagPicker({ project, value, onChange, autoFocus }: TagPickerProps) {
    const [typed, setTyped] = useState("");
    const [q, setQ] = useState("");
    const [active, setActive] = useState(0);
    const listId = useId();

    useEffect(() => {
        const timer = setTimeout(() => setQ(typed.trim()), SEARCH_DELAY_MS);
        return () => clearTimeout(timer);
    }, [typed]);

    const options = useTagOptions(project, q);
    // The tags of every project that this project hides (M3-20); a typed name still adds one.
    const { hiddenTags } = useWorkSettings(project).settings;
    const word = typed.trim();
    const rows = (options.data ?? [])
        .filter((tag) => !value.some((chosen) => sameTag(chosen, tag.name)))
        .filter((tag) => project === undefined || !hiddenTags.some((hidden) => sameTag(hidden, tag.name)))
        // The default list is the saved tags; ad hoc ones come only for a typed word.
        .filter((tag) => q !== "" || tag.saved || options.data?.every((other) => !other.saved))
        .slice(0, SHOWN);
    const known = rows.some((tag) => sameTag(tag.name, word)) || value.some((chosen) => sameTag(chosen, word));
    const choices: Choice[] = [
        ...rows.map((tag): Choice => ({ kind: "tag", tag })),
        ...(word !== "" && !known && !word.includes(",") ? [{ kind: "create", name: word } as const] : []),
    ];
    const current = Math.min(active, Math.max(choices.length - 1, 0));
    const field = useRef<HTMLInputElement>(null);
    const list = useRef<HTMLUListElement>(null);
    const shownKey = choices.map((choice) => (choice.kind === "tag" ? choice.tag.name : `+${choice.name}`)).join("|");

    // The list opens under the field; in a dialog whose footer covers its foot (the New item dialog), the body scrolls
    // just enough to show it while the person types (X-16).
    useEffect(() => {
        if (shownKey !== "" && document.activeElement === field.current) {
            list.current?.scrollIntoView({ block: "nearest" });
        }
    }, [shownKey]);

    const add = (name: string): void => {
        const spelled = rows.find((tag) => sameTag(tag.name, name))?.name ?? name.trim();

        if (spelled !== "" && !value.some((chosen) => sameTag(chosen, spelled))) {
            onChange([...value, spelled]);
        }

        setTyped("");
        setActive(0);
    };

    const pick = (choice: Choice | undefined): void => {
        if (choice !== undefined) {
            add(choice.kind === "tag" ? choice.tag.name : choice.name);
        } else if (word !== "") {
            add(word);
        }
    };

    const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const step = event.key === "ArrowDown" ? 1 : -1;
            setActive((current + step + choices.length) % Math.max(choices.length, 1));
        } else if (event.key === "Enter") {
            event.preventDefault();
            pick(choices[current]);
        } else if (event.key === "," || event.key === "Tab") {
            if (word !== "") {
                event.preventDefault();
                add(word);
            }
        } else if (event.key === "Backspace" && typed === "" && value.length > 0) {
            onChange(value.slice(0, -1));
        }
    };

    return (
        <div className="flex flex-col gap-1.5" data-e2e="work-tag-picker">
            <div className="flex min-h-8 flex-wrap items-center gap-1 rounded-md border border-input bg-background px-1.5 py-1 focus-within:ring-1 focus-within:ring-ring">
                {value.map((tag) => (
                    <TagChip key={tag} name={tag} color={rows.find((row) => sameTag(row.name, tag))?.color}>
                        <button
                            type="button"
                            aria-label={`Remove the tag ${tag}`}
                            className="text-muted-foreground hover:text-foreground"
                            onClick={() => onChange(value.filter((other) => other !== tag))}
                        >
                            <X className="size-3" aria-hidden="true" />
                        </button>
                    </TagChip>
                ))}
                <input
                    ref={field}
                    autoFocus={autoFocus}
                    value={typed}
                    role="combobox"
                    aria-expanded={choices.length > 0}
                    aria-controls={listId}
                    aria-label="Add a tag"
                    aria-activedescendant={choices.length > 0 ? `${listId}-${current}` : undefined}
                    placeholder={value.length === 0 ? "Add a tag" : ""}
                    className="h-6 min-w-24 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
                    onChange={(event) => {
                        setTyped(event.target.value);
                        setActive(0);
                    }}
                    onKeyDown={onKeyDown}
                />
            </div>
            <ul
                ref={list}
                id={listId}
                role="listbox"
                aria-label="Tags"
                className="flex max-h-64 scroll-mb-16 flex-col overflow-y-auto"
            >
                {choices.map((choice, index) => (
                    <li
                        key={choice.kind === "tag" ? choice.tag.name : `create:${choice.name}`}
                        id={`${listId}-${index}`}
                        role="option"
                        aria-selected={index === current}
                        className={cn(
                            "flex h-7 cursor-default items-center gap-2 rounded px-2 text-sm",
                            index === current ? "bg-accent text-accent-foreground" : "hover:bg-muted/60"
                        )}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => setActive(index)}
                        onClick={() => pick(choice)}
                    >
                        {choice.kind === "tag" ? (
                            <>
                                <span
                                    aria-hidden="true"
                                    className="size-1.5 flex-none rounded-full"
                                    style={{ background: choice.tag.color ?? "var(--muted-foreground)" }}
                                />
                                <span className="min-w-0 flex-1 truncate">{choice.tag.name}</span>
                                {/* On the picked row the words take the row's own ink, never the tint on the tint. */}
                                {!choice.tag.saved && (
                                    <span className={cn("text-xs", index === current ? "" : "text-muted-foreground")}>
                                        ad hoc
                                    </span>
                                )}
                                <span className={index === current ? "text-xs tabular-nums" : "work-count"}>
                                    {choice.tag.usages}
                                </span>
                            </>
                        ) : (
                            <span className="min-w-0 flex-1 truncate">
                                Create tag <strong className="font-medium">{choice.name}</strong>
                            </span>
                        )}
                    </li>
                ))}
            </ul>
            {choices.length === 0 && (
                <p className="px-2 text-xs text-muted-foreground">
                    {options.isPending
                        ? "Reading the tags."
                        : options.isError
                          ? "The tags could not be read. Type a tag and press Enter."
                          : q === ""
                            ? "No saved tags. Type to find or create one."
                            : "Every match is on the item already."}
                </p>
            )}
        </div>
    );
}
