/**
 * Who an item is for, or who works on it: the people of the project, most active first, a typed name, or nobody.
 */
import { usePeople } from "@app/work/ui/components/pickers/data";
import { cn } from "@ui/vitrinka/core/cn";
import { Check } from "lucide-react";
import { useState } from "react";

export interface PersonPickerProps {
    project?: string;
    value?: string;
    onChange(v: string | null): void;
}

export function PersonPicker({ project, value, onChange }: PersonPickerProps) {
    const [typed, setTyped] = useState("");
    const people = usePeople(project);
    const word = typed.trim();
    const needle = word.toLowerCase();
    const names = (people.data ?? [])
        .filter((name) => needle === "" || name.toLowerCase().includes(needle))
        .slice(0, 20);
    const exact = names.some((name) => name.toLowerCase() === needle);

    const row = (label: string, picked: boolean, onClick: () => void, key: string) => (
        <li key={key}>
            <button
                type="button"
                className={cn("flex h-7 w-full items-center gap-2 rounded px-2 text-start text-sm hover:bg-muted/60")}
                aria-pressed={picked}
                onClick={onClick}
            >
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {picked && <Check aria-hidden="true" className="size-3.5 text-muted-foreground" />}
            </button>
        </li>
    );

    return (
        <div className="flex flex-col gap-1.5" data-e2e="work-person-picker">
            <input
                value={typed}
                aria-label="Find a person"
                placeholder="Find or type a name"
                className="h-8 rounded-md border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring"
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && word !== "") {
                        event.preventDefault();
                        onChange(names[0] ?? word);
                    }
                }}
            />
            <ul className="flex max-h-64 flex-col overflow-y-auto" aria-label="People">
                {row("Nobody", value === undefined, () => onChange(null), "nobody")}
                {names.map((name) => row(name, name === value, () => onChange(name), name))}
                {word !== "" && !exact && row(`Use "${word}"`, false, () => onChange(word), "typed")}
            </ul>
        </div>
    );
}
