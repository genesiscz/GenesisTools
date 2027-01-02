import { readFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import type { AccountEntry } from "../../config/schema";
import type { LearnedVoice, VoiceLearner } from "../../voices/types";
import { resolveCredential } from "../credentials";
import { zyphraPlugin } from "../plugins/zyphra";
import {
    holdingAccount,
    learningAccount,
    logRefusal,
    noServiceAccount,
    serviceAccounts,
    voiceMayBeThere,
} from "../voice-service";
import { ZONOS3_SMALL_MODEL, ZYPHRA_PROVIDER_ID, ZyphraClient } from "./ZyphraClient";

const SITE = "zyphra.com";
const TITLE = "ZONOS3-Small";
/** The accounts have the name of the company, and a person looks for it there. */
const COMPANY = "Zyphra";
const WAY = "zyphra";
const DELETE_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;

const madeSchema = z.object({ voice_id: z.string().min(1) });

type Site = Pick<ZyphraClient, "fetch">;

export interface ZyphraLearnerDeps {
    accounts(): Promise<readonly AccountEntry[]>;
    site(account: AccountEntry): Promise<Site>;
}

const live: ZyphraLearnerDeps = {
    accounts: () => serviceAccounts(ZYPHRA_PROVIDER_ID),
    site: async (account) => new ZyphraClient((await resolveCredential(account, zyphraPlugin.credential)).apiKey),
};

/** The status of a taken name is not published, so the words of the answer count too. */
const isNameTaken = (status: number, said: string): boolean =>
    status === 409 || (status < 500 && /name/i.test(said) && /already|taken|exists|unique|duplicate/i.test(said));

function uploadRefused({ status, said, name }: { status: number; said: string; name: string }): Error {
    // A gateway that gave up says nothing about what the site behind it did.
    if (status >= 500) {
        return voiceMayBeThere({ what: `${SITE} failed while it learned (${status}).`, name });
    }

    if (isNameTaken(status, said)) {
        return new Error(
            `A voice with the name "${name}" is at ${SITE} already. Use another name, or delete the old one on its site.`
        );
    }

    if (status === 401 || status === 403) {
        return new Error(`${SITE} does not take the key of this account (${status}). No voice was made.`);
    }

    if (status === 429) {
        return new Error(
            `${SITE} takes no more requests from this account for now (429). No voice was made. Try again later.`
        );
    }

    return new Error(`${SITE} did not make this voice (${status}).`);
}

export function createZyphraLearner(given: Partial<ZyphraLearnerDeps> = {}): VoiceLearner {
    const deps = { ...live, ...given };

    return {
        provider: ZYPHRA_PROVIDER_ID,
        title: TITLE,
        ways: [{ id: WAY, title: "Learned by the service" }],
        sendsTo: SITE,
        limits: { min: 10, max: 120, best: "30 s to 2 minutes" },

        async needs() {
            const ready = (await deps.accounts()).length > 0;
            const why = ready ? null : noServiceAccount(COMPANY);
            return { missing: null, costs: "money", ready, blocked: !ready, why };
        },

        async account() {
            const { id, name } = learningAccount(await deps.accounts(), COMPANY);
            return { id, name };
        },

        async learn({ recording, name, accountId, signal, progress }) {
            const account = learningAccount(await deps.accounts(), COMPANY, accountId);
            const site = await deps.site(account);
            const form = new FormData();
            form.append("name", name);
            form.append("audio", new Blob([readFileSync(recording)], { type: "audio/wav" }), "voice.wav");
            signal?.throwIfAborted();
            progress?.(null, `Sending the recording to ${SITE}`);

            // Without the signal of the caller, and once: a request that is cut off may have made the voice already.
            const response = await site
                .fetch("/audio/cloned-voices", {
                    method: "POST",
                    body: form,
                    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
                })
                .catch((cause: unknown) => {
                    throw voiceMayBeThere({ what: `The answer of ${SITE} was lost.`, name, cause });
                });

            if (!response.ok) {
                const said = await logRefusal(response, ZYPHRA_PROVIDER_ID, "no voice was made");
                throw uploadRefused({ status: response.status, said, name });
            }

            const answer = await response.text().catch((cause: unknown) => {
                throw voiceMayBeThere({ what: `The answer of ${SITE} was lost.`, name, cause });
            });
            let made: z.infer<typeof madeSchema>;

            try {
                made = madeSchema.parse(SafeJSON.parse(answer, { strict: true }));
            } catch (cause) {
                logger.warn({ said: answer.slice(0, 500) }, "[zyphra] the answer about a new voice has another form");
                throw voiceMayBeThere({ what: `The answer of ${SITE} could not be read.`, name, cause });
            }

            return {
                model: ZONOS3_SMALL_MODEL,
                way: WAY,
                files: [],
                held: { accountId: account.id, voiceId: made.voice_id },
            };
        },

        async forget(voice: LearnedVoice) {
            const { held } = voice;

            if (!held) {
                return;
            }

            const site = await deps.site(holdingAccount({ accounts: await deps.accounts(), voice, title: COMPANY }));
            const response = await site.fetch(`/audio/cloned-voices/${encodeURIComponent(held.voiceId)}`, {
                method: "DELETE",
                signal: AbortSignal.timeout(DELETE_TIMEOUT_MS),
            });

            if (response.ok) {
                return;
            }

            const said = await logRefusal(response, ZYPHRA_PROVIDER_ID, "a deletion was refused");

            // A voice that is gone there is what was asked for.
            if (response.status === 404 || /voice_not_found/.test(said)) {
                return;
            }

            throw new Error(`${SITE} did not delete this voice (${response.status}). It is still there. Try it again.`);
        },
    };
}

export const zyphraLearner = createZyphraLearner();
