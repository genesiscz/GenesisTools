import { SafeJSON } from "@genesiscz/utils/json";
import { type SecretStore, secrets } from "@genesiscz/utils/security";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { z } from "zod";
import { clipsDir } from "../paths";
import { PublisherError, type PublisherHttp } from "./http";
import type { AppCredentials, Platform, Publisher, Tokens } from "./types";

/** Tests pass one in memory. */
export type PublisherVault = Pick<SecretStore, "get" | "set" | "delete">;

export const openVault = (): Promise<PublisherVault> => secrets();

const appSchema = z.record(z.string(), z.string());
const tokensSchema = z.object({
    accessToken: z.string().min(1),
    refreshToken: z.string().optional(),
    expiresAt: z.number().nullable(),
    refreshExpiresAt: z.number().nullable().optional(),
});

/** A token this close to its end is renewed first, so it does not end in the middle of an upload. */
const RENEW_BEFORE_MS = 5 * 60_000;
/** Longer than one refresh call takes. */
const LOCK_WAIT_MS = 90_000;

export interface AccountPlace {
    publisher: string;
    channelId: string;
    platform: Platform;
}

const appPath = (publisher: string) => `clips/${publisher}/app`;
const tokenPath = (place: AccountPlace) => `clips/${place.publisher}/${place.channelId}/${place.platform}`;
const uploadPath = (place: AccountPlace, clipId: string) => `${tokenPath(place)}/${clipId}`;

export interface UploadSecret {
    /** What the site calls the upload. */
    id: string;
    secret: string;
}

export async function readApp(vault: PublisherVault, publisher: string): Promise<AppCredentials | null> {
    const text = await vault.get(appPath(publisher));
    return text ? appSchema.parse(SafeJSON.parse(text, { strict: true })) : null;
}

export async function saveApp(vault: PublisherVault, publisher: string, app: AppCredentials): Promise<void> {
    await vault.set(appPath(publisher), SafeJSON.stringify(app));
}

export async function readTokens(vault: PublisherVault, place: AccountPlace): Promise<Tokens | null> {
    const text = await vault.get(tokenPath(place));
    return text ? tokensSchema.parse(SafeJSON.parse(text, { strict: true })) : null;
}

export async function saveTokens(vault: PublisherVault, place: AccountPlace, tokens: Tokens): Promise<void> {
    await vault.set(tokenPath(place), SafeJSON.stringify(tokens));
}

export async function forgetTokens(vault: PublisherVault, place: AccountPlace): Promise<void> {
    await vault.delete(tokenPath(place));
}

/** The address of an upload, saved with the id that it belongs to: a kill between two writes must not mix two uploads. */
export const uploadSecrets = {
    read: async (vault: PublisherVault, place: AccountPlace, clipId: string, id: string): Promise<string | null> => {
        const saved = (await vault.get(uploadPath(place, clipId))) ?? null;
        const at = saved?.indexOf(" ") ?? -1;
        return saved === null || at < 0 ? saved : saved.slice(0, at) === id ? saved.slice(at + 1) : null;
    },
    save: async (vault: PublisherVault, place: AccountPlace, clipId: string, { id, secret }: UploadSecret) => {
        await vault.set(uploadPath(place, clipId), `${id} ${secret}`);
    },
    drop: async (vault: PublisherVault, place: AccountPlace, clipId: string) => {
        await vault.delete(uploadPath(place, clipId));
    },
};

/**
 * A valid access token. The refresh token of TikTok works once, so the renewal happens under a lock, and a caller that
 * waited reads the new one instead of spending the old one again.
 */
export async function freshToken({
    vault,
    publisher,
    place,
    http,
    now,
    refused,
}: {
    vault: PublisherVault;
    publisher: Publisher;
    place: AccountPlace;
    http: PublisherHttp;
    now: () => number;
    /** The token that the site refused just now. */
    refused?: string;
}): Promise<string> {
    const reconnect = () =>
        new PublisherError(
            `The login of ${publisher.title} for the channel ${place.channelId} has ended. Connect it again.`,
            "reconnect",
            "login-ended"
        );
    const usable = (tokens: Tokens) =>
        tokens.accessToken !== refused && (tokens.expiresAt === null || tokens.expiresAt - now() > RENEW_BEFORE_MS);
    const saved = await readTokens(vault, place);

    if (!saved) {
        throw reconnect();
    }

    if (usable(saved)) {
        return saved.accessToken;
    }

    const { refresh } = publisher;

    if (!refresh) {
        const alive = saved.accessToken !== refused && saved.expiresAt !== null && saved.expiresAt > now();

        if (alive) {
            return saved.accessToken;
        }

        throw reconnect();
    }

    return withFileLock(
        clipsDir("locks", `${place.publisher}-${place.channelId}-${place.platform}.lock`),
        async () => {
            const current = await readTokens(vault, place);

            if (current && usable(current)) {
                return current.accessToken;
            }

            const app = await readApp(vault, publisher.id);

            if (!current?.refreshToken || !app) {
                throw reconnect();
            }

            const next = await refresh({ app, tokens: current, http, now: now() });
            await saveTokens(vault, place, next);
            return next.accessToken;
        },
        LOCK_WAIT_MS
    );
}
