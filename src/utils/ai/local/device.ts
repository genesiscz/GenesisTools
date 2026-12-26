import { logger } from "@genesiscz/utils/logger";
import { importStorePackage } from "@genesiscz/utils/package-store";

/**
 * Supported ONNX Runtime execution providers, ordered by preference per platform.
 *
 * macOS:  CoreML (Neural Engine + GPU) → CPU
 * Linux:  CUDA (if available) → CPU
 * Windows: DirectML (GPU) → CPU
 */

export type OnnxDevice = "coreml" | "cuda" | "dml" | "webgpu" | "cpu" | "wasm";

interface DeviceResult {
    device: OnnxDevice;
    label: string;
}

/**
 * Detect the best available ONNX Runtime device for the current platform.
 * Falls back to CPU if accelerated execution isn't available.
 */
export function detectDevice(): DeviceResult {
    switch (process.platform) {
        case "darwin":
            return { device: "coreml", label: "CoreML (Neural Engine + GPU)" };

        case "linux":
            if (process.arch === "x64") {
                return { device: "cuda", label: "CUDA GPU" };
            }

            return { device: "cpu", label: "CPU" };

        case "win32":
            return { device: "dml", label: "DirectML GPU" };

        default:
            return { device: "cpu", label: "CPU" };
    }
}

/** The execution providers inside the installed runtime, or undefined when it cannot say. */
async function installedBackends(): Promise<string[] | undefined> {
    try {
        // The copy inside transformers.js, so the probe sees the binary the pipelines really run.
        const onnx = await importStorePackage<typeof import("onnxruntime-node")>("onnxruntime-node", {
            from: "@huggingface/transformers",
        });
        const backends = onnx.default?.listSupportedBackends?.() as Array<{ name: string }> | undefined;
        return backends?.map(({ name }) => name);
    } catch (err) {
        logger.debug({ err }, "[device] the ONNX runtime does not say what it supports");
        return undefined;
    }
}

/**
 * Where a speech model runs on a Mac with Apple silicon: its GPU, through WebGPU. Half a minute of speech took 34 s of
 * CPU time on all cores and takes about 1 s there, with the same model files. CoreML gives nothing: it leaves the
 * model's operations to the CPU. Undefined on every other machine, which keeps the device of `resolveDevice`.
 */
export async function resolveSpeechDevice(): Promise<OnnxDevice | undefined> {
    if (process.platform !== "darwin" || process.arch !== "arm64") {
        return undefined;
    }

    return (await installedBackends())?.includes("webgpu") ? "webgpu" : undefined;
}

/**
 * Try the preferred device, fall back to CPU if the execution provider isn't available.
 * Returns the device string to pass to transformers.js `pipeline({ device })`.
 */
export async function resolveDevice(): Promise<DeviceResult> {
    const preferred = detectDevice();

    if (preferred.device === "cpu") {
        return preferred;
    }

    // When the runtime cannot say, the preferred device is tried anyway: pipeline() falls back to CPU by itself.
    const names = await installedBackends();

    if (names && !names.includes(preferred.device)) {
        logger.info(`[device] ${preferred.label} not available (have: ${names.join(", ")}), falling back to CPU`);
        return { device: "cpu", label: "CPU (fallback)" };
    }

    logger.debug(`[device] Using ${preferred.label}`);
    return preferred;
}
