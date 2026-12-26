import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { MeetingsConfigStore } from "@genesiscz/utils/meetings/config";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import { yieldAtLeast } from "@genesiscz/utils/process/priority";
import { planVoiceRound } from "./voice-plan";
import { VoiceRounds } from "./voice-round";

/** What `nice` uses by default, as for the run itself (`worker.ts`). */
const NICE = 10;

/**
 * Looks for the meetings that the open round of changed voices reaches, in its own process (started by `execute.ts`): it
 * reads every meeting, which would stop the service from answering for seconds. The plan is the last line on stdout.
 */
if (import.meta.main) {
    yieldAtLeast(NICE);
    const { round, usable } = new VoiceRounds().read();

    if (!round) {
        throw new Error("No round of changed voices is open.");
    }

    const plan = await planVoiceRound({
        store: new MeetingStore(),
        config: await new MeetingsConfigStore().read(),
        round,
        ...(usable ? { known: usable } : {}),
    });
    out.println(SafeJSON.stringify(plan, { strict: true }));
    await out.flush();
    process.exit(0);
}
