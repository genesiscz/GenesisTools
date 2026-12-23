import { createHash } from "node:crypto";
import { CONTROL_PLANS_FILE, DEFAULT_CONTROL_MEMORY, loadJevSettings } from "@genesiscz/utils/ai/evaluation/settings";
import { logger } from "@genesiscz/utils/logger";
import { Storage } from "@genesiscz/utils/storage";
import { z } from "zod";
import { foldText, plainWords } from "./live-risk";
import { readStep, type ScriptStep } from "./live-script";

const log = logger.child({ component: "control:memory" });

const FILE = CONTROL_PLANS_FILE.name;
const FILE_TTL = "365 days";
const PLAN_LIMIT = 300;
const PLAN_DAYS = 90;
/** Without a proof, this many equal lists for the same window text make a plan. */
const EQUAL_LISTS = 2;

/** A step that ran, and how its switch was right before it. */
export interface KnownStep {
    line: string;
    was?: boolean;
}
export interface PlanRequest {
    goal: string;
    /** Bundle identifier, or the name of an app without one. */
    app: string;
    /** Everything the planner would read. */
    prompt: string;
    /** Code checks the result at the end, and not only the word of the planner. */
    isProvable: boolean;
}

/**
 * The lists of steps that did a goal before. The same goal runs again without a model, and a step that does not fit
 * gives the rest to the planner, as in every other run.
 */
export interface PlanMemory {
    recall(request: PlanRequest): Promise<KnownStep[] | undefined>;
    /** These steps did the whole goal, and none of them failed. */
    keep(request: PlanRequest, steps: KnownStep[]): Promise<void>;
    /** A step of the remembered list did not fit. */
    forget(request: PlanRequest): Promise<void>;
}

const storedPlan = z.object({
    /** Digest of what the planner read when it wrote this list. */
    prompt: z.string(),
    steps: z.array(z.object({ line: z.string(), was: z.boolean().optional() })).min(1),
    /** Equal lists in a row for this prompt. */
    equal: z.number().int().positive(),
    proven: z.boolean(),
    /** The goal itself names all that the steps touch, so the list does not depend on what else the window shows. */
    given: z.boolean(),
    usedAt: z.number(),
});
const storedPlans = z.object({ version: z.literal(1), plans: z.record(z.string(), storedPlan) });
type StoredPlans = z.infer<typeof storedPlans>;

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

const named = ({ name, nth }: { name: string; nth?: number }) => (nth === undefined ? [name] : [name, `#${nth}`]);

/**
 * The names a step depends on. Nothing for a step that is not kept: a typed text, a place in one picture, or a line
 * that holds text of the window (`expect`, `when`, `scroll … until`, a window title).
 */
function namesOf(step: ScriptStep): string[] | undefined {
    switch (step.op) {
        case "click":
        case "show":
            return named(step.target);
        case "open":
            return [step.app];
        case "menu":
            return step.path.slice(-1);
        case "scroll":
            if (step.until !== undefined) {
                return undefined;
            }

            return step.target ? named(step.target) : [];
        case "key":
            // The goal rarely names a key, so its meaning depends on the window.
            return [`key ${step.key}`];
        case "drag":
            return "name" in step.from && "name" in step.to ? [...named(step.from), ...named(step.to)] : undefined;
        default:
            return undefined;
    }
}

/** Undefined when this list must not be kept. Else whether the goal names everything in it. */
export function readKnown(goal: string, steps: KnownStep[]): { given: boolean } | undefined {
    const said = plainWords(goal);
    let given = true;
    for (const { line } of steps) {
        const step = readStep(line);
        const names = step && namesOf(step);
        if (!names) {
            return undefined;
        }
        given &&= names.every(
            (name) => !name.startsWith("#") && plainWords(name).trim() !== "" && said.includes(plainWords(name))
        );
    }

    return steps.length > 0 ? { given } : undefined;
}

/** Without the last lines that only read: a run with a proof in code does not need them, and they hold text of the window. */
function withoutLastExpects(steps: KnownStep[]): KnownStep[] {
    return steps.slice(0, steps.findLastIndex(({ line }) => readStep(line)?.op !== "expect") + 1);
}

function openPlans(value: unknown): StoredPlans["plans"] {
    return storedPlans.safeParse(value).data?.plans ?? {};
}

/** Signs and symbols stay: "-5" and "5" are two goals. Only case, accents, spaces and a final period do not count. */
const sameGoal = (goal: string) =>
    foldText(goal)
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[.!]+$/, "");

const keyOf = ({ goal, app }: PlanRequest) => digest(`${app}\n${sameGoal(goal)}`);

/** In a file only this user can read. It holds names of controls, and neither the goal nor a text that was typed. */
export function filePlanMemory(storage = new Storage(CONTROL_PLANS_FILE.tool), now = Date.now): PlanMemory {
    /** Out of use for too long, or saved with a line that is no longer kept. */
    const isStale = (plan: StoredPlans["plans"][string]) =>
        plan.usedAt <= now() - PLAN_DAYS * 86_400_000 || !readKnown("", plan.steps);

    async function isOn() {
        if (((await loadJevSettings()).control?.memory ?? DEFAULT_CONTROL_MEMORY) === "on") {
            return true;
        }
        await storage.deleteCacheFile(FILE);
        return false;
    }

    async function change(update: (plans: StoredPlans["plans"]) => void) {
        try {
            await storage.atomicUpdate<StoredPlans>(
                FILE,
                (current) => {
                    const plans = openPlans(current);
                    update(plans);
                    const fresh = Object.entries(plans)
                        .filter(([, plan]) => !isStale(plan))
                        .sort(([, a], [, b]) => b.usedAt - a.usedAt)
                        .slice(0, PLAN_LIMIT);
                    return { version: 1, plans: Object.fromEntries(fresh) };
                },
                { mode: 0o600 }
            );
        } catch (error) {
            // The run is over and right. A full disk costs only the next model call.
            log.warn({ error }, "a plan was not kept");
        }
    }

    return {
        async recall(request) {
            if (!(await isOn())) {
                return undefined;
            }
            const plans = openPlans(await storage.getCacheFile(FILE, FILE_TTL));
            const key = keyOf(request);
            const plan = plans[key];
            if (Object.values(plans).some(isStale)) {
                // Every write drops the stale lists.
                await change(() => {});
            }

            if (!plan || isStale(plan)) {
                return undefined;
            }
            const isSame = plan.prompt === digest(request.prompt);
            const isSure = isSame && (plan.proven || plan.equal >= EQUAL_LISTS);
            if (!isSure && !(plan.given && plan.proven && request.isProvable)) {
                return undefined;
            }

            // A list that runs is in use, also when the run does not write it again.
            await change((saved) => {
                if (saved[key]) {
                    saved[key].usedAt = now();
                }
            });
            return plan.steps;
        },
        async keep(request, done) {
            const steps = request.isProvable ? withoutLastExpects(done) : done;
            const known = readKnown(request.goal, steps);
            if (!known || !(await isOn())) {
                return;
            }
            const prompt = digest(request.prompt);
            await change((plans) => {
                const key = keyOf(request);
                const before = plans[key];
                const isEqual =
                    before?.prompt === prompt &&
                    before.steps.map(({ line }) => line).join("\n") === steps.map(({ line }) => line).join("\n");
                plans[key] = {
                    prompt,
                    steps,
                    equal: isEqual ? before.equal + 1 : 1,
                    proven: request.isProvable || (isEqual && before.proven),
                    given: known.given,
                    usedAt: now(),
                };
            });
        },
        async forget(request) {
            await change((plans) => {
                delete plans[keyOf(request)];
            });
        },
    };
}
