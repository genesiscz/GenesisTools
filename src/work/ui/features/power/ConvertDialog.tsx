/**
 * "Convert to…" (M1-17): the new type, what changes because of it (from the field rules, the parent and the children),
 * a dry run of the edit for the store's own refusal, then one edit that the undo stack can take back.
 */

import { InlineError } from "@app/work/ui/components/Failure";
import { LabelSelect } from "@app/work/ui/components/LabelSelect";
import { callWork } from "@app/work/ui/lib/api";
import { useItem, useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import { typeFace } from "@app/work/ui/lib/vocab";
import { ITEM_TYPES, type ItemType } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@ui/vitrinka/atoms/button";
import { Modal, ModalBody, ModalFooter } from "@ui/vitrinka/layout/modal";
import { useState } from "react";
import { convertNotes, defaultConvertTarget, withArticle } from "./convert";
import { rulesOf } from "./replies";
import { reasonsOf } from "./run";
import { WhyOff } from "./WhyOff";

export function ConvertDialog({ itemRef, to, onClose }: { itemRef: string; to?: string; onClose: () => void }) {
    const item = useItem(itemRef);
    return item.data === undefined ? null : <ConvertForm data={item.data} to={to} onClose={onClose} />;
}

const label = (type: string): string => typeFace(type).label.toLowerCase();

function asItemType(value: string | undefined): ItemType | undefined {
    return ITEM_TYPES.find((type) => type === value);
}

function filledOf(data: ShowResult): Set<string> {
    const { item } = data;
    const values: Record<string, unknown> = {
        ...item.fields,
        acceptance: item.acceptance,
        severity: item.severity,
        body: item.body,
    };
    return new Set(
        Object.entries(values).flatMap(([key, value]) => (value === undefined || value === "" ? [] : [key]))
    );
}

function ConvertForm({ data, to: start, onClose }: { data: ShowResult; to?: string; onClose: () => void }) {
    const source = data.item;
    const choices = ITEM_TYPES.filter((type) => type !== source.type && type !== "handoff");
    const [to, setTo] = useState<ItemType>(
        asItemType(start !== source.type ? start : undefined) ?? asItemType(defaultConvertTarget(source.type)) ?? "task"
    );
    const [failure, setFailure] = useState<string>();
    const edit = useWorkWrite("edit");
    const config = useQuery({
        ...workQuery("config", { project: source.project, type: [to] }, { project: source.project }),
        staleTime: 60_000,
    });
    const dry = useQuery({
        queryKey: ["work-power-convert-dry", source.id, source.rev, to],
        queryFn: () => callWork("edit", { ref: source.id, type: to }, { dryRun: true, project: source.project }),
    });
    const refused = dry.data !== undefined && !dry.data.ok ? dry.data.diagnostics : [];
    const notes = convertNotes({
        from: source.type,
        to,
        label,
        parentType: data.ancestors.at(-1)?.type,
        childTypes: data.children.map((child) => child.type),
        rules: rulesOf(config.data),
        filled: filledOf(data),
    });
    const blocked = edit.isPending || refused.length > 0 || dry.isPending;
    const whyOff = edit.isPending
        ? undefined
        : dry.isPending
          ? "Checking what the change does…"
          : refused.length > 0
            ? "The store refuses this change; the reason is above."
            : undefined;

    const convert = async (): Promise<void> => {
        setFailure(undefined);

        try {
            await edit.mutateAsync({
                params: { ref: source.id, type: to, ifRev: source.rev },
                call: { project: source.project },
            });
            onClose();
        } catch (error) {
            setFailure(reasonsOf(error));
        }
    };

    return (
        <Modal
            open
            size="md"
            onOpenChange={(open) => {
                if (!open && !edit.isPending) {
                    onClose();
                }
            }}
            title={`Convert "${source.title}"`}
            description={`It is ${withArticle(label(source.type))} now.`}
            data-e2e="work-power-convert"
        >
            <ModalBody>
                <LabelSelect
                    kind="type"
                    label="New type"
                    value={to}
                    values={choices}
                    onChange={(value) => setTo(asItemType(value) ?? to)}
                />
                <ul
                    className="m-0 flex list-disc flex-col gap-1 ps-5 text-[0.8125rem]"
                    aria-label="What changes"
                    data-power-notes=""
                >
                    {notes.map((note) => (
                        <li key={note}>{note}</li>
                    ))}
                </ul>
                {refused.length > 0 && (
                    <InlineError error={refused.map((diagnostic) => diagnostic.message).join(" ")} className="m-0" />
                )}
                {failure !== undefined && <InlineError error={failure} className="m-0" />}
            </ModalBody>
            <ModalFooter hint={<WhyOff why={whyOff} />}>
                <Button variant="ghost" onClick={onClose} disabled={edit.isPending}>
                    Cancel
                </Button>
                <Button variant="primary" disabled={blocked} onClick={() => void convert()}>
                    {edit.isPending ? "Converting…" : `Convert to ${label(to)}`}
                </Button>
            </ModalFooter>
        </Modal>
    );
}
