/**
 * The join screen of a hosted store (P15): a person who is not signed in meets it instead of the shell. It draws one
 * part for each way to sign in that the server names in healthz, by the kind of its face: a code is a form, a
 * ceremony is a button, a redirect is a link. A new provider of a known kind needs no change here. After a join by
 * code it offers a passkey one time; a person may skip it.
 */
import { refusalWords } from "@app/work/ui/components/Failure";
import { CONTROL_CLASS } from "@app/work/ui/features/settings/parts";
import { type Connection, workClient } from "@app/work/ui/lib/connection";
import { SafeJSON } from "@genesiscz/utils/json";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { WORK_SURFACE_HEADER } from "@genesiscz/utils/work/remote/client";
import { refusalSchema, WORK_API_PREFIX, WORK_ROUTES } from "@genesiscz/utils/work/remote/routes";
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { type FormEvent, type ReactNode, useId, useState } from "react";

type Way = Connection["identity"][number];

/** A request of the auth routes that the client of the wire has no member for (mine, its removals, ceremony steps). */
export async function authRequest(verb: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<Response> {
    const client = await workClient();
    return fetch(`${client.base}${path}`, {
        method: verb,
        headers: {
            [WORK_SURFACE_HEADER]: "web",
            ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : SafeJSON.stringify(body, { strict: true }),
        credentials: client.base === "" ? "same-origin" : "include",
        signal: AbortSignal.timeout(30_000),
    });
}

/** The server's own words of a refused auth request, else its status. */
export async function refusalOf(response: Response): Promise<Error> {
    const text = await response.text();

    try {
        const body = refusalSchema.safeParse(SafeJSON.parse(text, { strict: true }));

        if (body.success && body.data.message !== undefined) {
            return new Error(body.data.message);
        }
    } catch {
        // A body that is not JSON: the status says enough.
    }

    return new Error(`The server answered ${response.status}.`);
}

/**
 * One step of a provider's routes. The step may have two parts ("register/options"): each part is encoded on its own,
 * because `WORK_ROUTES.auth.path` encodes the step whole and its slash would reach the server as %2F.
 */
export async function authStep<T>(provider: string, step: string, body: unknown): Promise<T> {
    const path = `${WORK_API_PREFIX}/auth/${[provider, ...step.split("/")].map(encodeURIComponent).join("/")}`;
    const response = await authRequest("POST", path, body);

    if (!response.ok) {
        throw await refusalOf(response);
    }

    return SafeJSON.parse(await response.text(), { strict: true });
}

/** The words of a provider the client knows; another one shows its id. */
const PROVIDER_LABEL: Record<string, string> = { invite: "Invite code", passkey: "Passkey" };

export function providerLabel(id: string): string {
    return PROVIDER_LABEL[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}

/** A name for this browser in the list of devices: "Chrome on macOS". The person can change it before the join. */
export function deviceNameGuess(): string {
    const agent = typeof navigator === "undefined" ? "" : navigator.userAgent;
    const browser = /Edg\//.test(agent)
        ? "Edge"
        : /Firefox\//.test(agent)
          ? "Firefox"
          : /Chrome\//.test(agent)
            ? "Chrome"
            : /Safari\//.test(agent)
              ? "Safari"
              : "Browser";
    const system = /iPhone|iPad/.test(agent)
        ? "iOS"
        : /Android/.test(agent)
          ? "Android"
          : /Mac OS X/.test(agent)
            ? "macOS"
            : /Windows/.test(agent)
              ? "Windows"
              : /Linux/.test(agent)
                ? "Linux"
                : "";
    return system === "" ? browser : `${browser} on ${system}`;
}

/** True when the server signs in with passkeys and this browser can make one. */
export function passkeysHere(connection: Pick<Connection, "identity">): boolean {
    return connection.identity.some((way) => way.id === "passkey") && browserSupportsWebAuthn();
}

/**
 * Adds a passkey to the signed-in person: the server's options, the browser's ceremony, the server's check. The
 * label names this browser, so the list of passkeys tells them apart.
 */
export async function addPasskey(): Promise<void> {
    const options = await authStep<Parameters<typeof startRegistration>[0]["optionsJSON"]>(
        "passkey",
        "register/options",
        {}
    );
    const response = await startRegistration({ optionsJSON: options });
    await authStep("passkey", "register/verify", { response, label: `Passkey on ${deviceNameGuess()}` });
}

/** Words for a failed ceremony: a person who closed the browser's dialog gets no alarm. */
function ceremonyWords(error: unknown): string {
    if (error instanceof Error && error.name === "NotAllowedError") {
        return "The passkey dialog was closed before it finished.";
    }

    return refusalWords(error);
}

interface JoinScreenProps {
    connection: Connection;
    /** The person is signed in: the shell may draw. */
    onJoined: () => void;
}

export function JoinScreen({ connection, onJoined }: JoinScreenProps) {
    const [joined, setJoined] = useState<{ name: string } | null>(null);

    if (joined !== null) {
        return <PasskeyOffer name={joined.name} onDone={onJoined} />;
    }

    const ways = connection.identity;

    return (
        <JoinFrame
            title="Sign in to this work store"
            lead="This store is shared by its people. Join with the code an admin gave you, or sign in with a passkey you added before."
        >
            {ways.length === 0 && (
                <p className="text-sm text-muted-foreground" role="status">
                    This server names no way to sign in. Ask its admin to turn one on.
                </p>
            )}
            {ways.map((way, at) => (
                <div key={way.id} className="flex flex-col gap-3">
                    {at > 0 && <Divider />}
                    <WayPart
                        way={way}
                        connection={connection}
                        onSignedIn={onJoined}
                        onJoinedByCode={(name) => (passkeysHere(connection) ? setJoined({ name }) : onJoined())}
                    />
                </div>
            ))}
        </JoinFrame>
    );
}

function WayPart(props: {
    way: Way;
    connection: Connection;
    onSignedIn: () => void;
    onJoinedByCode: (name: string) => void;
}) {
    const { way, connection } = props;

    switch (way.face) {
        case "code":
            return <CodeForm way={way} connection={connection} onJoined={props.onJoinedByCode} />;
        case "ceremony":
            return <CeremonyButton way={way} onSignedIn={props.onSignedIn} />;
        case "redirect":
            return (
                <a
                    className="work-link self-start border border-[var(--work-hairline)]"
                    href={`${connection.base}${WORK_ROUTES.auth.path(way.id, "start")}`}
                >
                    Sign in with {providerLabel(way.id)}
                </a>
            );
    }
}

function CodeForm({
    way,
    connection,
    onJoined,
}: {
    way: Way;
    connection: Connection;
    onJoined: (name: string) => void;
}) {
    const codeId = useId();
    const nameId = useId();
    const [code, setCode] = useState("");
    const [deviceName, setDeviceName] = useState(deviceNameGuess);
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);

    const submit = async (event: FormEvent) => {
        event.preventDefault();

        if (code.trim() === "" || busy) {
            return;
        }

        setBusy(true);
        setProblem(null);

        try {
            const answer = await connection.client.auth<{ person?: { name?: string } }>(way.id, "redeem", {
                code: code.trim(),
                deviceName: deviceName.trim() || deviceNameGuess(),
                keep: "cookie",
            });
            setCode("");
            onJoined(answer.person?.name ?? "you");
        } catch (error) {
            setProblem(refusalWords(error));
        } finally {
            setBusy(false);
        }
    };

    return (
        <form className="flex flex-col gap-3" onSubmit={(event) => void submit(event)}>
            <div className="flex flex-col gap-1">
                <label htmlFor={codeId} className="text-[0.8125rem] font-medium">
                    {providerLabel(way.id)}
                </label>
                <input
                    id={codeId}
                    className={`${CONTROL_CLASS} h-9 font-mono tracking-widest`}
                    value={code}
                    onChange={(event) => setCode(event.currentTarget.value)}
                    autoComplete="one-time-code"
                    spellCheck={false}
                    placeholder="The code from your admin"
                    aria-describedby={problem === null ? undefined : `${codeId}-problem`}
                    aria-invalid={problem !== null || undefined}
                />
            </div>
            <div className="flex flex-col gap-1">
                <label htmlFor={nameId} className="text-[0.8125rem] font-medium">
                    Name of this device
                </label>
                <input
                    id={nameId}
                    className={`${CONTROL_CLASS} h-9`}
                    value={deviceName}
                    maxLength={80}
                    onChange={(event) => setDeviceName(event.currentTarget.value)}
                />
                <p className="text-[0.75rem] text-muted-foreground">Your list of devices shows this name.</p>
            </div>
            {problem !== null && (
                <p id={`${codeId}-problem`} className="text-[0.8125rem] work-tone-danger" role="alert">
                    {problem}
                </p>
            )}
            <Button
                type="submit"
                variant="primary"
                className="self-start"
                reason={code.trim() === "" ? "Type the code first." : undefined}
            >
                {busy ? "Joining…" : "Join"}
            </Button>
        </form>
    );
}

function CeremonyButton({ way, onSignedIn }: { way: Way; onSignedIn: () => void }) {
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);
    const supported = way.id !== "passkey" || browserSupportsWebAuthn();

    const signIn = async () => {
        setBusy(true);
        setProblem(null);

        try {
            const options = await authStep<Parameters<typeof startAuthentication>[0]["optionsJSON"]>(
                way.id,
                "login/options",
                {}
            );
            const response = await startAuthentication({ optionsJSON: options });
            await authStep(way.id, "login/verify", {
                response,
                deviceName: deviceNameGuess(),
                keep: "cookie",
            });
            onSignedIn();
        } catch (error) {
            setProblem(ceremonyWords(error));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className="flex flex-col gap-2">
            <Button
                variant="secondary"
                className="self-start"
                reason={
                    supported
                        ? busy
                            ? "The browser is asking for the passkey."
                            : undefined
                        : "This browser cannot use passkeys."
                }
                onClick={() => void signIn()}
            >
                Sign in with a {providerLabel(way.id).toLowerCase()}
            </Button>
            {problem !== null && (
                <p className="text-[0.8125rem] work-tone-danger" role="alert">
                    {problem}
                </p>
            )}
        </div>
    );
}

/** Shown one time, right after a join by code. */
function PasskeyOffer({ name, onDone }: { name: string; onDone: () => void }) {
    const [busy, setBusy] = useState(false);
    const [problem, setProblem] = useState<string | null>(null);

    const add = async () => {
        setBusy(true);
        setProblem(null);

        try {
            await addPasskey();
            onDone();
        } catch (error) {
            setProblem(ceremonyWords(error));
            setBusy(false);
        }
    };

    return (
        <JoinFrame
            title={`Welcome, ${name}`}
            lead="You are signed in. Add a passkey, and this browser signs in again without a code. You can add one later under Account too."
        >
            {problem !== null && (
                <p className="text-[0.8125rem] work-tone-danger" role="alert">
                    {problem}
                </p>
            )}
            <div className="flex flex-wrap gap-2">
                <Button
                    variant="primary"
                    reason={busy ? "The browser is making the passkey." : undefined}
                    onClick={() => void add()}
                >
                    Add a passkey
                </Button>
                <Button variant="ghost" onClick={onDone}>
                    Not now
                </Button>
            </div>
        </JoinFrame>
    );
}

function Divider() {
    return (
        <div className="flex items-center gap-3 text-[0.75rem] text-muted-foreground" aria-hidden="true">
            <span className="h-px flex-1 bg-[var(--work-hairline)]" />
            or
            <span className="h-px flex-1 bg-[var(--work-hairline)]" />
        </div>
    );
}

/** The page of the join screen: no shell, one card in the middle. */
export function JoinFrame({ title, lead, children }: { title: string; lead?: string; children?: ReactNode }) {
    return (
        <main className="flex min-h-dvh items-center justify-center bg-background p-6 text-foreground">
            <section
                aria-labelledby="work-join-title"
                className="flex w-full max-w-md flex-col gap-5 rounded-xl border border-border bg-card p-6 shadow-lg"
            >
                <header className="flex flex-col gap-1.5">
                    <p className="flex items-center gap-2 text-[0.75rem] text-muted-foreground">
                        <span className="grid size-6 place-items-center rounded-md bg-primary text-[0.75rem] font-semibold text-primary-foreground">
                            W
                        </span>
                        Work
                    </p>
                    <h1 id="work-join-title" className="text-lg font-semibold">
                        {title}
                    </h1>
                    {lead !== undefined && <p className="text-[0.8125rem] leading-5 text-muted-foreground">{lead}</p>}
                </header>
                {children}
            </section>
        </main>
    );
}
