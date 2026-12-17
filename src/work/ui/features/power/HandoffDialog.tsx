/**
 * The handoff builder (M1-24, M3-12): the picked items become the tasks of a new handoff for an agent, or join an
 * open handoff. A handoff holds items of one project, so a selection across projects is named, not split silently.
 */
import { KeptLine } from "@app/work/ui/components/DraftLine";
import { InlineError } from "@app/work/ui/components/Failure";
import { ChoiceField } from "@app/work/ui/components/pickers/ChoiceField";
import { nodesFromCache } from "@app/work/ui/features/filters/BulkActions";
import { useKeptFields } from "@app/work/ui/lib/drafts";
import { useItem, workQuery, writeWork } from "@app/work/ui/lib/hooks";
import { selection } from "@app/work/ui/lib/selection";
import { stateFace, toneClass } from "@app/work/ui/lib/vocab";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Input } from "@ui/arc/input/input";
import { Textarea } from "@ui/arc/textarea/textarea";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { useMemo, useState } from "react";
import { listedRows, recordOf } from "./replies";
import { madeNote, reasonsOf, useOpenItem } from "./run";
import { WhyOff } from "./WhyOff";

const NO_TARGET = "none";
const TARGETS = [
    { value: NO_TARGET, label: "Any agent" },
    { value: "claude", label: "Claude" },
    { value: "codex", label: "Codex" },
    { value: "grok", label: "Grok" },
    { value: "copilot", label: "Copilot" },
];
const OPEN_STATES = ["spotted", "open", "active", "reopened"] as const;

/** The handoff's own item in a `handoff` reply. */
function handoffRef(data: unknown): string | undefined {
    const record = recordOf(data);
    const items = Array.isArray(record.items) ? record.items.map(recordOf) : [];
    const own = items.find((item) => item.type === "handoff")?.id ?? recordOf(record.handoff).id;
    return typeof own === "string" ? own : undefined;
}

