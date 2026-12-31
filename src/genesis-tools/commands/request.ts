import { spawnToolDetached } from "@genesiscz/utils/cli";
import type { ActionOutcome } from "@genesiscz/utils/genesis-tools/actions/define";
import { person } from "@genesiscz/utils/genesis-tools/areas/person";
import { personConfigSchema } from "@genesiscz/utils/genesis-tools/areas/person/deliveries";
import { createRequestJournal, requestViewSchema } from "@genesiscz/utils/genesis-tools/areas/person/journal";
import {
    type PersonRequest,
    presentPostedRequest,
    presentWaitingRequests,
    type RequestOutcome,
    requestOutcomeSchema,
} from "@genesiscz/utils/genesis-tools/areas/person/request";
import { windows } from "@genesiscz/utils/genesis-tools/areas/windows";
import {
    callRunningService,
    ensureGenesisToolsService,
    serviceActionClientTimeoutMs,
} from "@genesiscz/utils/genesis-tools/service/clients";
import { logger, out } from "@genesiscz/utils/logger";
import type { RpcSocketClient } from "@genesiscz/utils/rpc/socket-client";
import { refuseHostEffectInTest } from "@genesiscz/utils/test-process";
import { OUTBOX_REQUEST } from "@genesiscz/utils/work/integrations/outbox-request";
import { type Command, Option } from "commander";

/** The service shows the request and records the person's answer itself; a click on its notification takes focus. */
async function showRequestWindow(
    client: RpcSocketClient,
    request: PersonRequest,
    fromNotification: boolean
): Promise<RequestOutcome> {
    const result = requestOutcomeSchema.parse(
        await client.call(
            "requests.present",
            { id: request.id, ...(fromNotification ? { takesFocus: true } : {}) },
            { timeoutMs: serviceActionClientTimeoutMs(person.actions.showWindow.timeoutMs) }
        )
    );
    // A yes sends its text at once. Without this the next pass of the intake sends it.
    if (request.id.startsWith(OUTBOX_REQUEST) && (result.status === "done" || result.status === "declined")) {
        refuseHostEffectInTest("outbox run", "Answer the request in the journal in tests.");
        spawnToolDetached(["work", "outbox-run", "--store", "local"], { reparent: true });
    }

    // Only the presenter of this fresh click follows through. Reading or opening an old receipt has no effects.
    if (
        request.id.startsWith("relayed:") &&
        result.status === "done" &&
        result.via === "app-window" &&
        result.method === "click"
    ) {
        try {
            const [{ recordRelayedClick }, { withMeetingsClient }, { MeetingStore }] = await Promise.all([
                import("@app/meetings/lib/relayed"),
                import("@app/meetings/lib/service/client"),
                import("@genesiscz/utils/meetings/record"),
            ]);
            const saved = await withMeetingsClient((meetings) =>
                recordRelayedClick({
                    id: request.id,
                    requests: createRequestJournal(),
                    store: new MeetingStore(),
                    client: meetings,
                })
            );
            if (saved?.skipped.length) {
                logger.warn(
                    { request: request.id, skipped: saved.skipped.length },
                    "Some meeting answers changed before confirmation. Check their receipts with listen --confirm-relayed."
                );
            }
        } catch (error) {
            logger.warn(
                { request: request.id, error },
                "The window saved the confirmation. Recover it in Meetings with listen --confirm-relayed."
            );
        }
    }
    return result;
}

