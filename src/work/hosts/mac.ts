/** The owner's Mac: every capability but people. It is the wiring of a session before hosts, moved as it was. */
import type { Database } from "bun:sqlite";
import { spawnToolDetached } from "@genesiscz/utils/cli/tools";
import { logger } from "@genesiscz/utils/logger";
import { MAC_HOST_FACTS } from "@genesiscz/utils/work/hosting/needs";
import { runNotifyOnce } from "@genesiscz/utils/work/notify";
import { type LoadProjectRules, projectRuleLoader } from "@genesiscz/utils/work/rules/load";
import { legacyHandoffs, sessionDelivery, t3Lineage } from "../adapters";
import { bannersWait } from "../adapters/calls";
import { contextHere } from "../adapters/context";
import { inboxLine } from "../adapters/notify";
import { agentPort } from "../agents/port";
import { aiUsagePort } from "../ai-usage/port";
import { connectorPort, syncNeededAfter } from "../connectors";
import { integrationPort } from "../integrations/port";
import { reminderWriterPort } from "../reminder/port";
import { routinePort } from "../routines/port";
import { triggerPort } from "../triggers";
import type { StoreHost } from "./types";

const log = logger.child({ component: "work:host" });

/** Starts a detached sync when the write since `syncSince` touched a project with a connector turned on. */
export async function scheduleSyncAfter(ask: { db: Database; loadRules: LoadProjectRules; syncSince?: number }) {
    try {
        if (
            ask.syncSince !== undefined &&
            (await syncNeededAfter({ db: ask.db, seq: ask.syncSince, loadRules: ask.loadRules }))
        ) {
            spawnToolDetached(["work", "sync"], { reparent: true });
        }
    } catch (error) {
        log.warn({ err: error }, "work sync: could not schedule a pass after the write");
    }
}

export function macHost(): StoreHost {
    return {
        facts: MAC_HOST_FACTS,
        ports: (db, loadRules) => ({
            legacy: legacyHandoffs(),
            delivery: sessionDelivery(),
            lineage: t3Lineage(),
            connectors: connectorPort(db, loadRules, { has: MAC_HOST_FACTS.has }),
            triggers: triggerPort(),
            integrations: integrationPort(),
            routines: routinePort(),
            agents: agentPort(),
            reminderWriter: reminderWriterPort(),
            aiUsage: aiUsagePort(),
        }),
        ruleLoader: (at) => projectRuleLoader(at),
        context: async (input) => (await contextHere(input)).report,
        afterWrite: async (ask) => {
            try {
                await runNotifyOnce({
                    db: ask.db,
                    loadRules: ask.loadRules,
                    inbox: inboxLine,
                    inCall: bannersWait,
                });
            } catch (error) {
                log.warn({ err: error }, "work notify: the pass failed; the next write runs it again");
            }

            await scheduleSyncAfter(ask);
        },
    };
}
