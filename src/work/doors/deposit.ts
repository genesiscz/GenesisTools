/**
 * One secret into the vault of this machine, behind a slot (ADR 0086). The secret is never a method parameter, a flag
 * or a log field: a slot names where it goes, and the secret travels beside it. A new kind of slot is one row in
 * `DEPOSITS` and one in `SLOT_NEEDS`.
 */
import { failReply, okReply, type Reply } from "@genesiscz/utils/output/reply";
import type { SecretSlot } from "@genesiscz/utils/work/door";
import { saveApiDoor } from "../lib/connector-setup";

export type DepositReply = Reply<{ slot: SecretSlot["kind"]; saved: boolean }>;

const DEPOSITS: {
    [K in SecretSlot["kind"]]: (slot: Extract<SecretSlot, { kind: K }>, secret: string) => Promise<DepositReply>;
} = {
    "connector-api-token": async (slot, secret) => {
        const saved = await saveApiDoor({
            connector: slot.connector,
            project: slot.project,
            baseUrl: slot.baseUrl,
            token: secret,
            use: slot.use === true,
        });

        if (!saved.ok) {
            return failReply("deposit", saved.diagnostics, saved.next);
        }

        return okReply("deposit", { slot: slot.kind, saved: saved.data.tokenSaved });
    },
};

/**
 * Saves one secret on this machine. An empty secret keeps the saved one (saved: false), and with none saved it is
 * refused NO_TOKEN. A repeat of the same secret changes nothing. The gate (`SLOT_NEEDS`) is the door's.
 */
export function depositHere(slot: SecretSlot, secret: string): Promise<DepositReply> {
    return DEPOSITS[slot.kind](slot, secret);
}
