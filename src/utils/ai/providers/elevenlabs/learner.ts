import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { runVideoCommand } from "@genesiscz/utils/video/process";
import { z } from "zod";
import { AiConfigStore } from "../../config/AiConfigStore";
import type { AccountEntry } from "../../config/schema";
import type { LearnedVoice, VoiceLearner } from "../../voices/types";
import { resolveCredential } from "../credentials";
import { elevenLabsPlugin } from "../plugins/elevenlabs";
import { ELEVENLABS_PROVIDER_ID, ElevenLabsClient } from "./ElevenLabsClient";

const SITE = "elevenlabs.io";
const TITLE = "ElevenLabs";
/** The media row that speaks with a learned voice. */
const SPEAKS_WITH = "eleven_v4";
const WAY = "instant";
const READ_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 180_000;

const planSchema = z.object({
    can_use_instant_voice_cloning: z.boolean(),
    voice_slots_used: z.number(),
    voice_limit: z.number(),
});
const madeSchema = z.object({ voice_id: z.string().min(1), requires_verification: z.boolean().default(false) });

type Site = Pick<ElevenLabsClient, "fetch">;

export interface ElevenLabsLearnerDeps {
    accounts(): Promise<readonly AccountEntry[]>;
    site(account: AccountEntry): Promise<Site>;
    /** The site takes a WAV badly and asks for this format. */
    mp3(recording: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>>;
}

async function mp3Of(recording: string, signal?: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
    const out = join(dirname(recording), "voice.mp3");

    try {
        await runVideoCommand({
            command: ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", recording, "-b:a", "192k", out],
            timeoutMs: 60_000,
            signal,
        });
    } catch (error) {
        signal?.throwIfAborted();
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(`The recording cannot be made smaller for ${TITLE}: ${why.trim().slice(-300)}`, {
            cause: error,
        });
    }

    return new Uint8Array(readFileSync(out));
}

const live: ElevenLabsLearnerDeps = {
    accounts: async () =>
        (await AiConfigStore.readOnly()).accounts({ provider: ELEVENLABS_PROVIDER_ID, enabled: true }),
    site: async (account) =>
        new ElevenLabsClient((await resolveCredential(account, elevenLabsPlugin.credential)).apiKey),
    mp3: mp3Of,
};

/** Logs what the site said and gives it back. A person reads our own sentence. */
async function refusal(response: Response, what: string): Promise<string> {
    const said = (await response.text().catch(() => "")).slice(0, 500);
    logger.warn({ status: response.status, said }, `[elevenlabs] ${what}`);
    return said;
}

async function readPlan(site: Site): Promise<z.infer<typeof planSchema>> {
    const response = await site.fetch("/v1/user/subscription", { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });

    if (!response.ok) {
        await refusal(response, "the plan is not readable");
        throw new Error(
            response.status === 401
                ? `${TITLE} does not take the key of this account, or the key may not read the plan.`
                : `${TITLE} did not say what the plan of this account may do (${response.status}). Nothing was sent.`
        );
    }

    return planSchema.parse(SafeJSON.parse(await response.text(), { strict: true }));
}

export function createElevenLabsLearner(given: Partial<ElevenLabsLearnerDeps> = {}): VoiceLearner {
    const deps = { ...live, ...given };
    const firstAccount = async () => (await deps.accounts())[0];

    const end = async (site: Site, voiceId: string): Promise<void> => {
        const response = await site.fetch(`/v1/voices/${encodeURIComponent(voiceId)}`, {
            method: "DELETE",
            signal: AbortSignal.timeout(READ_TIMEOUT_MS),
        });

        if (response.ok) {
            return;
        }

        const said = await refusal(response, "a deletion was refused");

        // A voice that is gone there is what was asked for.
        if (response.status === 404 || /voice_(not_found|does_not_exist)/.test(said)) {
            return;
        }

        throw new Error(`${TITLE} did not delete this voice (${response.status}). It is still there. Try it again.`);
    };

    return {
        provider: ELEVENLABS_PROVIDER_ID,
        title: TITLE,
        ways: [{ id: WAY, title: "Learned by the service" }],
        sendsTo: SITE,
        limits: { min: 10, max: 120, best: "1 to 2 minutes" },

        // Whether the plan may do it is known only at the site, so `learn` asks there before it sends anything.
        async needs() {
            const ready = (await firstAccount()) !== undefined;
            const why = ready ? null : `There is no ${TITLE} account in the AI accounts of this Mac.`;
            return { missing: null, costs: "plan", ready, blocked: !ready, why };
        },

        async learn({ recording, name, language, signal, progress }) {
            const account = await firstAccount();

            if (!account) {
                throw new Error(`There is no ${TITLE} account in the AI accounts of this Mac.`);
            }

            const site = await deps.site(account);
            progress?.(null, `Asking ${TITLE} what the plan may do`);
            const plan = await readPlan(site);

            if (!plan.can_use_instant_voice_cloning) {
                throw new Error(`The ${TITLE} plan of this account cannot learn a voice. Nothing was sent.`);
            }

            if (plan.voice_slots_used >= plan.voice_limit) {
                throw new Error(
                    `All ${plan.voice_limit} places for voices of this ${TITLE} account are used. Delete one there first. Nothing was sent.`
                );
            }

            const form = new FormData();
            form.append("name", name);
            form.append("labels", SafeJSON.stringify({ language }));
            form.append("files[]", new Blob([await deps.mp3(recording, signal)], { type: "audio/mpeg" }), "voice.mp3");
            signal?.throwIfAborted();
            progress?.(null, `Sending the recording to ${SITE}`);

            const maybeThere = (what: string, cause?: unknown) =>
                new Error(`${what} The voice "${name}" may be there already: look on its site before you try again.`, {
                    cause,
                });

            // Without the signal of the caller, and once: a request that is cut off may have made the voice already. A stop
            // takes effect after the answer, when there is an id to delete.
            const response = await site
                .fetch("/v1/voices/add", { method: "POST", body: form, signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS) })
                .catch((error: unknown) => {
                    throw maybeThere(`The answer of ${TITLE} was lost.`, error);
                });

            if (!response.ok) {
                await refusal(response, "no voice was made");

                // A gateway that gave up says nothing about what the site behind it did.
                if (response.status >= 500) {
                    throw maybeThere(`${TITLE} failed while it learned (${response.status}).`);
                }

                throw new Error(`${TITLE} did not make this voice (${response.status}).`);
            }

            const answer = await response.text();
            let made: z.infer<typeof madeSchema>;

            try {
                made = madeSchema.parse(SafeJSON.parse(answer, { strict: true }));
            } catch (error) {
                logger.warn(
                    { said: answer.slice(0, 500) },
                    "[elevenlabs] the answer about a new voice has another form"
                );
                throw maybeThere(`The answer of ${TITLE} could not be read.`, error);
            }

            if (made.requires_verification) {
                const wants = `${TITLE} wants a proof that this voice may be used, and that is possible only on its site.`;
                await end(site, made.voice_id).catch((error: unknown) => {
                    throw new Error(
                        `${wants} The new voice could not be deleted there. Delete "${name}" on its site.`,
                        {
                            cause: error,
                        }
                    );
                });
                throw new Error(`${wants} The new voice was deleted there again.`);
            }

            return {
                model: SPEAKS_WITH,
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

            const account = (await deps.accounts()).find(({ id }) => id === held.accountId);

            if (!account) {
                throw new Error(
                    `The ${TITLE} account that holds this voice is not on this Mac any more. Delete "${voice.name}" on its site.`
                );
            }

            await end(await deps.site(account), held.voiceId);
        },
    };
}

export const elevenLabsLearner = createElevenLabsLearner();
