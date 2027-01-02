/** The draft store moved to `lib/drafts`, because the verb dialogs, the grid, the bulk bar and the overview keep words too. */
export {
    clearDraft,
    type Draft,
    type DraftField,
    type DraftStorage,
    draftKey,
    readDraft,
    stillSent,
    useDraft,
    useKeptText,
    writeDraft,
} from "@app/work/ui/lib/drafts";
