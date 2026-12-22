/**
 * The "Tracker connection" group of the settings page: for one project, whether its items sync with the tracker, the
 * way the calls go (an MCP server, or the tracker's HTTP API with a token in the vault of the machine that runs the
 * store), a test that asks the tracker now, and when an item reads its tracker copy. The token goes from a password
 * field straight into a deposit: it is in no state, no storage and no query cache, and the field is empty after.
 */
import { InlineError, ReadError, retryOf } from "@app/work/ui/components/Failure";
import { LoadingRows } from "@app/work/ui/components/notes";
import { Choice, CONTROL_CLASS, Setting } from "@app/work/ui/features/settings/parts";
import { callWork, unwrapWork } from "@app/work/ui/lib/api";
import { useCan } from "@app/work/ui/lib/can";
import { workClient } from "@app/work/ui/lib/connection";
import { formatDate } from "@app/work/ui/lib/dates";
import { useWorkWrite, workKeys, workQuery } from "@app/work/ui/lib/hooks";
import { PAIRING_OUTSIDE_LOADS, useWorkSettings, type WebSettings } from "@app/work/ui/lib/settings";
import { Switch } from "@genesiscz/utils/ui/components/switch";
import { Button } from "@genesiscz/utils/ui/vitrinka/atoms/button";
import type { WorkResults } from "@genesiscz/utils/work/handlers";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useRef, useState } from "react";

/** The connector this group sets up. Reminders need no setup here: they live on this Mac. */
const TRACKER = "tracker";

type Shown = WorkResults["connectorShow"];
type OutsideLoad = WebSettings["pairings"]["outside"];

const OUTSIDE_LOAD_LABEL: Record<OutsideLoad, string> = { click: "On a click", open: "When the item opens" };

/** The saved API door of a section, as connectorShow masks it: the address, and whether the vault holds its token. */
function savedApiOf(settings: Shown["settings"]): { baseUrl?: string; tokenSaved: boolean } {
    const api = settings.api;

    if (api === null || typeof api !== "object") {
        return { tokenSaved: false };
    }

    const baseUrl = "baseUrl" in api && typeof api.baseUrl === "string" ? api.baseUrl : undefined;
    const token = "token" in api ? api.token : undefined;
    const tokenSaved = token !== null && typeof token === "object" && "saved" in token && token.saved === true;
    return { ...(baseUrl !== undefined ? { baseUrl } : {}), tokenSaved };
}

export function ConnectionSettings() {
    const canShow = useCan({ method: "connectorShow" });
    const canOutside = useCan({ method: "outside" });
    const projects = useQuery(workQuery("projects", {}));
    const [picked, setPicked] = useState<string>();
    const list = projects.data ?? [];
    const project = picked !== undefined && list.includes(picked) ? picked : list[0];

    return (
        <>
            {canShow && (
                <>
                    <Setting
                        name="pairings.project"
                        label="Project"
                        detail="Each project has its own tracker connection: the tracker project its items go to, the way the calls go and the token."
                        keywords="tracker connector connection project"
                    >
                        <select
                            aria-label="Project of the tracker connection"
                            className={CONTROL_CLASS}
                            value={project ?? ""}
                            disabled={list.length === 0}
                            onChange={(changed) => setPicked(changed.currentTarget.value)}
                        >
                            {list.length === 0 && <option value="">No project yet</option>}
                            {list.map((name) => (
                                <option key={name} value={name}>
                                    {name}
                                </option>
                            ))}
                        </select>
                    </Setting>
                    {projects.isError && (
                        <ReadError what="The projects" read={projects} className="px-[var(--work-pad-x)] py-2.5" />
                    )}
                    {project !== undefined && <TrackerConnection key={project} project={project} />}
                </>
            )}
            {canOutside && <OutsideLoadSetting />}
        </>
    );
}

