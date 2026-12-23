import { readFile } from "node:fs/promises";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import { MeetingStore } from "@genesiscz/utils/meetings/record";
import type { Command } from "commander";
import { recordOf } from "../lib/service/handlers";
import { fail } from "../lib/shared";
import { hasClockStep, type SoundClock } from "../lib/sound-clock";
import { recheckSoundClocks, type SoundRecheck } from "../lib/sound-recheck";
import { applyLocalSourceAudio, planLocalSourceAudio } from "../lib/source-audio-backfill";
import { sourceAudioPlanSchema } from "../lib/source-audio-discovery";

function shiftText(clock: Pick<SoundClock, "sources"> | undefined): string {
    const shifts = Object.entries(clock?.sources ?? {}).map(
        ([source, one]) => `${source} ${one.correctionSec.toFixed(2)} s`
    );
    return shifts.join(", ") || "not measured";
}

export function printClocks(result: SoundRecheck): void {
    out.println(`Compared ${result.checked} recordings of ours with the sound of their source.`);

    for (const { meeting, clock, moved } of result.meetings) {
        const tracks = Object.entries(moved).map(([source, by]) => `${source} moves by ${by.toFixed(2)} s`);
        const reasons = [...(hasClockStep(clock) ? ["the source stopped and went on"] : []), ...tracks];
        out.println(`  ${meeting}: ${reasons.join(", ")}`);
        out.println(`    from the start: ${shiftText(clock)}`);

        for (const step of clock.later ?? []) {
            const lost = step.lostFrom ? `our sound since ${step.lostFrom} has no place` : "the next joined recording";
            out.println(`    from ${step.from}: ${shiftText(step)} (${lost})`);
        }
    }

    for (const { meeting, reason } of result.skipped) {
        out.println(`  not compared, ${meeting}: ${reason}`);
    }

    if (result.meetings.length > 0 && !result.applied) {
        out.println("Nothing was written. Add --apply to save these clocks.");
    } else if (result.backup) {
        out.println(`The clocks are saved. The old ones: ${result.backup}`);
    }
}

export function registerAudioCommands(program: Command): void {
    const audio = program.command("audio").description("Permanent local source audio and explicit backfill");
    audio
        .command("plan")
        .description("Read-only reconciliation of provider, legacy and owned media; prints an apply plan as JSON")
        .action(async () => out.result(await planLocalSourceAudio()));
    audio
        .command("apply")
        .argument("<plan>", "JSON file produced by audio plan; revalidated before copying")
        .description("Explicitly preserve the reconciled files without modifying provider or legacy originals")
        .action(async (file: string) => {
            const plan = sourceAudioPlanSchema.parse(SafeJSON.parse(await readFile(file, "utf8")));
            out.result(await applyLocalSourceAudio({ plan }));
        });
    audio
        .command("clock")
        .argument("[meeting]", "meeting id, a unique prefix, last, or wisprflow:<id>; every meeting when absent")
        .description(
            "Find recordings whose own tracks play the wrong seconds: a track lies beside the source's sound, or the source stopped and went on"
        )
        .option("--apply", "save the measured clock of those recordings, after a backup of the old one")
        .option("--json", "print the clocks as JSON")
        .action(async (meeting: string | undefined, opts: { apply?: boolean; json?: boolean }) => {
            try {
                const store = new MeetingStore();
                const result = await recheckSoundClocks({
                    store,
                    records: meeting ? [recordOf(store, meeting)] : store.list(),
                    ...(opts.apply ? { apply: true } : {}),
                });

                if (opts.json) {
                    out.result(result);
                } else {
                    printClocks(result);
                }
            } catch (error) {
                fail(error);
            }
        });
}
