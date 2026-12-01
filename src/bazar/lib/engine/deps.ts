import type { EngineDeps } from "@app/bazar/lib/engine/types";
import { createStepContext } from "@app/bazar/lib/pipeline/context";
import { runRead } from "@app/bazar/lib/pipeline/run-read";
import { classify } from "@app/bazar/lib/profiles/engine";
import { PROFILES } from "@app/bazar/lib/profiles/index";
import { SOURCES } from "@app/bazar/lib/sources/index";
import { BAZAR_VERSION } from "@app/bazar/lib/version";
import { dispatchNotificationReport } from "@genesiscz/utils/notifications";

/** The real table: package A's sources and runRead, package C's profiles and classifier, the shared dispatcher. */
export function defaultEngineDeps(): EngineDeps {
    return {
        sources: SOURCES,
        profiles: PROFILES,
        runRead,
        classify,
        context: ({ source, config, pacing, signal, recorder, runId, timeoutMs }) =>
            createStepContext({
                source: source.id,
                pacing: { ...source.defaults.pacing, ...config.pacing },
                store: pacing,
                signal,
                recorder,
                runId,
                timeoutMs,
            }),
        dispatch: dispatchNotificationReport,
        toolVersion: BAZAR_VERSION,
    };
}
