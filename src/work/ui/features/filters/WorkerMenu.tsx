/**
 * The worker menu (a, D25): Me first, so a then Enter claims; then the live sessions of the item's project, then
 * Nobody. Me claims the item, a session becomes its assignee, and Nobody releases it and clears the assignee. A choice
 * the rules refuse stays visible with their words.
 */

import { InlineError } from "@app/work/ui/components/Failure";
import { type SessionRow, useSessions } from "@app/work/ui/components/pickers/data";
import { useNumberPick } from "@app/work/ui/components/pickers/number-pick";
import { WorkerFaceView } from "@app/work/ui/components/WorkerName";
import { workerFace } from "@app/work/ui/components/worker-face";
import { type ItemWrite, writeEach } from "@app/work/ui/features/filters/menu-writes";
import {
    ItemChip,
    MENU_ITEM_CLASS,
    MenuShell,
    readDryRun,
    useAfterFirstFrame,
} from "@app/work/ui/features/filters/StateMenu";
import { useItem, useStateVerb, useWorkWrite, workQuery } from "@app/work/ui/lib/hooks";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "@genesiscz/utils/ui/components/command";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

/** Me takes 1 and Nobody the last number, so the unfiltered list shows this many sessions. */
const SHOWN_SESSIONS = 7;

/** The live sessions that worked in the item's project, or whose items name it. */
function liveOf(sessions: readonly SessionRow[], project: string): SessionRow[] {
    return sessions.filter(
        (session) => session.live === true && (session.project === project || session.projects.includes(project))
    );
}

function matches(session: SessionRow, needle: string): boolean {
    return [session.title, session.sessionId, session.harness, session.harnessLabel, session.model].some(
        (word) => word?.toLowerCase().includes(needle) === true
    );
}

/**
 * The rows in their order. A search puts the sessions it found first and keeps Me and Nobody only when the words start
 * their name, so Enter never claims or releases while a person searches for a session.
 */
export function orderChoices<T extends { label: string }>(
    needle: string,
    me: T,
    sessions: readonly T[],
    nobody: T
): T[] {
    if (needle === "") {
        return [me, ...sessions, nobody];
    }

    return [...sessions, ...[me, nobody].filter((choice) => choice.label.toLowerCase().startsWith(needle))];
}

interface Choice {
    key: string;
    session?: SessionRow;
    label: string;
    hint: string;
    refusal?: string;
    run: () => Promise<unknown>;
}

