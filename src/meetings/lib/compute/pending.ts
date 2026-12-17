import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256Json } from "@genesiscz/utils/hash";
import { atomicWriteFileSync } from "@genesiscz/utils/storage/atomic-file";
import { withFileLock } from "@genesiscz/utils/storage/file-lock";
import { z } from "zod";
import { encode, type Failure, fail, hash, parse, type Result, type Submission, submissionSchema } from "./contract";

const ownerSchema = z.strictObject({
    finishIntent: z.string().min(1).max(256),
    revisionHash: hash,
    principalKey: hash,
});
const pendingSchema = ownerSchema.extend({
    v: z.literal(1),
    submission: submissionSchema,
    phase: z.enum(["prepared", "sent", "retired"]),
});
export type OwnerContext = z.infer<typeof ownerSchema>;
export interface Pending {
    resumed: boolean;
    phase: "prepared" | "sent";
    sent(): void;
    retire(): void;
}
export class PendingStore {
    constructor(private readonly directory: string) {}
    async withJob({
        context,
        submission,
        signal,
        run,
    }: {
        context: OwnerContext;
        submission: Submission;
        signal: AbortSignal;
        run: (state: Pending) => Promise<Result | Failure>;
    }): Promise<Result | Failure> {
        const key = sha256Json([context.finishIntent, submission.intent]);
        const file = join(this.directory, key);
        const initial = pendingSchema.parse({ ...context, v: 1, submission, phase: "prepared" });
        return withFileLock(
            `${file}.lock`,
            async () => {
                signal.throwIfAborted();
                const stat = lstatSync(file, { throwIfNoEntry: false });
                if (stat && (!stat.isFile() || stat.size > 4096)) {
                    return fail("invalid");
                }
                const state = stat ? pendingSchema.parse(parse(readFileSync(file))) : initial;
                if (!Bun.deepEquals({ ...state, phase: "prepared" }, initial)) {
                    return fail("conflict");
                }
                if (state.phase === "retired") {
                    return fail("expired");
                }
                const save = (phase: z.infer<typeof pendingSchema>["phase"]) =>
                    atomicWriteFileSync(file, encode({ ...state, phase }), { mode: 0o600, followSymlinks: false });
                if (!stat) {
                    save("prepared");
                }
                return run({
                    resumed: !!stat,
                    phase: state.phase,
                    sent: () => save("sent"),
                    retire: () => save("retired"),
                });
            },
            { signal, timeoutMs: 2000 }
        );
    }
}
