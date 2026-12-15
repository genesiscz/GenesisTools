/**
 * Give an item to an agent session (work UX round 4, point 6): the session becomes the item's assignee. It is not a
 * claim, so the worker stays whoever claims the item. The store tells the session once, with the item's ref and title
 * (w_avqbr4be); the picker says so.
 */
import { PersonPicker } from "@app/work/ui/components/pickers/PersonPicker";
import { Button } from "@ui/vitrinka/atoms/button";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { UserPlus } from "lucide-react";
import { useState } from "react";

export interface GiveToSessionProps {
    project: string;
    /** The assignee now, so the picker marks it. */
    assignee?: string;
    /** The whole id of the session picked. */
    onGive(sessionId: string): void;
}

export function GiveToSession({ project, assignee, onGive }: GiveToSessionProps) {
    const [open, setOpen] = useState(false);

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button
                    size="sm"
                    variant="ghost"
                    className="flex-none"
                    aria-label="Give it to a session"
                    title="Give it to a session: the session becomes the assignee"
                    aria-expanded={open}
                    data-give-to-session=""
                >
                    <UserPlus aria-hidden="true" className="size-3.5" />
                </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="flex w-96 flex-col gap-2 p-2" aria-label="Give it to a session">
                <p className="m-0 px-1 text-[0.75rem] text-muted-foreground">
                    The session becomes the assignee and is told once, with the item's title. The item waits for it to
                    claim it.
                </p>
                {open && (
                    <PersonPicker
                        project={project}
                        value={assignee}
                        sessionAs="id"
                        sessionsOnly
                        onChange={(next) => {
                            setOpen(false);

                            if (next !== null && next !== assignee) {
                                onGive(next);
                            }
                        }}
                    />
                )}
            </PopoverContent>
        </Popover>
    );
}
