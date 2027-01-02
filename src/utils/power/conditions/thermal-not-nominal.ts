import { definePowerCondition } from "../define";
import { flag } from "./values";

export const thermalNotNominal = definePowerCondition("thermalNotNominal", {
    reads: "thermal",
    word: "hot",
    label: "Thermal state is not nominal",
    value: flag,
    holds: (_on, now) => !now.nominal,
    says: (_on, now) =>
        now.cpuSpeedLimit === null
            ? `the thermal level is ${now.level}`
            : `the thermal level is ${now.level} and the CPU is limited to ${now.cpuSpeedLimit}%`,
    rule: () => "the Mac is hot",
});
