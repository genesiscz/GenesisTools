import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { escapeMarkdown } from "@genesiscz/utils/markdown/escape";
import type { Control } from "./live-page";
import { hidePicture } from "./live-privacy";
import type { VisionFrame } from "./live-vision";
import type { ComputerState } from "./session";

const MARK_PRESET = "review-red";
/** Pixels between a control and its mark. */
const MARGIN = 6;

interface Mark {
    x: number;
    y: number;
    w: number;
    h: number;
}
interface GuideStep {
    text: string;
    picture?: Buffer;
}
interface Draft {
    text: string;
    view?: { state: ComputerState; frame: VisionFrame; marks: Map<string, Mark> };
}
export type GuideResult = { file: string; steps: number; pictures: number } | { error: string };

function has(error: unknown, code: string) {
    return error instanceof Error && "code" in error && error.code === code;
}

/** A run as a page that a person can follow: one line for each step, with a picture that marks its control. */
export class Guide {
    private readonly steps: GuideStep[] = [];
    private draft: Draft = { text: "" };

    private constructor(private readonly folder: string) {}

    /** Refuses a folder with files in it before anything is pressed, so no guide replaces another one. */
    static async in(folder: string) {
        const files = await readdir(folder).catch((error: unknown) => {
            if (has(error, "ENOENT")) {
                return [];
            }
            throw error;
        });
        if (files.length > 0) {
            throw new Error(`The folder for the guide is not empty: ${folder}`);
        }

        return new Guide(folder);
    }

    begin(text: string) {
        this.draft = { text };
    }

    /** The step is about to use this control. A second control of the same step goes into the same picture. */
    async mark({ name, nth, row: { bounds } }: Control, state: ComputerState, take: () => Promise<VisionFrame>) {
        const { screenshot, window } = state;
        if (!screenshot || !bounds) {
            return;
        }
        this.draft.view ??= { state, frame: await take(), marks: new Map() };
        if (this.draft.view.state !== state) {
            return;
        }
        const scale = { x: screenshot.width / window.width, y: screenshot.height / window.height };
        this.draft.view.marks.set(`${name} ${nth}`, {
            x: (bounds.x - window.x) * scale.x - MARGIN,
            y: (bounds.y - window.y) * scale.y - MARGIN,
            w: bounds.width * scale.x + 2 * MARGIN,
            h: bounds.height * scale.y + 2 * MARGIN,
        });
    }

    /** The step was done. A step that was put down leaves no trace in the guide. */
    async keep() {
        const { text, view } = this.draft;
        this.steps.push({ text, ...(view ? { picture: await this.draw(view, this.steps.length + 1) } : {}) });
    }

    private async draw({ state, frame, marks }: NonNullable<Draft["view"]>, number: number) {
        const { renderAnnotationPlan } = await import("@genesiscz/utils/image/render-plan");
        const open = await hidePicture(frame, state);
        const { png } = await renderAnnotationPlan({
            input: Buffer.from(open.frame.bytes),
            preset: MARK_PRESET,
            offImage: "warn",
            annotations: [...marks.values()].map((rect, i) => ({
                kind: "box" as const,
                rect,
                ...(i === 0 ? { label: { text: String(number) } } : {}),
            })),
        });
        return png;
    }

    /** The run is over by now, so a full disk must not hide what it did. */
    async save({ title, app, answer }: { title: string; app: string; answer?: string }): Promise<GuideResult> {
        try {
            await mkdir(this.folder, { recursive: true });
            const lines = [
                `# ${escapeMarkdown(title.replace(/\s+/g, " "))}`,
                `In ${escapeMarkdown(app)}.`,
                ...(answer ? [escapeMarkdown(answer)] : []),
            ];
            for (const [i, { text, picture }] of this.steps.entries()) {
                lines.push(`${i + 1}. ${escapeMarkdown(text)}`);
                if (picture) {
                    const name = `step-${i + 1}.png`;
                    await writeFile(join(this.folder, name), picture, { flag: "wx" });
                    lines.push(`   ![Step ${i + 1}](${name})`);
                }
            }
            const file = join(this.folder, "guide.md");
            await writeFile(file, `${lines.join("\n\n")}\n`, { flag: "wx" });
            return { file, steps: this.steps.length, pictures: this.steps.filter(({ picture }) => picture).length };
        } catch (error) {
            return { error: error instanceof Error ? error.message : "The guide was not written" };
        }
    }
}
