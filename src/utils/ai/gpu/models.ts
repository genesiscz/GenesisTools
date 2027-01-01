import type { GpuModel } from "./types";

export const GPU_MODEL_IDS = ["zonos3-small"] as const;
export type GpuModelId = (typeof GPU_MODEL_IDS)[number];

export const GPU_MODELS = {
    "zonos3-small": {
        id: "zonos3-small",
        title: "ZONOS3-Small",
        page: "https://huggingface.co/Zyphra/ZONOS3-Small",
        machine: { gpu: "H100", cpus: 4, memoryGb: 32 },
        startSec: { first: 155, usual: 65, most: 900 },
        requestSec: 180,
    },
} as const satisfies Record<GpuModelId, GpuModel>;

export const isGpuModelId = (value: string): value is GpuModelId => GPU_MODEL_IDS.some((id) => id === value);

/** The name of everything that a model has at a company. A second Mac finds it by this name. */
export const gpuAppName = (model: GpuModelId): string => `genesis-${model}`;
