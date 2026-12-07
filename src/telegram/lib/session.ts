import { withTimeout } from "@genesiscz/utils/async";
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

/** The teardown after a failed connect gets this long; past it the caller goes on and the error it holds is reported. */
const DISCONNECT_DEADLINE_MS = 5_000;

/**
 * Connects and returns whether the session is authorized, or rejects after deadlineMs. GramJS cannot cancel a connect,
 * so a connect that finishes after the deadline is closed right then: no caller holds that client any more.
 */
export async function connectWithDeadline(client: TGClient, deadlineMs = CONNECT_DEADLINE_MS): Promise<boolean> {
    const connecting = client.connect();
    let timedOut = false;

    try {
        return await withTimeout(
            connecting,
            deadlineMs,
            new Error(
                `Telegram did not finish the connect within ${deadlineMs / 1000} s. Check the network; if it repeats, the saved session may be broken: run ${toolCommand("telegram login")}`
            )
        ).catch((err: unknown) => {
            timedOut = true;
            throw err;
        });
    } catch (err) {
        if (timedOut) {
            connecting.then(
                () => disconnectWithDeadline(client),
                () => undefined
            );
        }

        throw err;
    }
}

/** Disconnects within DISCONNECT_DEADLINE_MS. A teardown error or a stall is logged, never thrown. */
export async function disconnectWithDeadline(client: TGClient, deadlineMs = DISCONNECT_DEADLINE_MS): Promise<void> {
    try {
        await withTimeout(
            client.disconnect(),
            deadlineMs,
            new Error(`the disconnect did not finish within ${deadlineMs / 1000} s`)
        );
    } catch (err) {
        logger.debug(`telegram: disconnect after a failure: ${String(err)}`);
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
        await disconnectWithDeadline(client);
        throw err;
    }

    if (!authorized) {
        logger.debug("telegram: the saved session is no longer authorized; disconnecting");
        await disconnectWithDeadline(client);
        throw new TelegramSessionError("expired");
    }

    return client;
}

function meOf(user: Api.User): TelegramConfigDataV2["me"] {
    return {
        firstName: user.firstName || "",
        username: user.username ?? undefined,
        phone: user.phone ?? undefined,
    };
}

/** True when the saved identity and the signed-in user are two different accounts (by phone, else by username). */
function isOtherAccount(saved: TelegramConfigDataV2["me"], user: Api.User): boolean {
    if (!saved) {
        return false;
    }

    if (saved.phone && user.phone) {
        return saved.phone !== user.phone;
    }

    if (saved.username && user.username) {
        return saved.username !== user.username;
    }

    return false;
}

/** A config with no watched chats, for a first sign-in. */
export function buildFreshConfig(input: SignedInSession): TelegramConfigDataV2 {
    return {
        version: 2,
        apiId: input.apiId,
        apiHash: input.apiHash,
        session: input.session,
        me: meOf(input.me),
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
 * Saves a session right after a successful sign-in, so a later cancel keeps the login. The saved identity (me) is the
 * account that signed in. An existing config keeps its contacts, modes and every other key; without one, a config with
 * no contacts is written. accountChanged is true when the sign-in was another account than the saved one: the watched
 * chats then belong to the previous account, and the caller tells the user.
 */
export async function saveSignedInSession(
    toolConfig: TelegramToolConfig,
    input: SignedInSession
): Promise<{ accountChanged: boolean }> {
    const existing = await toolConfig.load();

    if (!existing) {
        await toolConfig.save(buildFreshConfig(input));
        logger.info("telegram: signed in; wrote a new config.json with no watched chats");
        return { accountChanged: false };
    }

    const accountChanged = isOtherAccount(existing.me, input.me);
    await toolConfig.save({
        ...existing,
        apiId: input.apiId,
        apiHash: input.apiHash,
        session: input.session,
        me: meOf(input.me),
    });
    logger.info(
        `telegram: signed in; saved the session and the signed-in identity into config.json${accountChanged ? " (another account than before)" : ""}`
    );
    return { accountChanged };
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
