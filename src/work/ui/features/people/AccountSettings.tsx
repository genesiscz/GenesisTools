/**
 * The account of a signed-in person on a hosted store (P15): who you are, your passkeys and your devices with a
 * remove action, a code for one more device, and sign out. The sheet that holds it opens from the header; for an
 * admin it holds the people of the store too. In local mode (the loopback entry) nothing here shows.
 */
import { refusalWords } from "@app/work/ui/components/Failure";
import { addPasskey, passkeysHere, providerLabel } from "@app/work/ui/features/join/JoinScreen";
import { OneTimeCode, PeopleSettings } from "@app/work/ui/features/people/PeopleSettings";
import { useCan } from "@app/work/ui/lib/can";
import { type Connection, workClient } from "@app/work/ui/lib/connection";
import { formatDate } from "@app/work/ui/lib/dates";
import { forgetPerson, MINE_KEY } from "@app/work/ui/lib/hooks";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@genesiscz/utils/ui/components/sheet";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import { isNotSignedIn } from "@genesiscz/utils/work/remote/client";
import type { Mine } from "@genesiscz/utils/work/remote/routes";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { UserRound } from "lucide-react";
import { createContext, type ReactNode, useContext, useState } from "react";

/** The signed-in person with their devices and links, or null when this browser is not signed in. */
export function mineQuery() {
    return {
        queryKey: MINE_KEY,
        queryFn: async (): Promise<Mine | null> => {
            try {
                return await (await workClient()).mine();
            } catch (error) {
                if (isNotSignedIn(error)) {
                    return null;
                }

                throw error;
            }
        },
        retry: false,
    };
}

/** After a sign-in, a sign-out or a removed device: the store's answers of another person must not stay. */
export async function personChanged(client: QueryClient): Promise<void> {
    forgetPerson(client);
    await client.invalidateQueries({ queryKey: MINE_KEY });
}

/**
 * After a join or a sign-in the server accepted: the cached "not signed in" goes too, so a failed read of the person
 * cannot bring the join screen back and ask for a code that is spent.
 */
export async function personJoined(client: QueryClient): Promise<void> {
    forgetPerson(client);
    await client.resetQueries({ queryKey: MINE_KEY, exact: true });
}

/** A query of the sign-in gate; the count of failed reads stays while it is read again, `isError` does not. */
interface GateRead<T> {
    data: T | undefined;
    errorUpdateCount: number;
}

/**
 * What the client build draws. A failed read draws the shell, and keeps it while the read runs again, so an open
 * dialog stays. "unread": signed in just now, and the person could not be read.
 */
export function gateView({
    connection,
    mine,
    joined,
}: {
    connection: GateRead<Pick<Connection, "entry">>;
    mine: GateRead<Mine | null>;
    joined: boolean;
}): "connecting" | "join" | "unread" | "shell" {
    if (connection.data === undefined) {
        return connection.errorUpdateCount > 0 ? "shell" : "connecting";
    }

    if (connection.data.entry !== "people") {
        return "shell";
    }

    if (mine.data === undefined) {
        if (mine.errorUpdateCount === 0) {
            return "connecting";
        }

        return joined ? "unread" : "shell";
    }

    return mine.data === null ? "join" : "shell";
}

interface SignedIn {
    connection: Connection;
    mine: Mine;
}

const SignedInContext = createContext<SignedIn | null>(null);

/** Set by the root on a hosted store; the account button reads it. */
export function SignedInProvider({ value, children }: { value: SignedIn | null; children: ReactNode }) {
    return <SignedInContext.Provider value={value}>{children}</SignedInContext.Provider>;
}

/** The header's button to the account sheet. It draws nothing in local mode. */
export function AccountButton() {
    const signedIn = useContext(SignedInContext);
    const [open, setOpen] = useState(false);
    const canPeople = useCan({ method: "peopleAdd" });

    if (signedIn === null) {
        return null;
    }

    const { mine } = signedIn;

    return (
        <Sheet open={open} onOpenChange={setOpen}>
            <Button
                variant="ghost"
                size="sm"
                aria-haspopup="dialog"
                aria-expanded={open}
                onClick={() => setOpen(true)}
                title={`Signed in as ${mine.person.name} (${mine.access})`}
            >
                <UserRound className="size-3.5" aria-hidden="true" />@{mine.person.handle}
            </Button>
            <SheetContent className="flex w-full flex-col gap-0 overflow-y-auto p-0 sm:max-w-lg">
                <SheetHeader className="border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-4">
                    <SheetTitle className="text-base">Account</SheetTitle>
                    <SheetDescription>
                        {mine.person.name} (@{mine.person.handle}), {mine.access} of this store.
                    </SheetDescription>
                </SheetHeader>
                <AccountSettings connection={signedIn.connection} mine={mine} />
                {canPeople && <PeopleSettings />}
            </SheetContent>
        </Sheet>
    );
}

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
    return (
        <section aria-label={title} className="pt-5">
            <div className="flex items-center justify-between gap-3 px-[var(--work-pad-x)] pb-1">
                <h2 className="text-[0.75rem] font-medium text-muted-foreground">{title}</h2>
                {action}
            </div>
            <ul className="border-t border-[var(--work-hairline)]">{children}</ul>
        </section>
    );
}

