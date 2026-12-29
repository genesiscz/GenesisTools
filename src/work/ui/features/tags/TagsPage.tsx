/**
 * The tag registry page (M3-1, M3-3, M3-18, M3-20, M1-26, M2-31): every tag of every project, or of one, with its
 * usages, open items, other spellings and projects. A tag is saved or ad hoc, takes a colour, renames or merges into
 * another with a count first, and is deleted from every item; each change has one undo.
 */
import { failureWords, ReadError } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { TagChip } from "@app/work/ui/components/pickers";
import { useProjectNames } from "@app/work/ui/features/grid/data";
import { callWork, unwrapWork, type WorkCallOptions } from "@app/work/ui/lib/api";
import { heldFields, workQuery, writeWork, writeWorkLoose } from "@app/work/ui/lib/hooks";
import { useWorkSettings } from "@app/work/ui/lib/settings";
import { pushUndo } from "@app/work/ui/lib/undo";
import { Popover, PopoverContent, PopoverTrigger } from "@genesiscz/utils/ui/components/popover";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import type { TagRow } from "@genesiscz/utils/work/tags";
import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Input } from "@ui/arc/input/input";
import SegmentedControl from "@ui/arc/segmented-control/segmented-control";
import { Button } from "@ui/vitrinka/atoms/button";
import { EmptyState } from "@ui/vitrinka/layout/empty-state";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { Tags } from "lucide-react";
import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
    deletePreview,
    registryParams,
    renamePreview,
    restoreCalls,
    sameFacts,
    TAG_COLORS,
    type TaggedItem,
    type TagShow,
    taggedItems,
    tagKey,
    visibleTags,
} from "./tags-model";

const SHOW_LABEL: Record<TagShow, string> = { all: "All tags", saved: "Saved", adhoc: "Ad hoc" };
const SHOWS: TagShow[] = ["all", "saved", "adhoc"];
/** The scope of every project: the registry's own name for it. */
const EVERY = "";

function callOf(project: string): WorkCallOptions {
    return project === EVERY ? {} : { project };
}

/** A failed write in the app's words ("Not saved: …"), never the bare error. */
function messageOf(error: unknown): string {
    return failureWords(error);
}

/** The items that carry the tag now, read before a rename, a merge or a delete, so the undo can put them back. */
async function snapshot(name: string, project: string): Promise<TaggedItem[]> {
    const read = await callWork(
        "outline",
        project === EVERY ? { all: true, tag: [name], closed: true } : { project, tag: [name], closed: true },
        callOf(project)
    );
    return taggedItems(unwrapWork("outline", read).nodes, name);
}

async function restore(
    client: QueryClient,
    before: readonly TaggedItem[],
    project: string,
    names: readonly string[],
    target: string | null
): Promise<string[]> {
    // The tags as they are now: the undo takes back only its own write.
    const read = await callWork(
        "outline",
        project === EVERY ? { all: true, closed: true, limit: 20000 } : { project, closed: true, limit: 20000 },
        callOf(project)
    );
    const now = new Map(unwrapWork("outline", read).nodes.map((node) => [node.ref, node.tags]));

    const { groups, kept } = restoreCalls(before, now, names, target);

    for (const [project, calls] of groups) {
        await writeWorkLoose(client, "batch", { calls }, { project });
    }

    return kept === 0 ? [] : [`the tags of ${kept === 1 ? "1 item" : `${kept} items`}`];
}

/** The registry row of a tag as the store holds it now. */
async function readRow(project: string, name: string, scope: string): Promise<TagRow | undefined> {
    const read = await callWork("tags", project === EVERY ? { all: true } : { all: true, project }, callOf(project));
    return unwrapWork("tags", read).tags.find((row) => row.scope === scope && tagKey(row.name) === tagKey(name));
}

/**
 * Puts a registry row back, only while it holds what the write left (`written`) or already what it held before.
 * Resolves the name of a row somebody changed since.
 */
async function restoreRow(
    client: QueryClient,
    { project, row, written }: { project: string; row: TagRow; written: TagRow | undefined }
): Promise<string[]> {
    const now = await readRow(project, row.name, row.scope);

    if (!sameFacts(now, written) && !sameFacts(now, row)) {
        return [`the tag "${row.name}"`];
    }

    await setRow(client, row);
    return [];
}

