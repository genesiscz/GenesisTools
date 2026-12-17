import { BackendLink } from "@app/work/ui/components/BackendLink";
import { noLinkWords, PAIRED_WORDS, type PairingFace, pairingWords } from "@app/work/ui/lib/pairing";
import { cn } from "@genesiscz/utils/ui/lib/utils";
import { Tooltip } from "@ui/vitrinka/atoms/tooltip";
import { ExternalLink } from "lucide-react";

/**
 * The outside item of a pairing: the tracker's name and the item's key, as one link to the item in the tracker. Give
 * it the pairing as the server sent it (a row of an item's pairings, or the `pairing` of a "paired" change). The
 * address is the server's `url`, so this is the one place that draws it, and every place that names an outside item
 * uses this. Without an address it is text, and its tooltip says what is missing.
 */
export function PairingLink({ pairing, className }: { pairing: PairingFace; className?: string }) {
    const { name, key } = pairingWords(pairing);

    if (pairing.url === undefined) {
        return (
            <Tooltip label={noLinkWords(pairing)}>
                <span className={className} data-pairing-link="off">
                    {name} <span className="work-ref">{key}</span>
                </span>
            </Tooltip>
        );
    }

    // Plain inline text, so a line that cuts its words with "…" cuts this link letter by letter and never as a whole.
    return (
        <BackendLink target={pairing.url} className={cn("underline-offset-2 hover:underline", className)}>
            {name} <span className="font-mono text-[0.75rem] tabular-nums text-[var(--primary)]">{key}</span>{" "}
            <ExternalLink className="inline size-3 align-[-0.0625rem] text-muted-foreground" aria-hidden="true" />
        </BackendLink>
    );
}

/** The words of a "paired" change with its outside item as a link: "paired it with Issue desk 4067". */
export function PairedWords({ pairing }: { pairing: PairingFace }) {
    return (
        <>
            {PAIRED_WORDS} <PairingLink pairing={pairing} />
        </>
    );
}
