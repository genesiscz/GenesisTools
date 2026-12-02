import { suggestEnumFlag } from "@genesiscz/utils/cli/executor";
import { isInteractive } from "@genesiscz/utils/cli/is-interactive";
import { out } from "@genesiscz/utils/logger";
import * as p from "@genesiscz/utils/prompts/p";

interface EnumFlagInput<T extends string> {
    tool: string;
    subcommand: string[];
    flag: string;
    /** The commander value: a string, true for a bare flag, undefined or false when absent; anything else is refused. */
    given: unknown;
    values: readonly T[];
    /** A narrower check than membership in `values`; membership when omitted. */
    accepts?: (value: string) => value is T;
}

/**
 * An enumerated flag declared `--flag [value]`: absent → the default (undefined when there is
 * none); bare in a TTY → a picker; bare elsewhere, or an unknown value → the possible values and
 * a filled-in command line, exit 1 (CLAUDE.md "Enumerated flags"). Null means stop.
 */
export async function pickEnumFlag<T extends string>(input: EnumFlagInput<T> & { fallback: T }): Promise<T | null>;
export async function pickEnumFlag<T extends string>(
    input: EnumFlagInput<T> & { fallback?: undefined }
): Promise<T | undefined | null>;
export async function pickEnumFlag<T extends string>(
    input: EnumFlagInput<T> & { fallback?: T }
): Promise<T | undefined | null> {
    const { flag, given, values } = input;
    const accepts = input.accepts ?? ((value: string): value is T => (values as readonly string[]).includes(value));
    if (given === undefined || given === false) {
        return input.fallback;
    }

    if (typeof given === "string" && accepts(given)) {
        return given;
    }

    if (given === true && isInteractive()) {
        const picked = await p.select({
            message: `${flag} value`,
            options: values.map((value) => ({ value, label: value })),
        });
        if (p.isCancel(picked)) {
            process.exitCode = 1;
            return null;
        }

        const value = String(picked);
        return accepts(value) ? value : null;
    }

    out.printlnErr(
        suggestEnumFlag(input.tool, flag, values, {
            subcommand: input.subcommand,
            given: typeof given === "string" ? given : undefined,
        })
    );
    process.exitCode = 1;
    return null;
}
