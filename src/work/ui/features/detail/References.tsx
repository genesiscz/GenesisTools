/** The references of an item by kind: add one of the kinds a person links by hand, remove one, open the other end. */
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import { LINK_KINDS, type LinkKind } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { X } from "lucide-react";
import { useState } from "react";
import { ItemPicker } from "./ItemPicker";
import { groupRefs, LINK_KIND_LABEL, type RefLine } from "./model";
import { Hint, InlineError, ItemLine } from "./parts";

const KIND_OPTIONS = LINK_KINDS.map((kind) => ({ value: kind, label: LINK_KIND_LABEL[kind] }));

export function References({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    const item = data.item;
    const groups = groupRefs(data.refs);
    const link = useWorkWrite("link");
    const unlink = useWorkWrite("unlink");
    const [kind, setKind] = useState<LinkKind>("related");

    const remove = (line: RefLine): void => {
        if (line.linkKind === undefined) {
            return;
        }

        unlink.mutate({
            params: { ref: line.from, kind: line.linkKind, to: line.to },
            call: { project: item.project },
        });
    };

    return (
        <div className="flex flex-col gap-3" data-section="refs">
            {groups.length === 0 ? (
                <Hint>No references. Link a related item, a duplicate or a blocker below.</Hint>
            ) : (
                groups.map((group) => (
                    <div key={group.key} className="flex flex-col" data-refs={group.key}>
                        <p className="text-xs text-muted-foreground">{group.label}</p>
                        {group.lines.map((line) => (
                            <ItemLine
                                key={`${line.from}>${line.kind}>${line.to}`}
                                itemRef={line.other}
                                onOpenItem={onOpenItem}
                                trailing={
                                    <>
                                        {line.slot !== undefined && <span className="work-ref">{line.slot}</span>}
                                        {line.linkKind !== undefined && (
                                            <IconButton
                                                size="sm"
                                                aria-label={`Remove the link to ${line.other}`}
                                                icon={<X className="size-3.5" />}
                                                disabled={unlink.isPending}
                                                onClick={() => remove(line)}
                                            />
                                        )}
                                    </>
                                }
                            />
                        ))}
                    </div>
                ))
            )}
            <InlineError error={unlink.error} />
            <div className="flex items-center gap-2">
                <Combobox
                    label="Kind of the new link"
                    trigger="quiet"
                    className="w-auto flex-none"
                    value={kind}
                    options={KIND_OPTIONS}
                    onChange={(next) => setKind(LINK_KINDS.find((entry) => entry === next) ?? "related")}
                />
                <ItemPicker
                    label="Link to an item"
                    trigger={
                        <Button size="sm" variant="secondary">
                            Link an item
                        </Button>
                    }
                    blocked={new Set([item.id])}
                    blockedNote="This item"
                    onPick={(to) =>
                        link.mutateAsync({ params: { ref: item.id, kind, to }, call: { project: item.project } })
                    }
                />
            </div>
            <InlineError error={link.error} />
        </div>
    );
}
