import { existsSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { toolCommand } from "@genesiscz/utils/cli/tool-command";
import { formatNamed } from "@genesiscz/utils/recording-editor/formats";
import { recordingItemId } from "@genesiscz/utils/recording-editor/item-ids";
import { z } from "zod";
import { changeJsonFile, type ReadRow, readEach, readJsonFile, underLock, writeJsonFile } from "../json-file";
import { clipsDir } from "../paths";
import { slugOf } from "../slug";
import {
    type Compilation,
    compilationSchema,
    type Entry,
    FIRST_DEFAULTS,
    LOUDNESS_LUFS,
    type Plan,
    planSchema,
} from "./types";

export const compilationDir = (id: string, ...parts: string[]): string => join(clipsDir("compilations", id), ...parts);
const planPath = (id: string) => compilationDir(id, "compilation.json");
const stepsPath = (id: string) => compilationDir(id, "steps.json");

/** So many changes of a plan can be taken back. */
export const MOST_STEPS = 16;

const stepsSchema = z.object({
    version: z.literal(1),
    /** Which of `steps` the plan stands at. */
    at: z.number().int().nonnegative(),
    /** The plan after each change. The first one is where the undo ends, so nothing names it. */
    steps: z.array(z.object({ say: z.string(), plan: planSchema })),
});
type Steps = z.infer<typeof stepsSchema>;

/** The compilation whose joined movie this is, by its folder, or null. */
export const compilationOf = (movie: string): string | null =>
    dirname(dirname(movie)) === clipsDir("compilations") ? basename(dirname(movie)) : null;

export function readCompilation(id: string): Compilation {
    const compilation = readJsonFile(planPath(id), compilationSchema);

    if (!compilation) {
        throw new Error(`No compilation ${id}. List them with: ${toolCommand("clips compilation list")}`);
    }

    return compilation;
}

export const hasCompilation = (id: string): boolean => existsSync(planPath(id));

/** Every compilation, the one that was changed last first, or why its file cannot be read. */
export function compilationRows(): ReadRow<Compilation>[] {
    const root = clipsDir("compilations");
    const ids = existsSync(root) ? readdirSync(root).filter((id) => existsSync(planPath(id))) : [];
    const changedAt = (row: ReadRow<Compilation>) => (row.ok ? row.value.updatedAt : "");
    return readEach(ids.map(planPath), (path) => readJsonFile(path, compilationSchema)).sort((a, b) =>
        changedAt(b).localeCompare(changedAt(a))
    );
}

export const planOf = (compilation: Plan): Plan => planSchema.parse(compilation);

export const newEntry = (clipId: string): Entry => ({
    id: recordingItemId("e"),
    clipId,
    trim: null,
    note: null,
    transition: null,
    captions: null,
});

const FIRST_TITLE = "New video";
/** Titles that nobody wrote. The second one was the first title until 2027. */
const UNNAMED = [FIRST_TITLE, "New compilation", ""];

/** Whether a person or an agent gave the video its title. */
export const isNamed = (title: string): boolean => !UNNAMED.includes(title.trim());

function freeId(title: string): string {
    const name = slugOf(title).slice(0, 48).replace(/-+$/u, "") || "compilation";

    for (let n = 1; ; n++) {
        const id = n === 1 ? name : `${name}-${n}`;

        if (!existsSync(compilationDir(id))) {
            return id;
        }
    }
}

export function newCompilation({
    title = FIRST_TITLE,
    format,
    clipIds = [],
    defaults = FIRST_DEFAULTS,
}: {
    title?: string;
    format: string;
    clipIds?: readonly string[];
    defaults?: Plan["defaults"];
}): Compilation {
    const now = new Date().toISOString();
    const id = freeId(title);
    return changeJsonFile(planPath(id), compilationSchema, (saved) => {
        if (saved) {
            throw new Error(`There is a compilation ${id} already`);
        }

        return {
            version: 1 as const,
            id,
            title,
            format: formatNamed(format).id,
            entries: clipIds.map(newEntry),
            defaults,
            loudness: { lufs: LOUDNESS_LUFS },
            createdAt: now,
            updatedAt: now,
        };
    });
}

const same = (a: Plan, b: Plan): boolean => Bun.deepEquals(planOf(a), planOf(b));

/**
 * The steps as they lead to this plan. The steps are written before the plan, so after a write of the plan that did not
 * finish the plan is the neighbour of the standing step. A plan that another way changed starts a new row of steps.
 */
function stepsTo(id: string, plan: Plan): Steps {
    const saved = readJsonFile(stepsPath(id), stepsSchema);
    const at = saved ? [0, -1, 1].map((by) => saved.at + by).find((n) => isPlanOf(saved.steps[n], plan)) : undefined;
    return saved && at !== undefined
        ? { ...saved, at }
        : { version: 1, at: 0, steps: [{ say: "", plan: planOf(plan) }] };
}

const isPlanOf = (step: Steps["steps"][number] | undefined, plan: Plan): boolean =>
    step !== undefined && same(step.plan, plan);

export interface StepNames {
    undo: string | null;
    redo: string | null;
}

/** What Undo would take back and Redo would bring again, as a person reads it. */
export function stepNames(compilation: Compilation): StepNames {
    const { at, steps } = stepsTo(compilation.id, compilation);
    return { undo: at > 0 ? (steps[at]?.say ?? null) : null, redo: steps[at + 1]?.say ?? null };
}

/** Changes the plan as one step of the undo. A change that changes nothing is no step. */
export function changePlan(id: string, { say, change }: { say: string; change(plan: Plan): Plan }): Compilation {
    return underLock(planPath(id), () => {
        const now = readCompilation(id);
        const next = planSchema.parse(change(planOf(now)));

        if (same(now, next)) {
            return now;
        }

        const { at, steps } = stepsTo(id, now);
        const kept = [...steps.slice(0, at + 1), { say, plan: next }].slice(-(MOST_STEPS + 1));
        writeJsonFile(stepsPath(id), stepsSchema, { version: 1, at: kept.length - 1, steps: kept });
        return savePlan(now, next);
    });
}

const savePlan = (now: Compilation, plan: Plan): Compilation =>
    writeJsonFile(planPath(now.id), compilationSchema, { ...now, ...plan, updatedAt: new Date().toISOString() });

function goStep(id: string, by: -1 | 1): Compilation {
    return underLock(planPath(id), () => {
        const now = readCompilation(id);
        const { at, steps } = stepsTo(id, now);
        const step = steps[at + by];

        if (!step) {
            throw new Error(by < 0 ? "There is nothing to take back" : "There is nothing to do again");
        }

        writeJsonFile(stepsPath(id), stepsSchema, { version: 1, at: at + by, steps });
        return savePlan(now, step.plan);
    });
}

export const undoPlan = (id: string): Compilation => goStep(id, -1);
export const redoPlan = (id: string): Compilation => goStep(id, 1);

/** Notes what a build made. It is no step of the undo, because nothing that a person decided changes. */
export const noteBuilt = (
    id: string,
    change: (now: Compilation) => Partial<Pick<Compilation, "built" | "writing">>
): Compilation =>
    changeJsonFile(planPath(id), compilationSchema, (saved) => {
        const now = saved ?? readCompilation(id);
        return { ...now, ...change(now) };
    });