function TrackerConnection({ project }: { project: string }) {
    const shown = useQuery(workQuery("connectorShow", { connector: TRACKER, project }));
    const canUse = useCan({ method: "connectorUse" });
    const canCheck = useCan({ method: "connectorCheck" });
    // A deposit needs an admin in person and a vault on the host; connectorUse needs the admin, about names the vault.
    const canDeposit = useCan("vault") && canUse;
    const use = useWorkWrite("connectorUse");

    if (shown.data === undefined) {
        return shown.isError ? (
            <ReadError what="The tracker connection" read={shown} className="px-[var(--work-pad-x)] py-2.5" />
        ) : (
            <LoadingRows />
        );
    }

    const data = shown.data;
    const inUse = data.ways.find((way) => way.inUse);
    const saved = savedApiOf(data.settings);
    const switchWay = (way: string) =>
        void use.mutateAsync({ params: { connector: TRACKER, project, way }, undo: false }).catch((error: unknown) => {
            console.debug("[work settings] the way was not switched", error);
        });

    return (
        <>
            {shown.isError && (
                <ReadError what="The tracker connection" read={shown} className="px-[var(--work-pad-x)] py-2.5" />
            )}
            <Setting
                name="pairings.enabled"
                label="Sync with the tracker"
                detail={`Each item of ${project} gets a task in the tracker and stays in step with it. Now: ${data.status}`}
                keywords="tracker connector sync on off enabled"
            >
                <Switch
                    aria-label={`Sync ${project} with the tracker`}
                    checked={data.enabled}
                    disabled={!canUse || use.isPending}
                    onCheckedChange={(enabled) =>
                        void use
                            .mutateAsync({ params: { connector: TRACKER, project, enabled }, undo: false })
                            .catch((error: unknown) =>
                                console.debug("[work settings] the sync switch was refused", error)
                            )
                    }
                />
            </Setting>
            {data.ways.length > 0 && (
                <Setting
                    name="pairings.way"
                    label="Way to the tracker"
                    detail="Through an MCP server of this machine, or through the tracker's own HTTP API with a token. A way that is not ready says what it lacks."
                    keywords="mcp http api transport way"
                    wide
                >
                    {canUse && (
                        <Choice
                            label="Way to the tracker"
                            list={data.ways.map((way) => way.id)}
                            labels={Object.fromEntries(data.ways.map((way) => [way.id, way.label]))}
                            value={inUse?.id}
                            onChange={switchWay}
                        />
                    )}
                    <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-[0.75rem]" data-connector-ways="">
                        {data.ways.map((way) => (
                            <li key={way.id} className="flex flex-wrap gap-x-2" data-connector-way={way.id}>
                                <span className="font-medium">{way.label}</span>
                                <span className={way.ready ? "work-tone-success" : "work-tone-warn"}>
                                    {way.ready ? "Ready" : "Not ready"}
                                </span>
                                {way.inUse && <span className="text-muted-foreground">In use</span>}
                                {way.detail !== undefined && (
                                    <span className="text-muted-foreground">{way.detail}</span>
                                )}
                            </li>
                        ))}
                    </ul>
                    <InlineError error={use.error} onRetry={retryOf(use)} typed={false} />
                </Setting>
            )}
            {canDeposit && <ApiDoor project={project} saved={saved} inUse={inUse?.id === "api"} />}
            {canCheck && <ConnectionTest project={project} ways={data.ways} />}
        </>
    );
}

/**
 * True when the vault's token serves `address`: the vault keeps a token per host and port of the saved address
 * (`apiTokenPath`), so a token saved for one tracker does not serve an address on another host.
 */
export function savedTokenServes(saved: { baseUrl?: string; tokenSaved: boolean }, address: string): boolean {
    const typed = address.trim();

    if (!saved.tokenSaved || saved.baseUrl === undefined || !URL.canParse(saved.baseUrl) || !URL.canParse(typed)) {
        return false;
    }

    return new URL(saved.baseUrl).host === new URL(typed).host;
}

/**
 * The HTTP API way: the address and the token. The token field is not controlled by React, so the token is in no
 * state; a mutation's variables are kept by the query cache, so they carry the address and the switch only.
 */
