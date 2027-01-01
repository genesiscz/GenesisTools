import { existsSync, readFileSync } from "node:fs";
import { SafeJSON } from "@genesiscz/utils/json";
import type { z } from "zod";

/** The checked content of a file, or undefined when there is none. A file that does not fit its schema throws. */
export function readJsonFile<S extends z.ZodType>(path: string, schema: S): z.infer<S> | undefined {
    if (!existsSync(path)) {
        return undefined;
    }

    const parsed = schema.safeParse(SafeJSON.parse(readFileSync(path, "utf8"), { strict: true }));

    if (!parsed.success) {
        throw new Error(
            `${path} does not fit its schema: ${parsed.error.issues[0]?.path.join(".")} ${parsed.error.issues[0]?.message}`
        );
    }

    return parsed.data;
}
