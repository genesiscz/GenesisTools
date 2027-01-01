/** What can be added to a clip by hand. Alone here: the protocol of the service reads it, and `item-make` reads the protocol on a long way. */
export const ADDED_KINDS = ["text", "zoom", "redaction", "shape", "layer", "voiceover"] as const;
export type AddedKind = (typeof ADDED_KINDS)[number];
