import type { DeviceStore } from "@genesiscz/utils/device-pairing/device-store";
import { logger } from "@genesiscz/utils/logger";
import type { PersonId } from "@genesiscz/utils/work/people/types";
import { z } from "zod";
import { authRefuse, type IdentityConfig, type IdentityProvider, isPersonId, readAuthBody, stepOf } from "../types";

const log = logger.child({ component: "work:identity:invite" });

const redeemSchema = z.object({
    code: z.string().min(4).max(32),
    deviceName: z.string().trim().min(1).max(80),
    keep: z.enum(["cookie", "token"]).default("cookie"),
});

export interface InviteProvider extends IdentityProvider {
    readonly id: "invite";
    /** A one-time code bound to a person: an invite, or one more device of yourself. Never part of a method reply. */
    codeFor(person: PersonId): { code: string; expiresTs: string };
}

/**
 * Proves the person a code was bound to (`POST /api/work/auth/invite/redeem { code, deviceName, keep }`).
 * The code is a pairing code of the device store with the person as its subject; the device the trade makes is
 * revoked at once, because the people entry issues the session device itself after the link rule.
 */
export function inviteProvider(config: IdentityConfig["invite"], deps: { devices: DeviceStore }): InviteProvider {
    return {
        id: "invite",
        face: { kind: "code", label: "Invite code" },

        codeFor(person) {
            const made = deps.devices.createPairingCode({ ttlMs: config.ttlMinutes * 60_000, subject: person });
            return { code: made.code, expiresTs: made.expiresAt };
        },

        async handle(request, url) {
            const step = stepOf(url, "invite");

            if (step === null) {
                return null;
            }

            if (step !== "redeem") {
                return authRefuse(404, "NOT_FOUND", `The invite provider has no step "${step}".`);
            }

            const body = await readAuthBody(request, redeemSchema);

            if (body instanceof Response) {
                return body;
            }

            const paired = await deps.devices.pair(body.code, body.deviceName);

            if (paired === null) {
                return authRefuse(401, "BAD_CODE", "The code is wrong, used or expired.");
            }

            await deps.devices.revoke(paired.deviceId);

            if (paired.subject === undefined || !isPersonId(paired.subject)) {
                log.warn({ deviceId: paired.deviceId }, "an invite code carried no person");
                return authRefuse(401, "BAD_CODE", "The code is not bound to a person.");
            }

            return { provider: "invite", subject: paired.subject, label: body.deviceName, person: paired.subject };
        },
    };
}