export function registerRequestCommand(program: Command): void {
    const request = program
        .command("request")
        .description("Inspect, present or withdraw a person request (every subcommand prints JSON)");
    request.command("list").action(async () => {
        const remote = await callRunningService("requests.list", {});
        out.result(remote.called ? remote.value : createRequestJournal().list({ limit: 100 }));
    });
    request
        .command("show")
        .argument("<id>")
        .action(async (id: string) => {
            const remote = await callRunningService("requests.get", { id });
            out.result(remote.called ? remote.value : createRequestJournal().get(id));
        });
    request
        .command("withdraw")
        .argument("<id>")
        .action(async (id: string) => {
            const remote = await callRunningService("requests.withdraw", { id });
            out.result(remote.called ? remote.value : await createRequestJournal().withdraw(id));
        });
    request
        .command("open")
        .argument("<id>")
        .action(async (id: string) => {
            refuseHostEffectInTest("request worker", "Inject a worker launcher in tests.");
            const remote = await callRunningService("requests.get", { id });
            if (!(remote.called ? remote.value : createRequestJournal().get(id))) {
                throw new Error(`Request ${id} does not exist.`);
            }
            // `--` ends the options, so an id such as `--help` reaches the worker as the id.
            spawnToolDetached(["genesis-tools", "request", "run", "--from-notification", "--", id], { reparent: true });
            // The worker opens the window by itself; this command only knows that it started one.
            out.result({ id, workerStarted: true });
        });
    request
        .command("waiting")
        .description("Open one window that lists every waiting request; Done answers the ticked ones")
        .action(() => {
            refuseHostEffectInTest("request worker", "Inject a worker launcher in tests.");
            // A click is killed after 30 s, so a detached worker shows the list and records the answers.
            spawnToolDetached(["genesis-tools", "request", "run-waiting"], { reparent: true });
            out.result({ workerStarted: true });
        });
    request.command("run-waiting", { hidden: true }).action(async () => {
        const client = await ensureGenesisToolsService();
        try {
            // Every waiting request, whatever its age: `requests.list` returns the newest 100 of any state, so an older
            // request that still waits was missing from the list once 100 newer ones were posted.
            const journal = createRequestJournal();
            out.result(
                await presentWaitingRequests({
                    views: journal.pending(),
                    journal,
                    show: async (request) => {
                        const shown = await client.call<ActionOutcome<unknown>>(
                            "actions.run",
                            { id: "person.showWindow", args: { ...request, takesFocus: true } },
                            { timeoutMs: serviceActionClientTimeoutMs(person.actions.showWindow.timeoutMs) }
                        );
                        return shown.status === "ran"
                            ? requestOutcomeSchema.parse(shown.value)
                            : {
                                  id: request.id,
                                  status: "unreachable",
                                  reason:
                                      shown.skipped.map((skip) => skip.reason).join("; ") ||
                                      "No request surface could run.",
                              };
                    },
                })
            );
        } finally {
            client.close();
        }
    });
    request
        .command("run")
        .argument("<id>")
        .addOption(new Option("--from-notification", "open the window named by a notification click").hideHelp())
        .action(async (id: string, options: { fromNotification?: boolean }) => {
            const client = await ensureGenesisToolsService();
            try {
                const view = requestViewSchema.nullable().parse(await client.call("requests.get", { id }));
                if (!view) {
                    throw new Error(`Request ${id} does not exist.`);
                }
                if (!options.fromNotification && view.outcome.status === "pending" && id.startsWith("relayed:")) {
                    const { relay } = personConfigSchema.parse(await client.call("config.get", { path: "person" }));
                    const ms = relay.batchSeconds * 1000;
                    const remaining = Math.min(ms, Date.parse(view.request.createdAt) + ms - Date.now());
                    if (remaining > 0) {
                        await Bun.sleep(remaining);
                    }
                    // presentPostedRequest rereads the journal under the claim. A superseded worker exits silently.
                }
                out.result(
                    await presentPostedRequest({
                        view,
                        journal: createRequestJournal(),
                        openWindow: options.fromNotification
                            ? (target) =>
                                  // A click has no terminal and is killed after 30 s: it never builds a missing part.
                                  client.call<ActionOutcome<unknown>>(
                                      "windows.open",
                                      { ...target, fix: "skip" },
                                      {
                                          timeoutMs: serviceActionClientTimeoutMs(windows.actions.open.timeoutMs),
                                      }
                                  )
                            : undefined,
                        showRequest: (request) => showRequestWindow(client, request, options.fromNotification === true),
                    })
                );
            } finally {
                client.close();
            }
        });
}
