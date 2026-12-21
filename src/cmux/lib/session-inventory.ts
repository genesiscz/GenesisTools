import { readLivePhase } from "@genesiscz/utils/ai/live-sessions/fleet";
import { type FleetPhaseLabel, fleetPhaseLabel } from "@genesiscz/utils/ai/live-sessions/phase";
import { resolveTranscript } from "@genesiscz/utils/ai/transcripts/resolve";
import { concurrentMap } from "@genesiscz/utils/async";
import { runCmux } from "@genesiscz/utils/cmux/lib/cli";
import { logger } from "@genesiscz/utils/logger";
import { type ProcessEntry, ttyProcessReader } from "@genesiscz/utils/process/processes";
import type { LiveAgentSurface } from "./session-adopt";
import { recordedSessionFor } from "./session-close";
import { liveAgentSurfacesNow } from "./session-close-live";
import { fileSessionStore, openSessions, type SessionCreatedRecord } from "./session-store";
import { liveAccountOnTty } from "./tab-process";

export interface SessionDetails {
    title: string | null;
    /**
     * The fleet phase label (`FLEET_PHASES`): a session that asks a question is `waiting`, never `idle`. The screen
     * can override it with `held-message`, which no transcript records.
     */
    state: FleetPhaseLabel | "held-message";
    lastActivityAt: string | null;
    lastMessage: string | null;
}
export type ListedAgentSession = Omit<SessionCreatedRecord, "createdBy" | "account"> &
    SessionDetails & {
        sessionId: string | null;
        createdBy: SessionCreatedRecord["createdBy"] | "adopted";
        /**
         * The account the agent runs as now, read from its own process. When that names none (no agent runs in the tab,
         * or a keychain login), a session `agents new` opened keeps the account it was started on, and any other is "".
         */
        account: string;
    };

/** The account the agent in a live tab runs as now, from its own process; inside tmux, on its pane's tty. */
function liveAccountOf(live: LiveAgentSurface, onTty: (tty: string) => ProcessEntry[]): string | null {
    try {
        return liveAccountOnTty(live.tmux?.paneTty ?? live.surface.tty, live.agent, onTty);
    } catch (error) {
        logger.debug({ error, sessionId: live.sessionId }, "the account of the agent in this tab could not be read");
        return null;
    }
}

/** Read transcript activity and optionally inspect the terminal for held messages; unavailable evidence remains unknown. */
export async function readSessionDetails(
    live: LiveAgentSurface,
    options: { readScreen?: boolean } = {}
): Promise<SessionDetails> {
    const details: SessionDetails = {
        title: live.surface.title,
        state: "unknown",
        lastActivityAt: null,
        lastMessage: null,
    };
    try {
        const resolved = await resolveTranscript(live.transcriptPath ?? live.sessionId, {}, live.agent);
        const read = readLivePhase({ provider: live.agent, filePath: resolved.filePath });
        if (read) {
            details.state = fleetPhaseLabel(read.activity);
            details.lastActivityAt = new Date(read.snapshot.lastActivityAt).toISOString();
            details.lastMessage = read.snapshot.lastText || null;
        }
    } catch (error) {
        logger.debug({ error, sessionId: live.sessionId }, "cmux agent transcript unavailable");
    }

    // Held peer messages are terminal UI state, not a completed transcript turn.
    // Read by UUID only: a ref names whichever tab holds that number now.
    const screen =
        options.readScreen !== false && live.surface.id
            ? await runCmux(["read-screen", "--surface", live.surface.id, "--lines", "8"], { timeoutMs: 1500 })
            : null;
    if (screen?.code === 0 && /(?:^|\n)[^\n]*\b\d+\s+held messages?\b/i.test(screen.stdout)) {
        details.state = "held-message";
    }
    return details;
}

/** Read-only inventory: enrich named records and include native sessions that were not started by agents new. */
export async function sessionInventory(
    options: {
        records?: SessionCreatedRecord[];
        live?: LiveAgentSurface[];
        readScreen?: boolean;
        details?: (live: LiveAgentSurface) => Promise<SessionDetails>;
        /** The account the agent in a live tab runs as now; null when it names none. */
        accountOf?: (live: LiveAgentSurface) => string | null;
        /** Lists the processes of a terminal for the account lookup; one reader serves every tab of the inventory. */
        processReader?: () => (tty: string) => ProcessEntry[];
    } = {}
): Promise<{ recorded: ListedAgentSession[]; adoptable: ListedAgentSession[] }> {
    const records = options.records ?? openSessions(fileSessionStore().read());
    const live = options.live ?? (await liveAgentSurfacesNow());
    const onTty = (options.processReader ?? ttyProcessReader)();
    const accountOf = options.accountOf ?? ((entry: LiveAgentSurface) => liveAccountOf(entry, onTty));
    const results = await concurrentMap({
        items: live,
        concurrency: 4,
        fn: async (entry) => ({
            entry,
            details: await (options.details
                ? options.details(entry)
                : readSessionDetails(entry, { readScreen: options.readScreen })),
            account: accountOf(entry),
        }),
    });
    const enriched = [...results.values()];
    const recorded = records.map((record): ListedAgentSession => {
        const match = enriched.find(({ entry }) => recordedSessionFor([record], entry.surface.id ?? "") !== undefined);
        return {
            ...record,
            // A live tab whose login names no account shows none: the recorded one is only the account it started on.
            account: match ? (match.account ?? "") : record.account,
            sessionId: match?.entry.sessionId ?? null,
            title: match?.details.title ?? null,
            state: match?.details.state ?? "unknown",
            lastActivityAt: match?.details.lastActivityAt ?? null,
            lastMessage: match?.details.lastMessage ?? null,
        };
    });
    const adoptable = enriched
        .filter(({ entry }) => !recordedSessionFor(records, entry.surface.id ?? ""))
        .map(
            ({ entry, details, account }): ListedAgentSession => ({
                type: "created",
                name: entry.sessionId,
                sessionId: entry.sessionId,
                agent: entry.agent,
                account: account ?? "",
                model: null,
                cwd: entry.cwd ?? "",
                window: entry.surface.window,
                workspace: entry.surface.workspace,
                workspaceId: entry.surface.workspaceId,
                surface: entry.surface.ref,
                surfaceId: entry.surface.id,
                tmuxSession: entry.tmux?.session ?? null,
                pidFile: "",
                command: "",
                createdAt: details.lastActivityAt ?? "",
                createdBy: "adopted",
                ...details,
            })
        );
    return { recorded, adoptable };
}
