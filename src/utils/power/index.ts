/**
 * Power rules: gates that hold expensive work by configurable rules (`power` in the GenesisTools config), with
 * every hold said, logged and recorded in tools metrics. The shipped default holds nothing.
 * The hub door (method table, view) is `@genesiscz/utils/power/api`.
 */
export {
    BUILTIN_PRESETS,
    checkGateKey,
    GATE_FAMILIES,
    GATE_FAMILY_NAMES,
    type GateFamily,
    type GateId,
    type GateInfo,
    type GateKey,
    type GateKeyCheck,
    gateInfo,
    isBuiltinPreset,
    type KnownGateId,
    listGates,
    type RunnableGateId,
    type UngatedGateId,
} from "./catalog";
export {
    assumeNobodyThere,
    CONDITION_KEYS,
    CONDITIONS,
    type ConditionKey,
    conditionKeys,
    conditionSignals,
    conditionText,
    evaluateCondition,
} from "./conditions";
export {
    decide,
    describeHold,
    describeOrigin,
    describeVerdict,
    neededSignals,
    needsPower,
    OUTER_DECISION_TTL_MS,
    resolveRule,
} from "./decide";
export { describeEvent, diffSnapshots, type PowerEvent, type PowerEventKind, policyThresholds } from "./events";
export {
    type CheckOutcome,
    type CheckRunOutcome,
    decisionEnv,
    emptySnapshot,
    enforceGate,
    evaluateGate,
    exitCodeOf,
    failedSnapshot,
    type GatedResult,
    type GateRuntime,
    HELD_EXIT_CODE,
    POWER_METRICS_PROJECT,
    readOverrides,
    recordCheckRun,
    recordHookRun,
    recordPowerEvent,
    recordPowerSample,
    reportHold,
    runGated,
    wholeReadFailure,
} from "./gate";
export {
    PAUSE_SCOPES,
    parseConditionText,
    parsePauses,
    parsePolicy,
    policyRevision,
    withSeededGates,
} from "./policy";
export {
    applyOpsToRaw,
    createPowerStore,
    type PolicyOp,
    PolicyOpError,
    PowerRevisionConflictError,
    type PowerStore,
} from "./store";
export type * from "./types";
export { DOMAINS, isDomain } from "./types";
