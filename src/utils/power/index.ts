/**
 * Power rules: gates that hold expensive work by configurable rules (`power` in the GenesisTools config), with
 * every hold said, logged and recorded in tools metrics. The shipped default holds nothing.
 * The hub door (method table, view) is `@genesiscz/utils/power/api`.
 */
export {
    checkGateKey,
    GATE_FAMILIES,
    GATE_FAMILY_NAMES,
    type GateFamily,
    type GateId,
    type GateInfo,
    type GateKey,
    type GateKeyCheck,
    gateInfo,
    type KnownGateId,
    listGates,
    type RunnableGateId,
    type UngatedGateId,
} from "./catalog";
export {
    CONDITION_KEYS,
    CONDITIONS,
    type ConditionKey,
    conditionKeys,
    conditionSignals,
    conditionText,
    describeCondition,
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
export { definePowerGate, type PowerGateName } from "./define";
export { assumeNobodyThere } from "./detectors/presence";
export { describeEvent, diffSnapshots, type PowerEvent, type PowerEventKind, policyThresholds } from "./events";
export {
    type CheckOutcome,
    type CheckRunOutcome,
    decisionEnv,
    enforceGate,
    evaluateGate,
    exitCodeOf,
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
} from "./gate";
export {
    noteAnswers,
    type PowerAnswers,
    type PowerLogEntry,
    type PowerLogKind,
    type PowerMemory,
    type PowerWaiting,
    readPowerLog,
    readPowerMemory,
    waitingGates,
} from "./log";
export {
    PAUSE_SCOPES,
    parseConditionText,
    parsePauses,
    parsePolicy,
    policyRevision,
    withSeededGates,
} from "./policy";
export { BUILTIN_PRESETS, isBuiltinPreset } from "./presets";
export { emptySnapshot, failedSnapshot, readSharedSnapshot, wholeReadFailure } from "./reading";
export { type ConditionsMatch, firstMatch, ruleConditions, signalsOf } from "./rule";
export { detectorOf, POWER_SIGNAL_NAMES, type PowerSignalName, type PowerSignals, readPowerSignals } from "./signals";
export { type PowerSnapshot, signalValue } from "./snapshot";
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
