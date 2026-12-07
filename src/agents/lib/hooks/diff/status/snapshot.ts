import type { WatchDriverId } from "@genesiscz/utils/fs/watch-driver/registry";
import { callWorktreeSnapshot, requestServiceStart } from "@genesiscz/utils/genesis-tools/worktree/thin-client";
import type { SnapshotModeSettings, StatusArm, StatusCost, StatusModeModule } from "./types";

/**
 * One arm per driver, id `snapshot:<driver>`. `observe` is one `worktree.snapshot` call with the mark this arm left at
 * pre as `since`. A missing service also asks for a detached start. Every failure and every `unavailable` answer is
 * passed on as `unavailable` with its reason, so the hooks use Git. `changed` is recorded by the service and filters
 * nothing in this version.
 *
 * `cpuMs` is the hook's CPU for the call plus, on an answer, the CPU the service spent on it (`serviceCpuMs`, its git
 * children included). The service's CPU outside a call (the watcher) is not in it. `serviceCpuShared` passes on the
 * service's word that other work ran beside the call, so its share may hold some of theirs.
 *
 * `serviceDir` is for a test with an isolated service; the hooks never pass it.
 */
export function snapshotArm(
    driver: WatchDriverId,
    settings: SnapshotModeSettings,
    options: { serviceDir?: string } = {}
): StatusArm {
    return {
        id: `snapshot:${driver}`,
        mode: "snapshot",
        async observe(request) {
            const client = process.cpuUsage();
            const call = await callWorktreeSnapshot(
                {
                    root: request.root,
                    driver,
                    fenceMs: settings.fenceMs,
                    releaseIdleMs: settings.releaseIdleMinutes * 60_000,
                    ...(request.mark ? { since: request.mark } : {}),
                },
                { deadlineMs: settings.deadlineMs, ...(options.serviceDir ? { dir: options.serviceDir } : {}) }
            );
            // The hook's own CPU for the call. Nothing else runs in the hook while it waits: the arms are read one by one.
            const used = process.cpuUsage(client);
            const base: StatusCost = {
                cpuMs: (used.user + used.system) / 1000,
                wallMs: call.wallMs,
                gitSpawns: 0,
                serviceCpuMs: null,
                fullStatus: false,
            };

            if (!call.ok) {
                if (call.reason === "no-service" && !request.readOnly) {
                    requestServiceStart(options.serviceDir ? { dir: options.serviceDir } : {});
                }

                return { state: "unavailable", reason: call.reason, cost: base };
            }

            const result = call.result;

            if (result.state !== "ok") {
                return { state: "unavailable", reason: result.reason, cost: base };
            }

            return {
                state: "ok",
                view: { head: result.head, entries: result.entries },
                mark: result.mark,
                source: result.source,
                // `cpuMs` counts both processes, as the Git arms count their git child: the CPU this answer cost.
                cost: {
                    ...base,
                    cpuMs: base.cpuMs + result.cost.cpuMs,
                    serviceCpuMs: result.cost.cpuMs,
                    ...(result.cost.cpuShared === undefined ? {} : { serviceCpuShared: result.cost.cpuShared }),
                    fullStatus: result.cost.fullStatus,
                },
            };
        },
    };
}

export const snapshotMode: StatusModeModule<SnapshotModeSettings> = {
    primary: (settings) => snapshotArm(settings.driver, settings),
    variants: (settings) => settings.shadowDrivers.map((driver) => snapshotArm(driver, settings)),
};
