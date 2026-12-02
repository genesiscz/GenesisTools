import { InvalidArgumentError } from "commander";

/** Parses a CLI flag value as a non-negative integer, rejecting anything else with a clear error. */
export function parseNonNegativeInt(value: string, flag: string): number {
    if (!/^\d+$/.test(value)) {
        throw new Error(`${flag} must be a non-negative integer, got "${value}"`);
    }

    const parsed = Number.parseInt(value, 10);

    if (!Number.isSafeInteger(parsed)) {
        throw new Error(`${flag} must be a non-negative integer, got "${value}"`);
    }

    return parsed;
}

/**
 * Commander option parser factory for positive integers: `.option("--limit <n>", "...", parsePositiveInt("--limit"))`.
 * Throws `InvalidArgumentError` (commander prints the message) for non-numeric input, a fraction, zero or a negative.
 */
export function parsePositiveInt(flag: string): (raw: string) => number {
    return (raw: string): number => {
        const trimmed = raw.trim();
        if (!/^[1-9]\d*$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
            throw new InvalidArgumentError(`${flag} must be a positive integer (got "${raw}")`);
        }

        return Number.parseInt(trimmed, 10);
    };
}

/** Parses a CLI flag value as a finite number from 0 up to `max` (when given), rejecting anything else with a clear error. */
export function parseNonNegativeNumber(value: string, flag: string, { max }: { max?: number } = {}): number {
    // `Number("")` and `Number("  ")` are 0, so a blank value would pass as an explicit zero.
    const parsed = value.trim() === "" ? Number.NaN : Number(value);

    if (!Number.isFinite(parsed) || parsed < 0 || (max !== undefined && parsed > max)) {
        throw new Error(`${flag} must be a number from 0${max === undefined ? "" : ` to ${max}`}, got "${value}"`);
    }

    return parsed;
}

const BYTE_UNITS: Record<string, number> = { "": 1024 ** 2, k: 1024, m: 1024 ** 2, g: 1024 ** 3 };

/** Parses a size flag such as `400`, `400MB`, `1.5G` or `800k` into bytes; a bare number means megabytes. */
export function parseByteSize(value: string, flag: string): number {
    const match = /^\s*(\d+(?:\.\d+)?)\s*([kmg]?)(?:i?b)?\s*$/i.exec(value);
    const bytes = match ? Number(match[1]) * BYTE_UNITS[match[2].toLowerCase()] : Number.NaN;

    if (!Number.isFinite(bytes) || bytes <= 0) {
        throw new Error(`${flag} must be a size such as 400MB, 1.5GB or 800k, got "${value}"`);
    }

    return Math.round(bytes);
}

/**
 * Splits a command line into argv words, keeping a single- or double-quoted part as one word
 * (`tools a "b c"` is ["tools", "a", "b c"]). No expansion: `$HOME` and globs stay as written.
 * An unclosed quote throws, so a broken command is reported instead of run with shifted words.
 */
export function commandWords(line: string): string[] {
    const words: string[] = [];
    let word = "";
    let inWord = false;
    let quote: "'" | '"' | null = null;

    for (const char of line) {
        if (quote) {
            if (char === quote) {
                quote = null;
            } else {
                word += char;
            }

            continue;
        }

        if (char === "'" || char === '"') {
            quote = char;
            inWord = true;
            continue;
        }

        if (/\s/.test(char)) {
            if (inWord) {
                words.push(word);
                word = "";
                inWord = false;
            }

            continue;
        }

        word += char;
        inWord = true;
    }

    if (quote) {
        throw new Error(`unclosed ${quote} in command: ${line}`);
    }

    if (inWord) {
        words.push(word);
    }

    return words;
}
