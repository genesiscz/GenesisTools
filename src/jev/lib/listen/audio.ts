import { isInteractive, suggestEnumFlag } from "@genesiscz/utils/cli";
import { ui } from "@genesiscz/utils/cli/ui";

export { pumpAudio, showOnCapsule } from "@genesiscz/utils/macos/voice-capsule-feed";

/**
 * `--capsule on|off`. On by default only when there is a live microphone and a terminal watching:
 * a piped run, a transcript replay or a file source has nobody in front of the screen, and an
 * overlay nobody sees is pure idle cost.
 */
export function resolveCapsule(options: { capsule?: string | boolean; pcmIn?: string }): boolean | undefined {
    const raw = options.capsule;
    if (raw === "off") {
        return false;
    }

    if (raw === "on" || raw === true) {
        return true;
    }

    if (typeof raw === "string") {
        ui.err(suggestEnumFlag("tools jev listen", "--capsule", ["on", "off"]));
        process.exitCode = 1;
        return undefined;
    }

    return (options.pcmIn ?? "mic") === "mic" && isInteractive();
}
