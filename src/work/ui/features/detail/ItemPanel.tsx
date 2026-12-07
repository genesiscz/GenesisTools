import { FeatureStub } from "@app/work/ui/components/notes";
import type { ItemPanelProps } from "@app/work/ui/lib/contracts";
import { Button } from "@genesiscz/utils/ui/components/button";
import { X } from "lucide-react";

export function ItemPanel({ itemRef, onClose }: ItemPanelProps) {
    return (
        <div className="flex h-full flex-col">
            <div className="work-bar">
                <span className="work-ref">{itemRef}</span>
                {onClose !== undefined && (
                    <Button variant="ghost" size="icon" className="ml-auto size-7" aria-label="Close" onClick={onClose}>
                        <X className="size-4" />
                    </Button>
                )}
            </div>
            <FeatureStub name="Item detail" item="w_jz9t5pmc" />
        </div>
    );
}
