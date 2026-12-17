import {
    ANNOTATION_PRESETS,
    annotatedOutputFormat,
    encodeImage,
    isPresetName,
    loadAnnotationPlanValue,
    renderAnnotationPlan,
    WEBP_LOSSLESS_QUALITY,
} from "@genesiscz/utils/image";
import { logger, out } from "@genesiscz/utils/logger";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import type { Command } from "commander";
import pc from "picocolors";

function defaultOutputPath(input: string): string {
    return input.replace(/(\.[a-z0-9]+)?$/i, "-annotated.png");
}

export function registerDrawCommand(program: Command): void {
    program
        .command("draw <image>")
        .description(
            'Draw annotations onto an existing image from a plan — highlight (rounded-rect outline), box, ellipse, arrow, label, blur (redact), crop (applied last), grid (coordinate finder).\nCoordinates are NATURAL IMAGE PIXELS. Works on any capture source (playwright, peekaboo, screencapture) — annotation is post-processing.\nPlan: {annotations: [{kind: "highlight", rect: {x,y,w,h}, preset?, label: {text: "…", position?, offset?, leader?}}], preset?} or a bare annotations array.\nLabel positions: top-left (default), top-right, top, bottom-left, bottom-right, bottom, left, right, inside; a label that would leave the image or cover an earlier label moves to the next free position.\nA highlight, box or ellipse past an edge is drawn clipped with a warning; one wholly outside the image fails (exit 1) and nothing is written.\nThe output extension sets the format: .png, or lossless .webp; any other extension is refused before anything is written.'
        )
        .requiredOption(
            "--annotate <json-or-path>",
            "inline JSON (starts with { or [) or a plan file: .json, .jsonc (comments allowed) or .ts (export default defineAnnotations({...}) from @genesis-tools/annotate)"
        )
        .option(
            "--out <path>",
            "output path, .png or .webp (lossless) by its extension (default <input>-annotated.png, or the plan's output field)"
        )
        .option(
            "--in-place",
            "overwrite the input image in its own format, .png or .webp (the original is NEVER mutated without this)"
        )
        .option(
            "--preset <name>",
            `style preset: ${Object.keys(ANNOTATION_PRESETS).join(" | ")} (overrides the plan's preset)`
        )
        .option("--json", "machine-readable result JSON on stdout")
        .action(
            async (
                image: string,
                opts: { annotate: string; out?: string; inPlace?: boolean; preset?: string; json?: boolean }
            ) => {
                if (opts.inPlace && opts.out) {
                    logger.error("--in-place and --out are mutually exclusive");
                    process.exit(1);
                }

                if (opts.preset !== undefined && !isPresetName(opts.preset)) {
                    logger.error(
                        `unknown preset "${opts.preset}" — valid: ${Object.keys(ANNOTATION_PRESETS).join(", ")}`
                    );
                    process.exit(1);
                }

                if (!(await Bun.file(image).exists())) {
                    logger.error(`image not found: ${image}`);
                    process.exit(1);
                }

                try {
                    const plan = await loadAnnotationPlanValue(opts.annotate);
                    const preset = opts.preset && isPresetName(opts.preset) ? opts.preset : plan.preset;
                    const output = opts.inPlace ? image : (opts.out ?? plan.output ?? defaultOutputPath(image));
                    const format = annotatedOutputFormat(output);
                    const result = await renderAnnotationPlan({ input: image, annotations: plan.annotations, preset });
                    const encoded = await encodeImage(result.png, format, { quality: WEBP_LOSSLESS_QUALITY });
                    atomicWriteFileSync(output, encoded);

                    if (opts.json) {
                        out.result({
                            ok: true,
                            input: image,
                            output,
                            format,
                            width: result.width,
                            height: result.height,
                            annotations: plan.annotations.length,
                            warnings: result.warnings,
                        });
                        return;
                    }

                    for (const warning of result.warnings) {
                        out.println(pc.yellow(`warning: ${warning}`));
                    }

                    out.println(
                        `${pc.green("annotated")} ${plan.annotations.length} annotation(s) ${result.width}x${result.height} -> ${pc.dim(output)}`
                    );
                } catch (error) {
                    logger.error(error instanceof Error ? error.message : String(error));
                    process.exit(1);
                }
            }
        );
}
