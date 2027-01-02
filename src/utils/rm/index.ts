import { existsSync } from "node:fs";
import { userInfo } from "node:os";
import { STAMP_FACETS, whoIsCallingHere } from "@genesiscz/utils/agent/caller-identity";
import { toRuntimeContext } from "@genesiscz/utils/agent/identity";
import { createTranscriptAnchor } from "@genesiscz/utils/agent/source-anchor";
import { spawnToolDetached } from "@genesiscz/utils/cli";
import { logger } from "@genesiscz/utils/logger";
import { loadRmConfig, type RmConfig } from "./config";
import { isInside } from "./paths";
import { listRmRequests } from "./requests";
import {
    defaultRuleContext,
    evaluateTarget,
    type RmCaller,
    type RmRuleContext,
    type RmTarget,
    type RmVerdict,
    resolveTarget,
} from "./rules";
import { listBatches, moveToTrash, type TrashBatch, type TrashPaths, trashHasEntries } from "./trash";

export * from "./admin";
export * from "./approval";
export * from "./aside";
export * from "./config";
export * from "./disk-reserve";
export * from "./item-facts";
export * from "./keepalive";
export * from "./ledger";
export * from "./measure";
export * from "./paths";
export * from "./presets";
export * from "./profiles";
export * from "./request-rules";
export * from "./request-state";
export * from "./request-store";
export * from "./requests";
export * from "./rules";
export * from "./temp-rule";
export * from "./trash";

export interface RmPlanItem {
    target: RmTarget;
    verdict: RmVerdict;
}

/**
 * Whether a pass that carries out a retention setting may move a path it planned. For a folder that no rule names, the
 * answer is the last rule, `default`: ask the owner. The setting (which folder, how old) is that answer already, and
 * nobody is there to ask. Every rule that found something (git tracks it, a repository is inside, only an administrator
 * may move it, a live cache) still keeps the path. Only for paths the pass itself selected by the owner's setting.
 */
export function retentionMayMove({ verdict }: RmPlanItem): boolean {
    return verdict.kind === "allow" || (verdict.kind === "ask" && verdict.rule === "default" && !verdict.stayInPlace);
}

/**
 * The caller, stamped the way the question log stamps an answer (the agent identity with the stamp facets, plus its
 * transcript anchor): agent, session and title, project, checkout, branch and commit. The model comes from the
 * identity's `model` facet, the session's transcript, as the failures log reads it, and the operating-system user
 * names a person. A run outside any agent is a person.
 */
export function rmCallerFromRuntime(now = Date.now()): RmCaller {
    const identity = whoIsCallingHere({ facets: [...STAMP_FACETS, "model"] });
    const poster = toRuntimeContext(identity);
    return {
        agent: poster.agent,
        sessionId: poster.sessionId,
        isInAgent: poster.isInAgent,
        sessionTitle: poster.sessionTitle,
        model: identity.model ?? null,
        project: poster.project,
        user: userInfo().username,
        aiAgent: poster.aiAgent,
        repoRoot: poster.repoRoot,
        branch: poster.branch,
        commitSha: poster.commitSha,
        worktreePath: poster.worktreePath,
        transcriptAnchor: createTranscriptAnchor({ context: poster, receivedAt: now }),
    };
}

/**
 * A verdict for each input. Duplicates collapse, and a path inside an input that is allowed is dropped, since
 * moving that folder moves it too. A path inside a refused or asked-about input keeps its own verdict.
 */
export function planRemoval(inputs: readonly string[], ctx: RmRuleContext): RmPlanItem[] {
    const plan: RmPlanItem[] = [];

    for (const input of inputs) {
        const target = resolveTarget(input, ctx.cwd);

        if (plan.some((item) => item.target.canonical === target.canonical)) {
            continue;
        }

        plan.push({ target, verdict: evaluateTarget(target, ctx) });
    }

    // A path inside an allowed folder goes with it, and so does an asked path inside an asked folder: one decision
    // covers both, and the inner path never names something the outer move already took. An allowed path inside an
    // asked folder stays; the run moves it before the asked folder is set aside.
    return plan.filter(
        (item) =>
            !plan.some(
                (outer) =>
                    outer.target.kind === "dir" &&
                    (outer.verdict.kind === "allow" || (outer.verdict.kind === "ask" && item.verdict.kind === "ask")) &&
                    isInside(item.target.canonical, outer.target.canonical)
            )
    );
}

/**
 * Whether the background drainer has work: a batch waits, the trash holds an orphan from a run that died, or a
 * request waits (the drainer's sweep closes the ones a rule covers or whose paths are gone).
 */
export function drainerNeeded(config: RmConfig, paths?: TrashPaths, requestsDir?: string): boolean {
    return (
        listBatches(paths).length > 0 ||
        trashHasEntries(config) ||
        listRmRequests({ dir: requestsDir }).some((request) => request.kind === "delete")
    );
}

/**
 * Starts the background drainer when it has work (`drainerNeeded`); a running drainer makes the new one exit at
 * once. Every `tools rm` run calls it, so leftovers never pile up and a request a rule covers never waits long.
 */
export function kickDrainer(config: RmConfig, paths?: TrashPaths): void {
    if (!drainerNeeded(config, paths)) {
        return;
    }

    const pid = spawnToolDetached(["rm", "drain", "--background"], { reparent: true });
    logger.debug({ pid }, "rm: drainer started");
}

/**
 * Starts the measurement pass of a new delete request in the background (`tools rm measure <id>`): the asking run
 * returns at once, and `tools rm approve` later reads the saved sizes instead of walking the trees again.
 */
export function startRmMeasurement(requestId: string): void {
    const pid = spawnToolDetached(["rm", "measure", requestId], { reparent: true });
    logger.debug({ pid, requestId }, "rm: measurement pass started");
}

/** Files that an app made or can get again go into the trash of `tools rm`, which empties itself after a while. */
export function toTrash(paths: readonly string[], rule: string): TrashBatch | null {
    const there = paths.filter((path) => existsSync(path));

    if (there.length === 0) {
        return null;
    }

    const config = loadRmConfig();
    const caller = rmCallerFromRuntime();
    const { cwd } = defaultRuleContext(config, caller, process.cwd());
    const targets = there.map((path) => ({ target: resolveTarget(path, cwd), rule }));
    const batch = moveToTrash(targets, { config, caller, graceMinutes: config.grace.otherMinutes });
    kickDrainer(config);
    logger.debug({ rule, batch: batch?.id, count: there.length }, "[rm] files moved to the trash");
    return batch;
}
