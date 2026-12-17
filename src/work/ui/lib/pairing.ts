/**
 * The outside item of a pairing, for every place that names one: the pairings of an item, a "paired" line of an
 * activity feed, the pairings of the overview that need a look. The server gives the tracker's name and the item's
 * address (`PairingFace`), so no place builds an address by itself.
 */
import type { PairingFace } from "@genesiscz/utils/work/wire";

export type { PairingFace };

/** The words before the outside item in a "paired" line: "paired it with Issue desk 4067". */
export const PAIRED_WORDS = "paired it with";

/** The tracker's own name when the config gives one, else the connector's id; and the key, or the words for none. */
export function pairingWords(pairing: PairingFace): { name: string; key: string } {
    return {
        name: pairing.displayName ?? pairing.connector,
        key: pairing.remoteKey === "" ? "no key yet" : pairing.remoteKey,
    };
}

/**
 * A change names a pairing by its connector and key only. This gives the pairing as the item's own read knows it,
 * with the tracker's name and the address; a pairing that is gone stays as the change names it.
 */
export function knownPairing(named: PairingFace, known: readonly PairingFace[] | undefined): PairingFace {
    return known?.find((one) => one.connector === named.connector && one.remoteKey === named.remoteKey) ?? named;
}

/** Why a pairing is no link, for its tooltip. */
export function noLinkWords(pairing: PairingFace): string {
    return pairing.remoteKey === ""
        ? "No link: the item has no key outside yet."
        : `No link: the config of the connector ${pairing.connector} gives no address (linkTemplate).`;
}
