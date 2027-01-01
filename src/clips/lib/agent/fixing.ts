import { writeOps } from "../write-ops";
import type { AgentClip } from "./agent-clip";
import { type Changed, type ChangeOptions, makeChange } from "./change";
import type { SavedFinding } from "./checks";
import { readCheck } from "./checks/saved";
import { partsChange } from "./layouts";
import { tuning, writeTuning } from "./tuning";

function findingsNamed(clipId: string, names: readonly string[]): SavedFinding[] {
    const findings = readCheck(clipId);

    if (!findings) {
        throw new Error("Run check() first: it names what fix() can do");
    }

    return names.map((name) => {
        const finding = findings.find((item) => item.id === name);

        if (!finding) {
            const known = findings.map((item) => item.id).join(", ") || "none";
            throw new Error(`The last check has no ${name}. It has: ${known}`);
        }

        if (!finding.fix) {
            throw new Error(`${name} has no ready change. ${finding.advice ?? "Decide yourself what to do"}`);
        }

        return finding;
    });
}

/** Does what findings of the last check propose. */
export async function fixFindings(
    desk: Pick<AgentClip, "clip" | "tune" | "apply" | "refresh">,
    names: readonly string[],
    options: ChangeOptions = {}
): Promise<Changed> {
    const { clip } = desk;
    const findings = findingsNamed(clip.id, names);
    const did = `fixed ${findings.map((item) => item.id).join(", ")}`;
    // Several findings can have one repair: the steady layout answers a strip, a cut line and a restless picture.
    const own = new Map(
        findings.flatMap(({ look, tune, parts }) =>
            look || tune || parts ? [[Bun.inspect([look, tune, parts], { depth: 6 }), { look, tune, parts }]] : []
        )
    );
    const plans = [...own.values()].flatMap(({ look, tune, parts }) => [
        ...(look ? [tuning.look(look)] : []),
        ...(tune ? [tuning.set(tune.effect, tune.values)] : []),
        ...(parts ? [partsChange(parts)] : []),
    ]);
    const ops = findings.flatMap((item) => item.ops ?? []);

    if (plans.length === 0) {
        return desk.apply(ops, options, did);
    }

    if (plans.length === 1 && ops.length === 0) {
        return desk.tune({ ...plans[0], did }, options);
    }

    if (options.dry) {
        throw new Error("Try one finding at a time: these change the clip in more than one step");
    }

    const steps = plans.length + (ops.length > 0 ? 1 : 0);
    return makeChange({
        clip,
        did: `${did}, in ${steps} steps: undo() takes back one at a time`,
        options,
        write: async () => {
            const warnings: string[] = [];

            for (const plan of plans) {
                warnings.push(...(await writeTuning(clip.movie, plan)()));
            }

            if (ops.length > 0) {
                warnings.push(...(await writeOps(clip.movie, ops, did)));
            }

            return warnings;
        },
    });
}
