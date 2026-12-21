/**
 * The app's own words, said once (W3-10): one source for the tooltips on the words where they appear and for the
 * glossary on the Settings page.
 */
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@ui/components/tooltip";
import type { ReactNode } from "react";

export const GLOSSARY = {
    spotted: {
        word: "Spotted",
        means: "Seen and written down, not yet accepted as work. Triage accepts it (it becomes open) or drops it.",
    },
    triage: {
        word: "Triage",
        means: "The items nobody owns yet: spotted ones, and active ones whose session is gone.",
    },
    claim: {
        word: "Claim",
        means: "A session or the owner takes an open item: it becomes active, and that session is its worker.",
    },
    worker: { word: "Worker", means: "The session (or the owner) that claimed the item and works on it now." },
    fixed: {
        word: "Fixed",
        means: "An agent says it is done; it waits for the owner, who confirms it (done) or reopens it with a reason.",
    },
    proof: { word: "Proof", means: "What a finish says was checked: the command, where it ran, and the commit." },
    pointers: {
        word: "Pointers",
        means: "What an item points at outside the store: commits, pull requests, files and links.",
    },
    pairings: {
        word: "Pairings",
        means: "Copies of the item in an outside tracker (Reminders, an issue tracker), kept in step with this one.",
    },
    rank: { word: "Rank", means: "The item's place among its siblings in the manual order. A drag changes it." },
    revision: {
        word: "Revision",
        means: "A counter that grows with every change of the item; a write that names an old one is refused.",
    },
    handoff: {
        word: "Handoff",
        means: "A list of tasks one session hands to another, with slots in order; it closes when every task is done.",
    },
    epic: { word: "Epic", means: "A large piece of work that holds other items below it." },
} as const;

export type GlossaryKey = keyof typeof GLOSSARY;

/** A word of the app with its meaning on hover and focus. */
export function Term({ word, children }: { word: GlossaryKey; children?: ReactNode }) {
    const entry = GLOSSARY[word];

    return (
        <TooltipProvider>
            <Tooltip>
                <TooltipTrigger asChild>
                    <span
                        className="cursor-help underline decoration-dotted decoration-muted-foreground/60 underline-offset-2"
                        tabIndex={0}
                        data-term={word}
                    >
                        {children ?? entry.word}
                    </span>
                </TooltipTrigger>
                <TooltipContent className="max-w-xs">{entry.means}</TooltipContent>
            </Tooltip>
        </TooltipProvider>
    );
}
