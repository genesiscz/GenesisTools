import { describe, expect, test } from "bun:test";
import { detectDevice } from "./device";
import { resolvePipelineDevice } from "./runtimes/transformers-js";

describe("detectDevice", () => {
    test("picks the platform's accelerated execution provider", () => {
        const { device, label } = detectDevice();

        if (process.platform === "darwin") {
            expect(device).toBe("coreml");
            expect(label).toContain("CoreML");
        } else if (process.platform === "win32") {
            expect(device).toBe("dml");
        } else if (process.platform === "linux" && process.arch === "x64") {
            expect(device).toBe("cuda");
        } else {
            expect(device).toBe("cpu");
        }
    });
});

describe("resolvePipelineDevice", () => {
    /**
     * transformers.js takes "coreml" on a Mac and leaves the work to the CPU. The vectors of an index come from the CPU,
     * and stay comparable only when every later one does too. So on a Mac only speech goes to the GPU.
     */
    test("only a speech model runs on the GPU of a Mac", async () => {
        const [embedding, speech] = await Promise.all(
            ["feature-extraction", "automatic-speech-recognition"].map(resolvePipelineDevice)
        );

        expect([embedding, speech]).not.toContain("coreml");

        if (process.platform === "darwin") {
            expect(embedding).toBe("cpu");
            // Without the installed runtime nothing says that it can use the GPU.
            expect(["webgpu", "cpu"]).toContain(speech!);
        }
    });
});
