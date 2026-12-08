/**
 * "Duplicate", "New follow-up" and "New recheck" (M1-13): the title first, then what comes along, then one batch.
 */
import { useItem, workQuery } from "@app/work/ui/lib/hooks";
import { toneClass, typeFace } from "@app/work/ui/lib/vocab";
import { ITEM_TYPES } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Checkbox } from "@ui/arc/checkbox/checkbox";
import { Input } from "@ui/arc/input/input";
import { Select } from "@ui/arc/select/select";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { useState } from "react";
import { type DuplicateChild, duplicateCalls, duplicateTitle } from "./duplicate";
import type { DuplicateMode } from "./open";
import { madeNote, reasonsOf, runBatch, useOpenItem } from "./run";

const TITLE: Record<DuplicateMode, string> = {
    duplicate: "Duplicate",
    "follow-up": "New follow-up",
    recheck: "New recheck",
};

const DETAIL: Record<DuplicateMode, string> = {
    duplicate: "A copy beside it, with its type, severity, tags, owner, dates, text, acceptance and spotted fields.",
    "follow-up": "A new item beside it that points back to it as a follow-up.",
    recheck: "A new item beside it that points back to it as a recheck of the fix.",
};

export function DuplicateDialog({
    itemRef,
    mode,
    onClose,
}: {
    itemRef: string;
    mode: DuplicateMode;
    onClose: () => void;
}) {
    const item = useItem(itemRef);

    if (item.data === undefined) {
        return null;
    }

    return <DuplicateForm data={item.data} mode={mode} onClose={onClose} />;
}

function DuplicateForm({ data, mode, onClose }: { data: ShowResult; mode: DuplicateMode; onClose: () => void }) {
    const client = useQueryClient();
    const openItem = useOpenItem();
    const source = data.item;
    const [title, setTitle] = useState(duplicateTitle(mode, source.title));
    const [type, setType] = useState<string>(mode === "recheck" ? "check" : source.type);
    const [withChildren, setWithChildren] = useState(false);
    const [copyText, setCopyText] = useState(mode === "duplicate");
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string>();
    const parent = data.ancestors.at(-1)?.ref;
    const childCount = data.children.length;
    const below = useQuery({
        ...workQuery("outline", { project: source.project, root: source.id }, { project: source.project }),
        enabled: mode === "duplicate" && withChildren,
    });
    const children: DuplicateChild[] = (below.data?.nodes ?? [])
        .filter((node) => node.ref !== source.id && node.via === "parent")
        .map((node) => ({
            depth: node.depth,
            title: node.title,
            type: node.type,
            severity: node.severity,
            tags: node.tags,
            for: node.for,
            start: node.start,
            due: node.due,
            estimate: node.estimate,
        }));
    const waiting = mode === "duplicate" && withChildren && below.isPending;
    const blocked = busy || title.trim() === "" || waiting;

    const create = async (): Promise<void> => {
        if (blocked) {
            return;
        }

        setBusy(true);
        setFailure(undefined);

        try {
            const calls = duplicateCalls(
                {
                    id: source.id,
                    title: source.title,
                    type: source.type,
                    severity: source.severity,
                    tags: source.tags,
                    for: source.for,
                    body: source.body,
                    acceptance: source.acceptance,
                    fields: source.fields,
                },
                {
                    mode,
                    title,
                    type,
                    parent,
                    copyText,
                    children: mode === "duplicate" && withChildren ? children : [],
                }
            );
            const made = await runBatch(client, {
                project: source.project,
                calls,
                label: (refs) => (refs.length === 1 ? `Created "${title.trim()}"` : `Created ${refs.length} items`),
            });
            const first = made[0];
            madeNote(
                mode === "duplicate"
                    ? `Duplicated "${source.title}"${made.length > 1 ? ` with ${made.length - 1} items below it` : ""}`
                    : `Created "${title.trim()}", linked to "${source.title}"`,
                first === undefined ? undefined : () => openItem(first, source.project)
            );
            onClose();
        } catch (error) {
            setFailure(reasonsOf(error));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal
            open
            size="md"
            onOpenChange={(open) => {
                if (!open && !busy) {
                    onClose();
                }
            }}
            title={TITLE[mode]}
            description={DETAIL[mode]}
            data-e2e="work-power-duplicate"
        >
            <form
                className="flex min-h-0 flex-col"
                onSubmit={(event) => {
                    event.preventDefault();
                    void create();
                }}
            >
                <ModalBody>
                    <Input
                        label="Title"
                        value={title}
                        autoFocus
                        disabled={busy}
                        onFocus={(event) => event.currentTarget.select()}
                        onChange={(event) => setTitle(event.target.value)}
                    />
                    <Select
                        label="Type"
                        value={type}
                        options={ITEM_TYPES.filter((entry) => entry !== "handoff").map((entry) => ({
                            value: entry,
                            label: typeFace(entry).label,
                        }))}
                        onValueChange={setType}
                    />
                    {mode === "duplicate" ? (
                        childCount > 0 && (
                            <Checkbox
                                label={`With the open items below it (${childCount} ${childCount === 1 ? "child" : "children"} and their children)`}
                                description="A copied child keeps its title, type, severity, tags, owner, dates and estimate."
                                checked={withChildren}
                                onCheckedChange={(next) => setWithChildren(next === true)}
                            />
                        )
                    ) : (
                        <Checkbox
                            label="Copy the text and the acceptance"
                            checked={copyText}
                            onCheckedChange={(next) => setCopyText(next === true)}
                        />
                    )}
                    <p className="m-0 text-xs text-muted-foreground" data-power-place="">
                        {parent === undefined
                            ? "It goes to the top level of the project, like the source."
                            : `It goes under "${data.ancestors.at(-1)?.title ?? parent}", beside the source.`}
                        {withChildren && children.length > 0 ? ` ${children.length} items below it come along.` : ""}
                    </p>
                    {failure !== undefined && (
                        <p role="alert" className={`m-0 text-xs ${toneClass("danger")}`}>
                            {failure}
                        </p>
                    )}
                </ModalBody>
                <ModalFooter>
                    <Button variant="ghost" onClick={onClose} disabled={busy}>
                        Cancel
                    </Button>
                    <Button type="submit" variant="primary" disabled={blocked}>
                        {busy ? "Creating…" : TITLE[mode]}
                    </Button>
                </ModalFooter>
            </form>
        </Modal>
    );
}