async function setRow(client: QueryClient, row: TagRow): Promise<void> {
    await writeWork(client, "tagSet", { params: registryParams(row) });
}

/**
 * No tag to list: why, and the next step as a control. A search or the Show switch hid them: show every tag, or save
 * the searched name as a tag. No tag at all: the field that saves one.
 */
function TagsEmpty({
    query,
    show,
    onShowAll,
    onSave,
    onNew,
}: {
    query: string;
    show: TagShow;
    onShowAll: () => void;
    onSave: (name: string) => void;
    onNew: () => void;
}) {
    const hidden = query.length > 0 || show !== "all";
    const title =
        query.length > 0
            ? `No tag matches "${query}"`
            : show === "saved"
              ? "No saved tag"
              : show === "adhoc"
                ? "No ad hoc tag"
                : "No tags yet";
    const hint = hidden
        ? "The search or the Show switch hides the other tags."
        : "Save one here, or give an item a tag: it shows here with how many items carry it.";

    return (
        <EmptyState
            className="py-10"
            glyph={<Tags />}
            title={title}
            hint={hint}
            action={
                hidden ? (
                    <Button variant="secondary" size="sm" onClick={onShowAll}>
                        Show every tag
                    </Button>
                ) : (
                    <Button variant="secondary" size="sm" onClick={onNew}>
                        Save a tag
                    </Button>
                )
            }
            secondary={
                query.length > 0 ? (
                    <Button variant="ghost" size="sm" onClick={() => onSave(query)}>
                        Save "{query}" as a tag
                    </Button>
                ) : undefined
            }
        />
    );
}

