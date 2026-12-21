import { runStemJob, type StemJob } from "./stem";

declare const self: Worker;

self.onmessage = async (event: MessageEvent<StemJob>) => {
    try {
        const buffer = await runStemJob(event.data);
        self.postMessage({ buffer }, [buffer.left.buffer, buffer.right.buffer]);
    } catch (error) {
        self.postMessage({ error: error instanceof Error ? error.message : String(error) });
    }
};