function Row({ title, detail, children }: { title: ReactNode; detail: string; children?: ReactNode }) {
    return (
        <li className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-[var(--work-hairline)] px-[var(--work-pad-x)] py-2.5">
            <div className="min-w-[12rem] flex-1">
                <p className="text-[0.8125rem] leading-5 font-medium">{title}</p>
                <p className="text-[0.75rem] leading-4 text-muted-foreground">{detail}</p>
            </div>
            {children}
        </li>
    );
}

function when(iso: string | null, word: string): string {
    return iso === null ? `${word} never` : `${word} ${formatDate(iso, "relative")}`;
}

export function AccountSettings({ connection, mine }: SignedIn) {
    const client = useQueryClient();
    const [problem, setProblem] = useState<string | null>(null);
    const [deviceCode, setDeviceCode] = useState<{ code: string; expiresTs: string } | null>(null);

    const remove = useMutation({
        mutationFn: async (target: { kind: string; id: string; current?: boolean }) => {
            await connection.client.removeMine(target.kind, target.id);
            return target;
        },
        onMutate: () => setProblem(null),
        onSuccess: (target) =>
            target.current === true ? personChanged(client) : client.invalidateQueries({ queryKey: MINE_KEY }),
        onError: (error) => setProblem(refusalWords(error)),
    });
    const passkey = useMutation({
        mutationFn: () => addPasskey(),
        onMutate: () => setProblem(null),
        onSuccess: () => client.invalidateQueries({ queryKey: MINE_KEY }),
        onError: (error) =>
            setProblem(
                error instanceof Error && error.name === "NotAllowedError"
                    ? "The passkey dialog was closed before it finished."
                    : refusalWords(error)
            ),
    });
    const code = useMutation({
        mutationFn: () => connection.client.codes({ kind: "device" }),
        onMutate: () => setProblem(null),
        onSuccess: setDeviceCode,
        onError: (error) => setProblem(refusalWords(error)),
    });
    const leave = useMutation({
        mutationFn: () => connection.client.leave(),
        onSuccess: () => personChanged(client),
        onError: (error) => setProblem(refusalWords(error)),
    });
    const canPasskey = passkeysHere(connection);

    return (
        <div className="pb-6">
            {problem !== null && (
                <p className="px-[var(--work-pad-x)] pt-4 text-[0.8125rem] work-tone-danger" role="alert">
                    {problem}
                </p>
            )}
            <Section
                title="Ways to sign in"
                action={
                    canPasskey ? (
                        <Button
                            size="sm"
                            variant="secondary"
                            reason={passkey.isPending ? "The browser is making the passkey." : undefined}
                            onClick={() => passkey.mutate()}
                        >
                            Add a passkey
                        </Button>
                    ) : undefined
                }
            >
                {mine.links.length === 0 && (
                    <Row
                        title="Only codes"
                        detail={
                            canPasskey
                                ? "Add a passkey, and this browser signs in again without a code."
                                : "This server or this browser takes no passkey; a new device joins with a code."
                        }
                    />
                )}
                {mine.links.map((link) => (
                    <Row
                        key={`${link.provider}/${link.subject}`}
                        title={link.label}
                        detail={`${providerLabel(link.provider)}, ${when(link.createdTs, "added")}, ${when(link.lastUsedTs, "used")}`}
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            reason={remove.isPending ? "Removing." : undefined}
                            onClick={() => remove.mutate({ kind: link.provider, id: link.subject })}
                        >
                            Remove
                        </Button>
                    </Row>
                ))}
            </Section>
            <Section
                title="Devices"
                action={
                    <Button
                        size="sm"
                        variant="secondary"
                        reason={code.isPending ? "Making the code." : undefined}
                        onClick={() => code.mutate()}
                    >
                        Code for another device
                    </Button>
                }
            >
                {deviceCode !== null && (
                    <OneTimeCode
                        code={deviceCode.code}
                        expiresTs={deviceCode.expiresTs}
                        detail="Type it on the other device's join screen. It works once."
                        onHide={() => setDeviceCode(null)}
                    />
                )}
                {mine.devices.map((device) => (
                    <Row
                        key={device.id}
                        title={device.current ? `${device.name} (this device)` : device.name}
                        detail={`${when(device.createdAt, "joined")}, ${when(device.lastUsedAt, "used")}`}
                    >
                        <Button
                            size="sm"
                            variant="ghost"
                            reason={remove.isPending ? "Removing." : undefined}
                            onClick={() => remove.mutate({ kind: "device", id: device.id, current: device.current })}
                        >
                            {device.current ? "Remove and sign out" : "Remove"}
                        </Button>
                    </Row>
                ))}
            </Section>
            <div className="px-[var(--work-pad-x)] pt-5">
                <Button
                    variant="secondary"
                    reason={leave.isPending ? "Signing out." : undefined}
                    onClick={() => leave.mutate()}
                >
                    Sign out
                </Button>
            </div>
        </div>
    );
}