export function WorkerMenu({ refs, onDone }: { refs: readonly string[]; onDone: () => void }) {
    const first = refs[0];
    const item = useItem(first);
    const shown = item.data?.item;
    const project = shown?.project ?? "";
    const several = refs.length > 1;
    const sessions = useSessions();
    const claim = useStateVerb("claim", project);
    const release = useStateVerb("release", project);
    const edit = useWorkWrite("edit");
    const ready = useAfterFirstFrame();
    const mine = useQuery({
        queryKey: ["work", "dry-run", "me", first],
        queryFn: () => readDryRun("claim", first ?? "", project),
        enabled: ready && shown !== undefined && !several,
        staleTime: 10_000,
    });
    const [typed, setTyped] = useState("");
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | undefined>();
    const needle = typed.trim().toLowerCase();

    const client = useQueryClient();
    const assignWrite = (ref: string, assignee: string | null): ItemWrite => {
        const params = { ref, assignee };
        const send = () => edit.mutateAsync({ params, call: { project }, undo: false });
        return { method: "edit", params, project, send };
    };
    const claimWrite = (ref: string): ItemWrite => {
        const params = { ref };
        return { method: "claim", params, project, send: () => claim.mutateAsync({ params, undo: false }) };
    };
    /** Each item's own state and assignee decide what Nobody does to it. */
    const nobodyWrites = async (ref: string): Promise<ItemWrite[]> => {
        const { item: now } = await client.fetchQuery({ ...workQuery("show", { ref }), staleTime: 0 });
        const params = { ref };
        const writes: ItemWrite[] = [];

        if (now.state === "active") {
            writes.push({
                method: "release",
                params,
                project,
                send: () => release.mutateAsync({ params, undo: false }),
            });
        }

        if (now.fields.assignee !== undefined) {
            writes.push(assignWrite(ref, null));
        }

        return writes;
    };

    const active = shown?.state === "active";
    const assignee = shown?.fields.assignee;
    const live = liveOf(sessions.data ?? [], project).filter((session) => needle === "" || matches(session, needle));
    const me: Choice = {
        key: "me",
        label: "Me",
        hint: "claims it",
        ...(mine.data?.refusal !== undefined ? { refusal: mine.data.refusal } : {}),
        run: () => writeEach({ client, refs, done: "Claimed", writesOf: (ref) => [claimWrite(ref)] }),
    };
    const found: Choice[] = live.slice(0, needle === "" ? SHOWN_SESSIONS : undefined).map((session) => ({
        key: session.sessionId,
        session,
        label: session.title ?? session.sessionId,
        hint: "",
        run: () =>
            writeEach({ client, refs, done: "Assigned", writesOf: (ref) => [assignWrite(ref, session.sessionId)] }),
    }));
    const nobody: Choice = {
        key: "nobody",
        label: "Nobody",
        hint: several ? "releases and clears the assignee" : active ? "releases it" : "clears the assignee",
        ...(!several && !active && assignee === undefined ? { refusal: "Nobody holds it now." } : {}),
        run: () => writeEach({ client, refs, done: "Cleared the worker of", writesOf: nobodyWrites }),
    };
    const choices = orderChoices(needle, me, found, nobody);

    const pick = (choice: Choice | undefined) => {
        if (choice === undefined || choice.refusal !== undefined || shown === undefined || busy) {
            return;
        }

        setBusy(true);
        setError(undefined);
        choice.run().then(onDone, (failure: unknown) => {
            setBusy(false);
            setError(failure instanceof Error ? failure.message : String(failure));
        });
    };

    useNumberPick(shown === undefined ? 0 : choices.length, (index) => pick(choices[index]));

    if (first === undefined) {
        return null;
    }

    return (
        <MenuShell
            name="Choose the worker"
            chip={<ItemChip refs={refs} title={shown?.title} state={shown?.state} />}
            e2e="work-worker-menu"
            onClose={onDone}
        >
            {shown === undefined ? (
                <p className="px-4 py-3 text-muted-foreground text-sm">Reading the item…</p>
            ) : (
                <Command loop shouldFilter={false} className="bg-background">
                    <CommandInput placeholder="Choose the worker…" autoFocus value={typed} onValueChange={setTyped} />
                    <CommandList>
                        <CommandEmpty>No worker has these words.</CommandEmpty>
                        <CommandGroup>
                            {choices.map((choice, index) => (
                                <CommandItem
                                    key={choice.key}
                                    value={choice.key}
                                    disabled={choice.refusal !== undefined}
                                    className={MENU_ITEM_CLASS}
                                    data-worker-row={choice.key}
                                    onSelect={() => pick(choice)}
                                >
                                    <span className="flex min-w-0 flex-1 flex-col">
                                        <span className="flex min-w-0 items-baseline gap-2">
                                            {choice.session === undefined ? (
                                                <span>{choice.label}</span>
                                            ) : (
                                                <WorkerFaceView
                                                    face={workerFace(choice.session.sessionId, sessions.data ?? [])}
                                                    live
                                                />
                                            )}
                                            <span className="truncate text-muted-foreground text-xs">
                                                {choice.hint}
                                            </span>
                                        </span>
                                        {choice.refusal !== undefined && (
                                            <span className="text-muted-foreground text-xs">{choice.refusal}</span>
                                        )}
                                    </span>
                                    {needle === "" && index < 9 && <span className="work-ref">{index + 1}</span>}
                                </CommandItem>
                            ))}
                        </CommandGroup>
                        {sessions.isPending && (
                            <p className="m-0 px-3 py-2 text-muted-foreground text-xs" role="status">
                                Reading the sessions
                            </p>
                        )}
                        {sessions.data === null && (
                            <p className="m-0 px-3 py-2 text-muted-foreground text-xs">
                                This store cannot name its sessions yet; restart the work server to see the live ones.
                            </p>
                        )}
                        {sessions.data !== undefined &&
                            sessions.data !== null &&
                            live.length === 0 &&
                            needle === "" && (
                                <p className="m-0 px-3 py-2 text-muted-foreground text-xs">
                                    No session of this project is live.
                                </p>
                            )}
                    </CommandList>
                </Command>
            )}
            {error !== undefined && <InlineError error={error} className="m-0 px-4 pb-3" />}
        </MenuShell>
    );
}
