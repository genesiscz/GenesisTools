import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { logger } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";
import type { Api } from "telegram";
import type { TelegramToolConfig } from "./TelegramToolConfig";
import { TGClient } from "./TGClient";
import type { TelegramConfigDataV2 } from "./types";
import { DEFAULT_MODE_CONFIG, DEFAULT_STYLE_PROFILE, DEFAULT_WATCH_CONFIG } from "./types";

export type TelegramSessionFailure = "not-configured" | "expired";

export class TelegramSessionError extends Error {
    readonly reason: TelegramSessionFailure;

    constructor(reason: TelegramSessionFailure) {
        super(
            reason === "expired"
                ? `Session expired. Run: ${toolCommand("telegram login")}`
                : `Not configured. Run: ${toolCommand("telegram configure")}`
        );
        this.name = "TelegramSessionError";
        this.reason = reason;
    }
}

export interface SignedInSession {
    apiId: number;
    apiHash: string;
    session: string;
    me: Api.User;
}

/** A normal connect takes about 7 s; an auth key the server does not know makes GramJS wait and reconnect forever. */
const CONNECT_DEADLINE_MS = 30_000;

async function connectWithDeadline(client: TGClient): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
            reject(
                new Error(
                    `Telegram did not finish the connect within ${CONNECT_DEADLINE_MS / 1000} s. Check the network; if it repeats, the saved session may be broken: run ${toolCommand("telegram login")}`
                )
            );
        }, CONNECT_DEADLINE_MS);
    });

    try {
        return await Promise.race([client.connect(), deadline]);
    } finally {
        clearTimeout(timer);
    }
}

async function disconnectAfterFailure(client: TGClient): Promise<void> {
    try {
        await client.disconnect();
    } catch (err) {
        logger.debug(`telegram: disconnect after a failed connect threw: ${String(err)}`);
    }
}

/**
 * Connects; on a missing or expired session it disconnects the client and throws TelegramSessionError.
 * A connect that does not finish within CONNECT_DEADLINE_MS disconnects and throws a plain Error.
 */
export async function openClient(config: TelegramToolConfig): Promise<TGClient> {
    if (!config.hasValidSession()) {
        logger.debug("telegram: no saved session in config.json");
        throw new TelegramSessionError("not-configured");
    }

    const client = TGClient.fromConfig(config, { gramLogsToStderr: true });
    let authorized: boolean;

    try {
        authorized = await connectWithDeadline(client);
    } catch (err) {
        await disconnectAfterFailure(client);
        throw err;
    }

    if (!authorized) {
        logger.debug("telegram: the saved session is no longer authorized; disconnecting");
        await disconnectAfterFailure(client);
        throw new TelegramSessionError("expired");
    }

    return client;
}

/** A config with no watched chats, for a first sign-in. */
export function buildFreshConfig(input: SignedInSession): TelegramConfigDataV2 {
    return {
        version: 2,
        apiId: input.apiId,
        apiHash: input.apiHash,
        session: input.session,
        me: {
            firstName: input.me.firstName || "",
            username: input.me.username ?? undefined,
            phone: input.me.phone ?? undefined,
        },
        contacts: [],
        globalDefaults: {
            modes: { ...DEFAULT_MODE_CONFIG },
            watch: { ...DEFAULT_WATCH_CONFIG },
            styleProfile: { ...DEFAULT_STYLE_PROFILE },
        },
        configuredAt: new Date().toISOString(),
    };
}

/**
 * Saves a session right after a successful sign-in, so a later cancel keeps the login.
 * An existing config keeps its contacts, modes and every other key; without one, a config with no contacts is written.
 */
export async function saveSignedInSession(toolConfig: TelegramToolConfig, input: SignedInSession): Promise<void> {
    const existing = await toolConfig.load();

    if (!existing) {
        await toolConfig.save(buildFreshConfig(input));
        logger.info("telegram: signed in; wrote a new config.json with no watched chats");
        return;
    }

    if (existing.apiId === input.apiId && existing.apiHash === input.apiHash) {
        await toolConfig.updateSession(input.session);
        logger.info("telegram: signed in; saved the new session into config.json");
        return;
    }

    await toolConfig.save({ ...existing, apiId: input.apiId, apiHash: input.apiHash, session: input.session });
    logger.info("telegram: signed in with other API credentials; saved them and the session into config.json");
}

export async function runAuthFlow(client: TGClient): Promise<boolean> {
    p.note(
        "You'll enter your phone number and a verification code.\nThis connects as YOUR user account (not a bot).",
        "Telegram Authentication"
    );

    try {
        await client.startWithAuth({
            phoneNumber: async () => {
                const phone = await p.text({
                    message: "Phone number (with country code):",
                    placeholder: "+420123456789",
                    cancel: "back",
                });

                if (p.isCancel(phone)) {
                    throw new Error("Cancelled");
                }

                return phone as string;
            },
            phoneCode: async () => {
                const code = await p.text({
                    message: "Verification code (check Telegram):",
                    placeholder: "12345",
                    cancel: "back",
                });

                if (p.isCancel(code)) {
                    throw new Error("Cancelled");
                }

                return code as string;
            },
            password: async () => {
                const pass = await p.password({
                    message: "2FA password (if enabled):",
                    cancel: "back",
                });

                if (p.isCancel(pass)) {
                    throw new Error("Cancelled");
                }

                return pass as string;
            },
        });

        p.log.success("Authenticated successfully!");
        return true;
    } catch (err) {
        p.log.error(`Authentication failed: ${err}`);
        return false;
    }
}