function ApiDoor({
    project,
    saved,
    inUse,
}: {
    project: string;
    saved: { baseUrl?: string; tokenSaved: boolean };
    inUse: boolean;
}) {
    const client = useQueryClient();
    const tokenRef = useRef<HTMLInputElement>(null);
    const [address, setAddress] = useState(saved.baseUrl ?? "");
    const [typed, setTyped] = useState(false);
    const [useIt, setUseIt] = useState(true);
    const [done, setDone] = useState<string>();
    const ids = useId();
    const deposit = useMutation({
        mutationFn: async (ask: { baseUrl: string; use: boolean }) => {
            const field = tokenRef.current;
            const token = field?.value ?? "";

            // The field is empty from now on, whatever the answer: a refused token is typed again.
            if (field !== null) {
                field.value = "";
            }

            setTyped(false);
            const door = await workClient();
            return unwrapWork(
                "deposit",
                await door.deposit(
                    { kind: "connector-api-token", connector: TRACKER, project, baseUrl: ask.baseUrl, use: ask.use },
                    token
                )
            );
        },
        onSuccess: (answer, ask) =>
            setDone(
                `${answer.saved ? "Token saved" : "Saved with the token the vault holds"} ${formatDate(new Date().toISOString(), "dayTime")}${ask.use ? ", and the HTTP API is the way in use" : ""}.`
            ),
        onSettled: () => client.invalidateQueries({ queryKey: workKeys.of("connectorShow") }),
    });
    const addressOk = URL.canParse(address.trim()) && /^https?:$/.test(new URL(address.trim()).protocol);
    const tokenHere = addressOk && savedTokenServes(saved, address);
    const savedHost =
        saved.baseUrl !== undefined && URL.canParse(saved.baseUrl) ? new URL(saved.baseUrl).host : "the saved address";

    return (
        <Setting
            name="pairings.api"
            label="HTTP API"
            detail={`The tracker's address and a token for it. The token goes into the vault of the machine that runs the store and is never shown again. ${saved.tokenSaved ? `A token is saved for ${savedHost}; type one only to replace it or to use another host.` : "No token is saved yet."}`}
            keywords="http api token address url vault secret"
            wide
        >
            <form
                className="flex flex-wrap items-end gap-2"
                data-api-door=""
                onSubmit={(submitted) => {
                    submitted.preventDefault();

                    if (!addressOk || !(typed || tokenHere) || deposit.isPending) {
                        return;
                    }

                    setDone(undefined);
                    deposit.mutate({ baseUrl: address.trim(), use: useIt && !inUse });
                }}
            >
                <label className="flex flex-col gap-1 text-[0.75rem]" htmlFor={`${ids}-address`}>
                    Address
                    <input
                        id={`${ids}-address`}
                        type="url"
                        inputMode="url"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="https://tracker.example"
                        className={`${CONTROL_CLASS} w-72 max-w-full`}
                        value={address}
                        onChange={(changed) => setAddress(changed.currentTarget.value)}
                        aria-invalid={address.trim() !== "" && !addressOk}
                    />
                </label>
                {/* A password form without a user name makes the browser warn and guess; this names the account it saves. */}
                <input
                    type="text"
                    name="username"
                    autoComplete="username"
                    value={`${TRACKER} ${project}`}
                    readOnly
                    hidden
                />
                <label className="flex flex-col gap-1 text-[0.75rem]" htmlFor={`${ids}-token`}>
                    Token
                    <input
                        id={`${ids}-token`}
                        ref={tokenRef}
                        type="password"
                        autoComplete="new-password"
                        spellCheck={false}
                        placeholder={tokenHere ? "Saved; type to replace" : "Paste the token"}
                        className={`${CONTROL_CLASS} w-56 max-w-full`}
                        onInput={(typedIn) => setTyped(typedIn.currentTarget.value.trim() !== "")}
                    />
                </label>
                {!inUse && (
                    <label className="flex h-8 items-center gap-2 text-[0.8125rem]">
                        <Switch aria-label="Use the HTTP API after saving" checked={useIt} onCheckedChange={setUseIt} />
                        Use it
                    </label>
                )}
                <Button
                    type="submit"
                    size="sm"
                    variant="primary"
                    reason={
                        deposit.isPending
                            ? "Saving…"
                            : !addressOk
                              ? "Type the tracker's address first"
                              : !typed && !tokenHere
                                ? "Paste the token first"
                                : undefined
                    }
                >
                    Save
                </Button>
            </form>
            {done !== undefined && (
                <p className="m-0 text-[0.75rem] work-tone-success" role="status" data-api-door-saved="">
                    {done}
                </p>
            )}
            <InlineError error={deposit.error} typed={false} />
        </Setting>
    );
}

/** One read of the tracker from the machine that runs the store, on a click: it says what the tracker answered. */
function ConnectionTest({ project, ways }: { project: string; ways: Shown["ways"] }) {
    const check = useMutation({
        mutationFn: async () =>
            unwrapWork("connectorCheck", await callWork("connectorCheck", { connector: TRACKER, project })),
    });
    const answer = check.data;

    return (
        <Setting
            name="pairings.check"
            label="Test the connection"
            detail="Asks the tracker once, the way in use, from the machine that runs the store. It changes nothing."
            keywords="test check reach tracker connection"
        >
            <span className="flex flex-wrap items-center gap-2">
                {answer !== undefined && !check.isPending && (
                    <span className="text-[0.75rem] work-tone-success" role="status" data-connection-check="">
                        {answer.reached ?? answer.status} (
                        {ways.find((way) => way.id === answer.way)?.label ?? answer.way},{" "}
                        {formatDate(new Date(check.submittedAt).toISOString(), "dayTime")})
                    </span>
                )}
                <Button
                    size="sm"
                    variant="secondary"
                    reason={check.isPending ? "Asking…" : undefined}
                    onClick={() => check.mutate()}
                >
                    Test
                </Button>
            </span>
            <InlineError error={check.error} verb="read" typed={false} />
        </Setting>
    );
}

/** When an open item reads its tracker copy. Each read asks the tracker, so the default waits for a click. */
function OutsideLoadSetting() {
    const { settings, updateSettings } = useWorkSettings();

    return (
        <Setting
            name="pairings.outside"
            label="Tracker copy of an item"
            detail="When an open item reads its tracker copy (its outside details): on a click, or as soon as the item opens. Each read asks the tracker."
            keywords="outside details pairing tracker copy load"
        >
            <Choice
                label="Tracker copy of an item"
                list={PAIRING_OUTSIDE_LOADS}
                labels={OUTSIDE_LOAD_LABEL}
                value={settings.pairings.outside}
                onChange={(outside) => updateSettings({ pairings: { ...settings.pairings, outside } })}
            />
        </Setting>
    );
}
