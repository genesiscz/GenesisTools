/**
 * The state cell: the state's mark and word, and a menu of the verbs the store takes from that state. A verb that
 * needs words (finish takes a proof, drop and reopen a reason) asks for them in the same menu, so no click changes
 * the state of an item by accident.
 */
import { StateGlyph } from "@app/work/ui/components/StateGlyph";
import { useGridContext } from "@app/work/ui/features/grid/context";
import type { WorkInput } from "@app/work/ui/lib/api";
import { type StateVerb, useStateVerb } from "@app/work/ui/lib/hooks";
import { stateFace } from "@app/work/ui/lib/vocab";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import type { ItemState } from "@genesiscz/utils/work/model/vocab";
import type { OutlineNode } from "@genesiscz/utils/work/tree";
import { type FormEvent, useState } from "react";

/**
 * The store's transition table (`TRANSITIONS` in src/utils/work/store/decide.ts), so the menu offers only what the
 * store takes. The store still decides: a refusal shows its own words.
 */
const VERBS_FROM: Record<StateVerb, readonly ItemState[]> = {
    accept: ["spotted"],
    claim: ["open", "reopened"],
    release: ["active"],
    finish: ["spotted", "open", "active", "reopened"],
    drop: ["spotted", "open", "active", "reopened"],
    reopen: ["done", "dropped"],
};

const VERB_ORDER: readonly StateVerb[] = ["accept", "claim", "release", "finish", "drop", "reopen"];

const VERB_LABEL: Record<StateVerb, string> = {
    accept: "Accept",
    claim: "Claim",
    release: "Release",
    finish: "Finish",
    drop: "Drop",
    reopen: "Reopen",
};

/** The words a verb needs, with the question the field asks. */
const VERB_WORDS: Partial<Record<StateVerb, string>> = {
    finish: "The proof: the command, where it ran, the commit",
    drop: "Why nobody will do it",
    reopen: "What is still wrong, with the evidence",
};

type VerbParams = { [V in StateVerb]: (ref: string, words: string) => WorkInput<V> };

const VERB_PARAMS: VerbParams = {
    accept: (ref) => ({ refs: [ref] }),
    claim: (ref) => ({ ref }),
    release: (ref) => ({ ref }),
    finish: (ref, proof) => ({ ref, proof }),
    drop: (ref, why) => ({ refs: [ref], why }),
    reopen: (ref, why) => ({ ref, why }),
};

const ITEM_CLASS =
    "flex w-full items-center rounded-sm px-2 py-1.5 text-left text-sm hover:bg-[var(--work-wash)] focus-visible:bg-[var(--work-wash)] focus-visible:outline-none disabled:opacity-50";

function VerbRun<V extends StateVerb>({
    verb,
    node,
    words,
    onDone,
}: {
    verb: V;
    node: OutlineNode;
    words: string;
    onDone: () => void;
}) {
    const { project, reportError } = useGridContext();
    const run = useStateVerb(verb, project);

    return (
        <button
            type="submit"
            className={ITEM_CLASS}
            disabled={run.isPending || (VERB_WORDS[verb] !== undefined && words.trim().length === 0)}
            onClick={(event) => {
                event.preventDefault();
                run.mutate({ params: VERB_PARAMS[verb](node.ref, words.trim()) }, { onError: reportError });
                onDone();
            }}
        >
            {VERB_LABEL[verb]}
        </button>
    );
}

function VerbWords({ verb, node, onDone }: { verb: StateVerb; node: OutlineNode; onDone: () => void }) {
    const [words, setWords] = useState("");

    return (
        <form className="flex flex-col gap-1 p-1" onSubmit={(event: FormEvent) => event.preventDefault()}>
            <label className="px-1 text-xs text-muted-foreground" htmlFor={`verb-words-${node.key}`}>
                {VERB_WORDS[verb]}
            </label>
            <input
                id={`verb-words-${node.key}`}
                // The menu opened for these words, so the field takes the focus at once.
                autoFocus
                value={words}
                onChange={(event) => setWords(event.currentTarget.value)}
                className="rounded-sm border border-input bg-transparent px-2 py-1 text-sm outline-none focus-visible:border-ring"
            />
            <VerbRun verb={verb} node={node} words={words} onDone={onDone} />
        </form>
    );
}

export function StateControl({ node }: { node: OutlineNode }) {
    const [open, setOpen] = useState(false);
    const [asking, setAsking] = useState<StateVerb>();
    const face = stateFace(node.state);
    const verbs = VERB_ORDER.filter((verb) => VERBS_FROM[verb].includes(node.state));
    const close = (): void => {
        setOpen(false);
        setAsking(undefined);
    };

    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                setOpen(next);

                if (!next) {
                    setAsking(undefined);
                }
            }}
        >
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className="-mx-1 inline-flex min-w-0 items-center gap-1.5 rounded-sm px-1 hover:bg-[var(--work-wash)]"
                    aria-label={`State ${face.label}, change it`}
                >
                    <StateGlyph state={node.state} />
                    <span className="truncate">{face.label}</span>
                </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-64 p-1">
                {asking !== undefined && <VerbWords verb={asking} node={node} onDone={close} />}
                {asking === undefined &&
                    verbs.map((verb) =>
                        VERB_WORDS[verb] === undefined ? (
                            <VerbRun key={verb} verb={verb} node={node} words="" onDone={close} />
                        ) : (
                            <button key={verb} type="button" className={ITEM_CLASS} onClick={() => setAsking(verb)}>
                                {VERB_LABEL[verb]}
                            </button>
                        )
                    )}
                {asking === undefined && verbs.length === 0 && (
                    <p className="px-2 py-1.5 text-xs text-muted-foreground">No verb leaves this state.</p>
                )}
            </PopoverContent>
        </Popover>
    );
}
