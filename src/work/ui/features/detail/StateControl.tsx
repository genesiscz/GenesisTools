/** The state of an item and the verbs its state allows. A refused verb shows the store's words. */
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { type StateVerb, useStateVerb } from "@app/work/ui/lib/hooks";
import { verbLabel } from "@app/work/ui/lib/verbs";
import { stateFace } from "@app/work/ui/lib/vocab";
import { Button } from "@ui/vitrinka/atoms/button";
import { Input } from "@ui/vitrinka/atoms/input";
import { Popover, PopoverContent, PopoverTrigger } from "@ui/vitrinka/atoms/popover";
import { useState } from "react";
import { allowedVerbs } from "./model";
import { InlineError } from "./parts";

/** The verbs that need words from the person: the proof of a finish, the reason of a drop or a reopen. */
const ASKS: Partial<Record<StateVerb, { label: string; placeholder: string }>> = {
    finish: { label: "Proof", placeholder: "The command, where it ran, the commit" },
    drop: { label: "Why", placeholder: "Why nobody will do it" },
    reopen: { label: "Why", placeholder: "What is still wrong, with the evidence" },
};

function verbParams(verb: StateVerb, ref: string, said: string) {
    switch (verb) {
        case "accept":
        case "confirm":
            return { refs: [ref] };
        case "drop":
            return { refs: [ref], why: said };
        case "finish":
            return { ref, proof: said };
        case "reopen":
            return { ref, why: said };
        case "claim":
        case "release":
            return { ref };
    }
}

export function StateControl({ itemRef, state, project }: { itemRef: string; state: string; project: string }) {
    const verbs = allowedVerbs(state);

    return (
        <div className="flex flex-wrap items-center gap-2" data-field="state">
            <span className="inline-flex items-center gap-1 text-[0.8125rem]">
                <StateGlyph state={state} />
                {stateFace(state).label}
            </span>
            {verbs.length === 0 ? (
                <span className="text-xs text-muted-foreground">No verb leaves this state.</span>
            ) : (
                verbs.map((verb) => (
                    <VerbButton key={verb} verb={verb} state={state} itemRef={itemRef} project={project} />
                ))
            )}
        </div>
    );
}

function VerbButton({
    verb,
    state,
    itemRef,
    project,
}: {
    verb: StateVerb;
    state: string;
    itemRef: string;
    project: string;
}) {
    const write = useStateVerb(verb, project);
    const ask = ASKS[verb];
    const [open, setOpen] = useState(false);
    const [said, setSaid] = useState("");

    const run = async (): Promise<void> => {
        try {
            await write.mutateAsync({ params: verbParams(verb, itemRef, said.trim()) });
            setOpen(false);
            setSaid("");
        } catch (error) {
            // The mutation keeps the error; the control shows its words below.
            console.debug("[work detail] the store refused", verb, error);
        }
    };

    if (ask === undefined) {
        return (
            <span className="inline-flex flex-col">
                <Button size="sm" variant="secondary" disabled={write.isPending} onClick={() => void run()}>
                    {verbLabel(verb, state)}
                </Button>
                <InlineError error={write.error} />
            </span>
        );
    }

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <Button size="sm" variant={verb === "drop" ? "ghost" : "secondary"} aria-expanded={open}>
                    {verbLabel(verb, state)}
                </Button>
            </PopoverTrigger>
            <PopoverContent className="flex w-80 flex-col gap-2 p-3">
                <form
                    className="flex flex-col gap-2"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void run();
                    }}
                >
                    <label className="text-xs text-muted-foreground" htmlFor={`verb-${verb}`}>
                        {ask.label}
                    </label>
                    <Input
                        id={`verb-${verb}`}
                        size="sm"
                        value={said}
                        placeholder={ask.placeholder}
                        onChange={(event) => setSaid(event.target.value)}
                    />
                    <div className="flex justify-end">
                        <Button
                            type="submit"
                            size="sm"
                            variant={verb === "drop" ? "danger" : "primary"}
                            disabled={said.trim().length === 0 || write.isPending}
                        >
                            {verbLabel(verb, state)}
                        </Button>
                    </div>
                    <InlineError error={write.error} />
                </form>
            </PopoverContent>
        </Popover>
    );
}
