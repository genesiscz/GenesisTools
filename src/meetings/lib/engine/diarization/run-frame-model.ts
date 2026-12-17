import { importStorePackage } from "@genesiscz/utils/package-store";
import { FrameOverlap } from "./FrameOverlap";

interface Tensor {
    readonly dims: readonly number[];
    readonly data: Float32Array;
}

interface FrameRuntime {
    env: { versions: { node: string } };
    Tensor: new (type: "float32", data: Float32Array, dims: number[]) => Tensor;
    InferenceSession: {
        create(
            model: string,
            options: { executionProviders: ["cpu"]; intraOpNumThreads: number; interOpNumThreads: number }
        ): Promise<{
            run(inputs: { x: Tensor }): Promise<{ y: Tensor }>;
            release(): Promise<void>;
        }>;
    };
}

/** Worker-only. Open the installed CPU binding. A failed operation is never negative evidence. */
export async function runFrameModel(model: string, samples: Float32Array) {
    const ort = await importStorePackage<FrameRuntime>("onnxruntime-node");
    const session = await ort.InferenceSession.create(model, {
        executionProviders: ["cpu"],
        intraOpNumThreads: 1,
        interOpNumThreads: 1,
    });
    try {
        const detector = new FrameOverlap(async (window) => {
            const x = new ort.Tensor("float32", window, [1, 1, window.length]);
            return (await session.run({ x })).y;
        });
        return { runtime: ort.env.versions.node, warnings: await detector.detect(samples) };
    } finally {
        await session.release();
    }
}