export function TagsPage() {
    const client = useQueryClient();
    const projects = useProjectNames();
    const [project, setProject] = useState(EVERY);
    const [show, setShow] = useState<TagShow>("all");
    const [query, setQuery] = useState("");
    const [renaming, setRenaming] = useState<TagRow | null>(null);
    const [deleting, setDeleting] = useState<TagRow | null>(null);
    const [adding, setAdding] = useState("");
    const newTag = useRef<HTMLInputElement>(null);
    const tags = useQuery(
        workQuery("tags", project === EVERY ? { all: true } : { all: true, project }, callOf(project))
    );
    // A project may hide a tag of every project from its pickers (M3-20); the list lives in its own settings.
    const [projectSettings, writeProjectSettings] = useWorkSettings(project === EVERY ? undefined : project);
    const hiddenHere = (name: string): boolean =>
        projectSettings.hiddenTags.some((hidden) => hidden.toLowerCase() === name.toLowerCase());
    const toggleHidden = (name: string): void => {
        const rest = projectSettings.hiddenTags.filter((hidden) => hidden.toLowerCase() !== name.toLowerCase());
        writeProjectSettings({ hiddenTags: hiddenHere(name) ? rest : [...rest, name] }, "project");
    };
    const rows = useMemo(() => visibleTags(tags.data?.tags ?? [], show, query), [tags.data, show, query]);

    /** One registry fact of a row, with an undo that writes the old fact back unless it changed since. */
    const setFact = async (row: TagRow, fact: { saved?: boolean; color?: string | null }, label: string) => {
        try {
            await writeWork(client, "tagSet", { params: { name: row.name, scope: row.scope, ...fact } });
            const old = {
                ...(fact.saved !== undefined ? { saved: row.saved } : {}),
                ...(fact.color !== undefined ? { color: row.color ?? null } : {}),
            };
            const swap = (written: Record<string, unknown>, target: Record<string, unknown>) => async () => {
                const now = await readRow(project, row.name, row.scope);
                const current = { saved: now?.saved ?? false, color: now?.color ?? null };
                const held = heldFields({ written, current, restore: target });

                if (Object.keys(held.params).length > 0) {
                    const params = { name: row.name, scope: row.scope, ...held.params };
                    await writeWorkLoose(client, "tagSet", params, callOf(project));
                }

                return { kept: held.kept.map((key) => `the ${key === "color" ? "colour" : key} of "${row.name}"`) };
            };
            pushUndo({ label, undo: swap(fact, old), redo: swap(old, fact) });
        } catch (error) {
            toast.error(messageOf(error));
        }
    };

    const saveTag = async (name: string): Promise<boolean> => {
        if (name.length === 0) {
            return false;
        }

        try {
            await writeWork(client, "tagSet", { params: { name, scope: project, saved: true } });
            toast(`Saved the tag "${name}"`);
            return true;
        } catch (error) {
            toast.error(messageOf(error));
            return false;
        }
    };

    const addTag = async (event: FormEvent): Promise<void> => {
        event.preventDefault();

        if (await saveTag(adding.trim())) {
            setAdding("");
        }
    };

    return (
        <div className="work-page">
            <div className="work-bar flex-wrap gap-2">
                <select
                    aria-label="Which projects"
                    className="h-7 rounded-md border border-input bg-background px-1.5 text-xs"
                    value={project}
                    onChange={(event) => setProject(event.currentTarget.value)}
                    data-e2e="work-tags-scope"
                >
                    <option value={EVERY}>All projects</option>
                    {(projects.data ?? []).map((name) => (
                        <option key={name} value={name}>
                            {name}
                        </option>
                    ))}
                </select>
                <SegmentedControl
                    label="Show"
                    value={show}
                    onValueChange={(next) => setShow(SHOWS.find((value) => value === next) ?? "all")}
                    options={SHOWS.map((value) => ({ value, label: SHOW_LABEL[value] }))}
                />
                <input
                    type="search"
                    aria-label="Find a tag"
                    placeholder="Find a tag"
                    className="h-7 w-44 rounded-md border border-input bg-background px-2 text-xs"
                    value={query}
                    onChange={(event) => setQuery(event.currentTarget.value)}
                />
                <form className="ml-auto flex items-center gap-1" onSubmit={(event) => void addTag(event)}>
                    <input
                        ref={newTag}
                        aria-label="A new saved tag"
                        placeholder="New saved tag"
                        className="h-7 w-36 rounded-md border border-input bg-background px-2 text-xs"
                        value={adding}
                        onChange={(event) => setAdding(event.currentTarget.value)}
                    />
                    <Button size="sm" variant="secondary" type="submit" disabled={adding.trim().length === 0}>
                        Save tag
                    </Button>
                </form>
            </div>
            <div className="work-scroll w-full px-[var(--work-pad-x)] py-3">
                <p className="mb-3 max-w-3xl text-xs text-muted-foreground">
                    A saved tag shows first in every tag field; an ad hoc tag is any other tag an item carries. Tags
                    compare without case, so "Perf" and "perf" are one tag; the other spellings in use show under its
                    name. A click on a name lists its items in every project.
                </p>
                {tags.isPending ? (
                    <LoadingRows />
                ) : tags.isError ? (
                    <ReadError what="The tags" error={tags.error} onRetry={() => void tags.refetch()} />
                ) : rows.length === 0 ? (
                    <TagsEmpty
                        query={query.trim()}
                        show={show}
                        onShowAll={() => {
                            setQuery("");
                            setShow("all");
                        }}
                        onSave={(name) => {
                            void saveTag(name).then((saved) => {
                                if (saved) {
                                    setQuery("");
                                    setShow("all");
                                }
                            });
                        }}
                        onNew={() => newTag.current?.focus()}
                    />
                ) : (
                    <div className="relative overflow-x-auto">
                        <table className="w-full max-w-5xl border-collapse text-[0.8125rem]" data-e2e="work-tags">
                            <thead className="text-left text-xs text-muted-foreground">
                                <tr className="border-b border-[var(--work-hairline)]">
                                    <th className="py-1.5 pr-3 font-normal">Tag</th>
                                    <th className="py-1.5 pr-3 font-normal">Saved</th>
                                    <th className="py-1.5 pr-3 text-right font-normal">Open</th>
                                    <th className="py-1.5 pr-3 text-right font-normal">Items</th>
                                    <th className="py-1.5 pr-3 font-normal">Projects</th>
                                    <th className="py-1.5 font-normal">
                                        <span className="sr-only">Actions</span>
                                    </th>
                                </tr>
                            </thead>
                            <tbody>
                                {rows.map((row) => (
                                    <tr
                                        key={`${row.scope}:${row.name}`}
                                        className="border-b border-[var(--work-hairline)]"
                                        data-tag={row.name}
                                    >
                                        <td className="py-1.5 pr-3">
                                            <div className="flex items-center gap-2">
                                                <ColorPicker
                                                    row={row}
                                                    onPick={(color) =>
                                                        void setFact(
                                                            row,
                                                            { color },
                                                            color === null
                                                                ? `Clear the colour of ${row.name}`
                                                                : `Colour ${row.name}`
                                                        )
                                                    }
                                                />
                                                <Link
                                                    to="/all"
                                                    search={{ tag: [row.name], view: "list" }}
                                                    className="work-link font-medium"
                                                    title={`List the items tagged ${row.name}`}
                                                >
                                                    {row.name}
                                                </Link>
                                                {row.scope !== EVERY && (
                                                    <span className="text-xs text-muted-foreground">
                                                        only {row.scope}
                                                    </span>
                                                )}
                                                {project !== EVERY && row.scope === EVERY && (
                                                    <button
                                                        type="button"
                                                        className="work-link py-0 text-xs"
                                                        aria-pressed={hiddenHere(row.name)}
                                                        title={
                                                            hiddenHere(row.name)
                                                                ? `The tag pickers of ${project} do not offer ${row.name}. Click to offer it again.`
                                                                : `Keep ${row.name} out of the tag pickers of ${project}; other projects still offer it.`
                                                        }
                                                        data-hide-tag={row.name}
                                                        onClick={() => toggleHidden(row.name)}
                                                    >
                                                        {hiddenHere(row.name)
                                                            ? `Hidden in ${project}`
                                                            : `Hide in ${project}`}
                                                    </button>
                                                )}
                                            </div>
                                            {row.variants.length > 0 && (
                                                <p className="m-0 text-xs text-muted-foreground">
                                                    Also spelled {row.variants.join(", ")}
                                                </p>
                                            )}
                                        </td>
                                        <td className="py-1.5 pr-3">
                                            <Switch
                                                aria-label={`${row.name} is saved`}
                                                checked={row.saved}
                                                onCheckedChange={(saved) =>
                                                    void setFact(
                                                        row,
                                                        { saved },
                                                        saved ? `Save ${row.name}` : `Make ${row.name} ad hoc`
                                                    )
                                                }
                                            />
                                        </td>
                                        <td className="py-1.5 pr-3 text-right tabular-nums">{row.open}</td>
                                        <td className="py-1.5 pr-3 text-right tabular-nums">{row.usages}</td>
                                        <td className="py-1.5 pr-3 text-xs text-muted-foreground">
                                            {row.projects.length === 0 ? "None" : row.projects.join(", ")}
                                        </td>
                                        <td className="py-1.5">
                                            <div className="flex justify-end gap-1">
                                                <Button size="sm" variant="ghost" onClick={() => setRenaming(row)}>
                                                    {row.variants.length > 0 ? "Rename or merge" : "Rename"}
                                                </Button>
                                                <Button size="sm" variant="ghost" onClick={() => setDeleting(row)}>
                                                    Delete
                                                </Button>
                                            </div>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
            {renaming !== null && (
                <RenameDialog
                    row={renaming}
                    project={project}
                    names={tags.data?.tags ?? []}
                    onClose={() => setRenaming(null)}
                />
            )}
            {deleting !== null && <DeleteDialog row={deleting} project={project} onClose={() => setDeleting(null)} />}
        </div>
    );
}

function ColorPicker({ row, onPick }: { row: TagRow; onPick: (color: string | null) => void }) {
    const [open, setOpen] = useState(false);
    const pick = (color: string | null): void => {
        setOpen(false);
        onPick(color);
    };

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <PopoverTrigger asChild>
                <button
                    type="button"
                    className="inline-flex size-5 items-center justify-center rounded hover:bg-[var(--work-wash)]"
                    aria-label={`The colour of ${row.name}`}
                    title="Colour"
                >
                    <span
                        aria-hidden="true"
                        className="size-2.5 rounded-full"
                        style={{ background: row.color ?? "var(--muted-foreground)" }}
                    />
                </button>
            </PopoverTrigger>
            <PopoverContent align="start" className="w-auto p-2">
                <div className="flex items-center gap-1" role="group" aria-label={`Colours for ${row.name}`}>
                    {TAG_COLORS.map((color) => (
                        <button
                            key={color.value}
                            type="button"
                            className="inline-flex size-6 items-center justify-center rounded hover:bg-[var(--work-wash)]"
                            aria-label={color.label}
                            aria-pressed={row.color === color.value}
                            onClick={() => pick(color.value)}
                        >
                            <span className="size-3 rounded-full" style={{ background: color.value }} />
                        </button>
                    ))}
                    <Button size="sm" variant="ghost" onClick={() => pick(null)} disabled={row.color === undefined}>
                        None
                    </Button>
                </div>
                <div className="mt-2">
                    <TagChip name={row.name} color={row.color} />
                </div>
            </PopoverContent>
        </Popover>
    );
}

const PREVIEW_MS = 250;

function RenameDialog({
    row,
    project,
    names,
    onClose,
}: {
    row: TagRow;
    project: string;
    names: readonly TagRow[];
    onClose: () => void;
}) {
    const client = useQueryClient();
    const [to, setTo] = useState(row.variants.length > 0 ? row.name : "");
    const [preview, setPreview] = useState<{ to: string; text: string } | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const target = to.trim();
    const params = project === EVERY ? { from: row.name, to: target } : { from: row.name, to: target, project };

    // The count comes from a dry run of the same write, a moment after the typing stops (M3-3).
    useEffect(() => {
        if (target.length === 0) {
            setPreview(null);
            return;
        }

        let live = true;
        const timer = setTimeout(() => {
            callWork("tagRename", params, { ...callOf(project), dryRun: true })
                .then((reply) => {
                    if (live) {
                        const data = unwrapWork("tagRename", reply);
                        setPreview({ to: target, text: renamePreview(row.name, target, data) });
                        setError(null);
                    }
                })
                .catch((caught: unknown) => {
                    if (live) {
                        setPreview(null);
                        setError(messageOf(caught));
                    }
                });
        }, PREVIEW_MS);

        return () => {
            live = false;
            clearTimeout(timer);
        };
        // params is new on every render; target, project and the row name are what it holds.
    }, [target, project, row.name]);

    const submit = async (event: FormEvent): Promise<void> => {
        event.preventDefault();

        if (preview === null || preview.to !== target || busy) {
            return;
        }

        setBusy(true);

        try {
            let before = await snapshot(row.name, project);
            const old = names.find((other) => other !== row && tagKey(other.name) === tagKey(target));
            const reply = await writeWork(client, "tagRename", { params, call: callOf(project) });
            const sameKey = tagKey(row.name) === tagKey(target);
            // The registry as the rename left it, so the undo can tell a row changed since from its own write.
            const source = await readRow(project, row.name, row.scope);
            const renamed = await readRow(project, target, old?.scope ?? row.scope);
            pushUndo({
                label: reply.data.merged ? `Merge ${row.name} into ${target}` : `Rename ${row.name} to ${target}`,
                undo: async () => {
                    const kept = await restoreRow(client, { project, row, written: source });

                    if (old !== undefined) {
                        kept.push(...(await restoreRow(client, { project, row: old, written: renamed })));
                    }

                    kept.push(...(await restore(client, before, project, [row.name, target], target)));

                    if (!reply.data.merged && !sameKey) {
                        const params = project === EVERY ? { name: target } : { name: target, project };
                        const left = unwrapWork(
                            "tagDelete",
                            await callWork("tagDelete", params, { ...callOf(project), dryRun: true })
                        );

                        // An item tagged with the new name since the rename keeps it, so the tag stays too, and so
                        // does a tag somebody coloured or saved since.
                        const unchanged = sameFacts(await readRow(project, target, row.scope), renamed);

                        if (left.items === 0 && unchanged) {
                            await writeWork(client, "tagDelete", { params, call: callOf(project) });
                        }
                    }

                    return { kept };
                },
                redo: async () => {
                    // The next undo takes back what this run changes, which may be more items than the first one.
                    before = await snapshot(row.name, project);
                    await writeWork(client, "tagRename", { params, call: callOf(project) });
                },
            });
            toast(preview.text.replace(/^Renames/, "Renamed").replace(/^Merges/, "Merged"));
            onClose();
        } catch (caught) {
            setError(messageOf(caught));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal
            open
            onOpenChange={(open) => {
                if (!open && !busy) {
                    onClose();
                }
            }}
            title={`Rename or merge "${row.name}"`}
            description="A name that another tag has merges the two; the same name in another case gives every item one spelling."
        >
            <form onSubmit={(event) => void submit(event)} className="flex min-h-0 flex-col" data-e2e="work-tag-rename">
                <ModalBody>
                    <Input
                        label="New name"
                        value={to}
                        autoFocus
                        list="work-tag-names"
                        disabled={busy}
                        error={error ?? undefined}
                        onChange={(event) => setTo(event.target.value)}
                    />
                    <datalist id="work-tag-names">
                        {names
                            .filter((other) => other !== row)
                            .map((other) => (
                                <option key={`${other.scope}:${other.name}`} value={other.name} />
                            ))}
                    </datalist>
                    <p className="m-0 text-sm" role="status" data-e2e="work-tag-preview">
                        {preview === null || preview.to !== target ? "Counting the items…" : preview.text}
                    </p>
                </ModalBody>
                <ModalFooter>
                    <Button variant="quiet" onClick={onClose} disabled={busy}>
                        Cancel
                    </Button>
                    <Button
                        type="submit"
                        variant="primary"
                        disabled={busy || preview === null || preview.to !== target}
                    >
                        {busy
                            ? "Writing…"
                            : tagKey(row.name) === tagKey(target)
                              ? "Use one spelling"
                              : preview?.text.startsWith("Merges") === true
                                ? "Merge"
                                : "Rename"}
                    </Button>
                </ModalFooter>
            </form>
        </Modal>
    );
}

function DeleteDialog({ row, project, onClose }: { row: TagRow; project: string; onClose: () => void }) {
    const client = useQueryClient();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const params = project === EVERY ? { name: row.name } : { name: row.name, project };
    const count = useQuery({
        queryKey: ["work", "tagDelete", "preview", row.name, project],
        queryFn: async () =>
            unwrapWork("tagDelete", await callWork("tagDelete", params, { ...callOf(project), dryRun: true })).items,
        gcTime: 0,
    });

    const submit = async (): Promise<void> => {
        setBusy(true);

        try {
            let before = await snapshot(row.name, project);
            await writeWork(client, "tagDelete", { params, call: callOf(project) });
            pushUndo({
                label: `Delete ${row.name}`,
                undo: async () => {
                    const kept = await restoreRow(client, { project, row, written: undefined });
                    kept.push(...(await restore(client, before, project, [row.name], null)));
                    return { kept };
                },
                redo: async () => {
                    before = await snapshot(row.name, project);
                    await writeWork(client, "tagDelete", { params, call: callOf(project) });
                },
            });
            toast(`Deleted "${row.name}" from ${before.length === 1 ? "1 item" : `${before.length} items`}`);
            onClose();
        } catch (caught) {
            setError(messageOf(caught));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal
            open
            onOpenChange={(open) => {
                if (!open && !busy) {
                    onClose();
                }
            }}
            title={`Delete "${row.name}"`}
            description="Cmd Z puts the tag back on the same items."
        >
            <ModalBody>
                <p className="m-0 text-sm" role="status" data-e2e="work-tag-preview">
                    {count.data === undefined ? "Counting the items…" : deletePreview(row.name, count.data)}
                </p>
                {error !== null && <p className="m-0 text-sm work-tone-danger">{error}</p>}
            </ModalBody>
            <ModalFooter>
                <Button variant="quiet" onClick={onClose} disabled={busy}>
                    Cancel
                </Button>
                <Button variant="danger" disabled={busy || count.data === undefined} onClick={() => void submit()}>
                    {busy ? "Deleting…" : "Delete"}
                </Button>
            </ModalFooter>
        </Modal>
    );
}
