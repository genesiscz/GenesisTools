import { startCallbackListener } from "@genesiscz/utils/ai/oauth/callback-server";
import { randomBase64Url } from "@genesiscz/utils/ai/oauth/pkce";
import { PublisherError } from "./http";
import type { ConnectInput } from "./types";

const WAIT_MS = 10 * 60_000;

/** Opens the site's login page and waits until the browser comes back to this Mac with a code. */
export async function browserLogin({
    input,
    title,
    redirectUrl,
    port,
    authorizeUrl,
}: {
    input: Pick<ConnectInput, "host" | "signal" | "say">;
    title: string;
    /** The registered address. A `*` as its port takes any free one. */
    redirectUrl: string;
    /** Tests pass 0. */
    port?: number;
    authorizeUrl: (login: { redirectUri: string; state: string }) => string;
}): Promise<{ code: string; redirectUri: string }> {
    const anyPort = redirectUrl.includes(":*/");
    const state = randomBase64Url(32);
    const listener = await startCallbackListener({
        redirectUri: redirectUrl.replace(":*/", ":0/"),
        port: anyPort ? 0 : port,
        timeoutMs: WAIT_MS,
        verifyState: (value) => (value === state ? undefined : "state mismatch"),
        brand: { app: "GenesisTools", product: "clips" },
    });

    if (!listener) {
        throw new PublisherError(`Could not wait on ${redirectUrl}: another login uses that port`, "stop", "port");
    }

    const stop = () => void listener.close();
    input.signal.addEventListener("abort", stop, { once: true });

    try {
        input.signal.throwIfAborted();
        // A test passes port 0, and then the address names the port that was taken.
        const ownPort = anyPort || port === 0;
        const redirectUri = ownPort ? redirectUrl.replace(/:(\*|\d+)\//, `:${listener.port}/`) : redirectUrl;
        input.say(`Sign in to ${title} in the browser. This waits up to 10 minutes.`);
        await input.host.openUrl(authorizeUrl({ redirectUri, state }));
        const answer = await listener.callback;
        input.signal.throwIfAborted();

        if (!answer) {
            throw new PublisherError(`No answer from ${title} within 10 minutes`, "stop", "login-timeout");
        }

        if ("error" in answer) {
            throw new PublisherError(`${title} refused the login: ${answer.error}`, "stop", "login-refused");
        }

        return { code: answer.code, redirectUri };
    } finally {
        input.signal.removeEventListener("abort", stop);
        await listener.close();
    }
}
