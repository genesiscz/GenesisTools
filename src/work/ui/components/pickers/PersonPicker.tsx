/**
 * Who an item is for, whom it waits for, or who should do it (work UX round 4, point 12): the live agent sessions
 * first, by name, with their project, harness and when they were last active; then the people who worked here
 * before; then the plain words (the owner and the roles). Typing matches the name, the session id and the project.
 * Each session row has a copy control for its whole id.
 */
import { usePickerPeople, useSessions } from "@app/work/ui/components/pickers/data";
import { WorkerFaceView } from "@app/work/ui/components/WorkerName";
import { type PersonRow, personRows } from "@app/work/ui/components/worker-face";
import { CopyButton } from "@app/work/ui/features/detail/Outside";
import { cn } from "@ui/vitrinka/core/cn";
import { Check } from "lucide-react";
import { type ReactNode, useState } from "react";

export interface PersonPickerProps {
    project?: string;
    value?: string;
    onChange(v: string | null): void;
    /**
     * What a picked session stores: its worker label ("claude-code 3f4e9da4", the default, as the store's worker
     * labels read), or its whole id (an assignee: the store's "me" of an agent is its session id).
     */
    sessionAs?: "label" | "id";
    /** Only sessions: no "Nobody", no typed names, no words (the Worker row gives an item to a session). */
    sessionsOnly?: boolean;
}

const GROUP_TITLE: Record<PersonRow["group"], string> = {
    live: "Live sessions",
    before: "Worked here before",
    words: "Words",
};

function isPicked(row: PersonRow, value: string | undefined): boolean {
    if (value === undefined) {
        return false;
    }

    // A name is one person without regard to case, as the store matches it (Y-15).
    return (
        row.value.toLowerCase() === value.toLowerCase() ||
        (row.face.sessionId !== null && value === row.face.sessionId) ||
        (row.face.kind === "session" && value === row.face.label)
    );
}

export function PersonPicker({
    project,
    value,
    onChange,
    sessionAs = "label",
    sessionsOnly = false,
}: PersonPickerProps) {
    const [typed, setTyped] = useState("");
    const people = usePickerPeople(project);
    const sessions = useSessions();
    const word = typed.trim();
    const needle = word.toLowerCase();
    const rows = personRows({
        sessions: sessions.data,
        workers: people.data?.workers ?? [],
        names: people.data?.names ?? [],
        ...(project !== undefined ? { project } : {}),
        needle,
        sessionAs,
        sessionsOnly,
    });
    const exact = rows.some((row) => row.value.toLowerCase() === needle || row.face.text.toLowerCase() === needle);
    const choose = (next: string | null): void => onChange(next);

    const plain = (label: ReactNode, picked: boolean, onClick: () => void, key: string) => (
        <li key={key}>
            <button
                type="button"
                className="flex h-7 w-full items-center gap-2 rounded px-2 text-start text-sm hover:bg-muted/60"
                aria-pressed={picked}
                onClick={onClick}
            >
                <span className="min-w-0 flex-1 truncate">{label}</span>
                {picked && <Check aria-hidden="true" className="size-3.5 flex-none text-muted-foreground" />}
            </button>
        </li>
    );

    const personRow = (row: PersonRow) => {
        const picked = isPicked(row, value);
        return (
            <li key={row.key} className="flex items-center gap-0.5" data-person-row={row.group}>
                <button
                    type="button"
                    className="flex min-h-7 min-w-0 flex-1 items-center gap-2 rounded px-2 py-0.5 text-start text-sm hover:bg-muted/60"
                    aria-pressed={picked}
                    onClick={() => choose(row.value)}
                >
                    <span className="flex min-w-0 flex-1 flex-col">
                        <WorkerFaceView face={row.face} live={row.group === "live"} />
                        {row.hint !== undefined && (
                            <span className="truncate text-[0.75rem] text-muted-foreground">{row.hint}</span>
                        )}
                    </span>
                    {picked && <Check aria-hidden="true" className="size-3.5 flex-none text-muted-foreground" />}
                </button>
                {row.face.sessionId !== null && <CopyButton text={row.face.sessionId} label="Copy the session id" />}
            </li>
        );
    };

    const groups = (["live", "before", "words"] as const).map((group) => ({
        group,
        rows: rows.filter((row) => row.group === group),
    }));

    return (
        <div className="flex flex-col gap-1.5" data-e2e="work-person-picker">
            <input
                value={typed}
                aria-label={sessionsOnly ? "Find a session" : "Find a person"}
                placeholder={
                    sessionsOnly ? "Find a session by name, id or project" : "Find or type a name, an id or a project"
                }
                className="h-8 rounded-md border border-input bg-background px-2 text-sm outline-none focus:ring-1 focus:ring-ring"
                onChange={(event) => setTyped(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && word !== "") {
                        event.preventDefault();
                        const first = rows[0];

                        if (first !== undefined) {
                            choose(first.value);
                        } else if (!sessionsOnly) {
                            choose(word);
                        }
                    }
                }}
            />
            <div className="flex max-h-80 flex-col overflow-y-auto">
                {!sessionsOnly && (
                    <ul aria-label="Nobody">{plain("Nobody", value === undefined, () => choose(null), "nobody")}</ul>
                )}
                {groups.map(({ group, rows: inGroup }) =>
                    inGroup.length === 0 ? null : (
                        <section key={group} aria-label={GROUP_TITLE[group]} className="flex flex-col">
                            <h3 className="px-2 pt-2 pb-0.5 text-[0.75rem] font-normal text-muted-foreground">
                                {GROUP_TITLE[group]}
                            </h3>
                            <ul className="flex flex-col">{inGroup.map(personRow)}</ul>
                        </section>
                    )
                )}
                {sessions.isPending && (
                    <p className="px-2 py-1 text-[0.75rem] text-muted-foreground" role="status">
                        Reading the sessions
                    </p>
                )}
                {sessions.data === null && (
                    <p className={cn("px-2 py-1 text-[0.75rem] text-muted-foreground")}>
                        This store cannot name its sessions yet; restart the work server to see the live ones.
                    </p>
                )}
                {sessionsOnly && !sessions.isPending && rows.length === 0 && (
                    <p className="px-2 py-1 text-[0.8125rem] text-muted-foreground">
                        {word === "" ? "No session was active lately." : "No session matches."}
                    </p>
                )}
                {!sessionsOnly && word !== "" && !exact && (
                    <ul aria-label="Typed">{plain(`Use "${word}"`, false, () => choose(word), "typed")}</ul>
                )}
            </div>
        </div>
    );
}