export function HandoffDialog({
    refs,
    mode: startMode,
    onClose,
}: {
    refs: readonly string[];
    mode: "new" | "add";
    onClose: () => void;
}) {
    const client = useQueryClient();
    const openItem = useOpenItem();
    const [mode, setMode] = useState(startMode);
    const cached = useMemo(() => nodesFromCache(client, refs), [client, refs]);
    // One open item that no view holds: read it, for its project and its title.
    const lone = useItem(refs.length === 1 && cached.size === 0 ? refs[0] : undefined);
    const projects = new Set([...cached.values()].map((node) => node.project));

    if (lone.data !== undefined) {
        projects.add(lone.data.item.project);
    }

    const project = projects.size === 1 ? [...projects][0] : undefined;
    const firstTitle = cached.get(refs[0] ?? "")?.title ?? lone.data?.item.title;
    // The title and the brief survive Escape, a click outside, Cancel and a reload; a made handoff clears them.
    const kept = useKeptFields(`handoff:${refs.join(",")}`, { title: "", body: "" });
    const { title, body } = kept.values;
    const [target, setTarget] = useState(NO_TARGET);
    const [to, setTo] = useState<string>();
    const [busy, setBusy] = useState(false);
    const [failure, setFailure] = useState<string>();
    const open = useQuery({
        ...workQuery("list", { project: project ?? "", type: ["handoff"], state: [...OPEN_STATES] }, { project }),
        enabled: project !== undefined && mode === "add",
    });
    const handoffs = listedRows(open.data).filter((row) => !refs.includes(row.ref));
    const shownTitle = title === "" ? (refs.length === 1 && firstTitle !== undefined ? firstTitle : "") : title;
    const blocked = busy || project === undefined || (mode === "new" ? shownTitle.trim() === "" : to === undefined);
    const whyOff = busy
        ? undefined
        : project === undefined
          ? projects.size > 1
              ? "Select the items of one project."
              : "Reading the items…"
          : mode === "new"
            ? shownTitle.trim() === ""
                ? "Write a title first."
                : undefined
            : to !== undefined
              ? undefined
              : handoffs.length === 0
                ? "No open handoff to add to; make a new one."
                : "Pick a handoff above.";

    const run = async (): Promise<void> => {
        if (blocked || project === undefined) {
            return;
        }

        setBusy(true);
        setFailure(undefined);

        try {
            if (mode === "new") {
                const reply = await writeWork(client, "handoff", {
                    params: {
                        title: shownTitle.trim(),
                        from: [...refs],
                        ...(target === NO_TARGET ? {} : { target }),
                        ...(body.trim() === "" ? {} : { body: body.trim() }),
                    },
                    call: { project },
                });
                const ref = handoffRef(reply.data);
                madeNote(
                    `Handoff "${shownTitle.trim()}" made with ${refs.length} ${refs.length === 1 ? "task" : "tasks"}`,
                    ref === undefined ? undefined : () => openItem(ref, project),
                    false
                );
            } else if (to !== undefined) {
                await writeWork(client, "addMember", { params: { refs: [...refs], to }, call: { project } });
                const name = handoffs.find((row) => row.ref === to)?.title ?? to;
                madeNote(
                    `Added ${refs.length} ${refs.length === 1 ? "item" : "items"} to "${name}"`,
                    () => openItem(to, project),
                    false
                );
            }

            selection.clear();
            kept.clear();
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
            onOpenChange={(next) => {
                if (!next && !busy) {
                    onClose();
                }
            }}
            title={mode === "new" ? "Hand off" : "Add to a handoff"}
            description={`${refs.length} ${refs.length === 1 ? "item" : "items"}. A spotted item is accepted when it joins; nothing moves in the tree.`}
            data-e2e="work-power-handoff"
        >
            <ModalBody>
                <KeptLine field={kept} words="Not sent yet: your handoff from" discardTitle="Empty the fields" />
                <ChoiceField
                    label="Do"
                    value={mode}
                    options={[
                        { value: "new", label: "Make a new handoff" },
                        { value: "add", label: "Add to an open handoff" },
                    ]}
                    onChange={setMode}
                />
                {projects.size > 1 && (
                    <p role="alert" className={`m-0 text-xs ${toneClass("warn")}`}>
                        The items are in {projects.size} projects ({[...projects].join(", ")}). A handoff holds the
                        items of one project; select the items of one project.
                    </p>
                )}
                {mode === "new" ? (
                    <>
                        <Input
                            label="Title"
                            value={shownTitle}
                            autoFocus
                            placeholder="Checkout coupon round"
                            onChange={(event) => kept.set({ title: event.target.value })}
                        />
                        <ChoiceField label="For" value={target} options={TARGETS} onChange={setTarget} />
                        <Textarea
                            label="Brief"
                            rows={4}
                            value={body}
                            placeholder="What the agent needs to know first"
                            onChange={(event) => kept.set({ body: event.target.value })}
                        />
                    </>
                ) : (
                    <fieldset
                        className="m-0 flex max-h-64 flex-col gap-1 overflow-auto border-0 p-0"
                        data-power-handoffs=""
                    >
                        <legend className="mb-1 text-xs text-muted-foreground">
                            Open handoffs of {project ?? "the project"}
                        </legend>
                        {open.isPending && project !== undefined ? (
                            <p className="m-0 text-xs text-muted-foreground">Reading the handoffs…</p>
                        ) : handoffs.length === 0 ? (
                            <p className="m-0 text-xs text-muted-foreground">
                                No open handoff in this project. Make a new one instead.
                            </p>
                        ) : (
                            handoffs.map((row) => (
                                <label key={row.ref} className="flex items-center gap-2 text-[0.8125rem]">
                                    <input
                                        type="radio"
                                        name="power-handoff"
                                        checked={to === row.ref}
                                        onChange={() => setTo(row.ref)}
                                    />
                                    <span className="min-w-0 flex-1 truncate" title={row.title}>
                                        {row.title}
                                    </span>
                                    <span className="text-xs text-muted-foreground">{stateFace(row.state).label}</span>
                                    <span className="work-ref">{row.ref}</span>
                                </label>
                            ))
                        )}
                    </fieldset>
                )}
                {failure !== undefined && <InlineError error={failure} className="m-0" />}
            </ModalBody>
            <ModalFooter hint={<WhyOff why={whyOff} />}>
                <Button variant="ghost" onClick={onClose} disabled={busy}>
                    Cancel
                </Button>
                <Button variant="primary" disabled={blocked} onClick={() => void run()}>
                    {busy ? "Working…" : mode === "new" ? "Make the handoff" : "Add"}
                </Button>
            </ModalFooter>
        </Modal>
    );
}
