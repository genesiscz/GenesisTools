/** The references of an item by kind: add one of the kinds a person links by hand, remove one, open the other end. */
import { useWorkWrite } from "@app/work/ui/lib/hooks";
import { LINK_KINDS, type LinkKind } from "@genesiscz/utils/work/model/vocab";
import type { ShowResult } from "@genesiscz/utils/work/read";
import { Button, IconButton } from "@ui/vitrinka/atoms/button";
import { Combobox } from "@ui/vitrinka/collection/combobox";
import { Link2, X } from "lucide-react";
import { useState } from "react";
import { ItemPicker } from "./ItemPicker";
import { groupRefs, LINK_KIND_LABEL, type RefLine } from "./model";
import { InlineError, ItemLine } from "./parts";

/** "Blocked by" writes a blocks link from the other item to this one, so the blocked item can name its blocker (W2-27). */
type AddKind = LinkKind | "blocked-by";

const KIND_OPTIONS: { value: AddKind; label: string }[] = [
    ...LINK_KINDS.map((kind) => ({ value: kind, label: LINK_KIND_LABEL[kind] })),
    { value: "blocked-by", label: "Blocked by" },
];

export function References({ data, onOpenItem }: { data: ShowResult; onOpenItem: (ref: string) => void }) {
    const item = data.item;
    const groups = groupRefs(data.refs);
    const link = useWorkWrite("link");
    const unlink = useWorkWrite("unlink");
    const [kind, setKind] = useState<AddKind>("related");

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
            {groups.length === 0
                ? null
                : groups.map((group) => (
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
                  ))}
            <InlineError error={unlink.error} />
            <div className="flex flex-wrap items-center gap-2">
                {groups.length === 0 && (
                    <span className="text-[0.8125rem] text-muted-foreground">No references yet.</span>
                )}
                <Combobox
                    label="Kind of the new link"
                    trigger="quiet"
                    className="w-auto flex-none"
                    value={kind}
                    options={KIND_OPTIONS}
                    onChange={(next) => setKind(KIND_OPTIONS.find((entry) => entry.value === next)?.value ?? "related")}
                />
                <ItemPicker
                    label="Link to an item"
                    trigger={
                        <Button size="sm" variant="ghost">
                            <Link2 className="size-3.5" aria-hidden="true" />
                            Link an item
                        </Button>
                    }
                    blocked={new Set([item.id])}
                    blockedNote="This item"
                    onPick={(to) =>
                        link.mutateAsync({
                            params:
                                kind === "blocked-by"
                                    ? { ref: to, kind: "blocks", to: item.id }
                                    : { ref: item.id, kind, to },
                            call: { project: item.project },
                        })
                    }
                />
            </div>
            <InlineError error={link.error} />
        </div>
    );
}
