import { afterEach, beforeEach, describe, expect, it, jest } from "bun:test";
import {
    formatBytes,
    formatCost,
    formatCount,
    formatCountdown,
    formatDuration,
    formatList,
    formatNumber,
    formatRelativeTime,
    formatTimecode,
    formatTokens,
    parseDuration,
    parseTimecode,
    requireDuration,
    tsvLine,
} from "./format";
import { generateId } from "./id";

describe("formatDuration", () => {
    describe("tiered style (default)", () => {
        it("formats sub-second as milliseconds", () => {
            expect(formatDuration(500)).toBe("500ms");
            expect(formatDuration(0)).toBe("0ms");
            expect(formatDuration(999)).toBe("999ms");
        });

        it("formats seconds with one decimal", () => {
            expect(formatDuration(1000)).toBe("1.0s");
            expect(formatDuration(1500)).toBe("1.5s");
        });

        it("formats minutes and seconds", () => {
            expect(formatDuration(60000)).toBe("1m 0s");
            expect(formatDuration(90000)).toBe("1m 30s");
        });

        it("formats hours and minutes", () => {
            expect(formatDuration(3600000)).toBe("1h 0m");
            expect(formatDuration(5400000)).toBe("1h 30m");
        });
    });

    describe("hm-always style", () => {
        it("always shows hours and minutes", () => {
            expect(formatDuration(0, "ms", "hm-always")).toBe("0h 0m");
            expect(formatDuration(90000, "ms", "hm-always")).toBe("0h 1m");
            expect(formatDuration(3661000, "ms", "hm-always")).toBe("1h 1m");
        });
    });

    describe("hm-smart style", () => {
        it("shows '< 1m' for sub-minute", () => {
            expect(formatDuration(30000, "ms", "hm-smart")).toBe("< 1m");
            expect(formatDuration(0, "ms", "hm-smart")).toBe("< 1m");
        });

        it("shows minutes only when under an hour", () => {
            expect(formatDuration(300000, "ms", "hm-smart")).toBe("5m");
        });

        it("shows hours only when minutes are zero", () => {
            expect(formatDuration(3600000, "ms", "hm-smart")).toBe("1h");
        });

        it("shows hours and minutes", () => {
            expect(formatDuration(5400000, "ms", "hm-smart")).toBe("1h 30m");
        });

        it("handles rounding where mins round to 60", () => {
            expect(formatDuration(7170000, "ms", "hm-smart")).toBe("2h");
        });
    });

    describe("hms style", () => {
        it("shows seconds for sub-minute", () => {
            expect(formatDuration(5000, "ms", "hms")).toBe("5s");
        });

        it("shows minutes and seconds", () => {
            expect(formatDuration(65000, "ms", "hms")).toBe("1m 5s");
        });

        it("shows hours, minutes, and seconds", () => {
            expect(formatDuration(3661000, "ms", "hms")).toBe("1h 1m 1s");
        });
    });

    describe("unit conversion", () => {
        it("accepts seconds", () => {
            expect(formatDuration(5, "s")).toBe("5.0s");
            expect(formatDuration(90, "s")).toBe("1m 30s");
        });

        it("accepts minutes", () => {
            expect(formatDuration(1.5, "min")).toBe("1m 30s");
        });
    });
});

describe("parseDuration", () => {
    describe("simple durations", () => {
        it("parses seconds", () => {
            expect(parseDuration("30s")).toBe(30000);
            expect(parseDuration("30sec")).toBe(30000);
            expect(parseDuration("30seconds")).toBe(30000);
        });

        it("parses minutes", () => {
            expect(parseDuration("30m")).toBe(1800000);
            expect(parseDuration("30min")).toBe(1800000);
            expect(parseDuration("30minutes")).toBe(1800000);
        });

        it("parses hours", () => {
            expect(parseDuration("2h")).toBe(7200000);
            expect(parseDuration("2hr")).toBe(7200000);
            expect(parseDuration("2hours")).toBe(7200000);
        });

        it("parses days", () => {
            expect(parseDuration("1d")).toBe(86400000);
            expect(parseDuration("7d")).toBe(604800000);
            expect(parseDuration("7days")).toBe(604800000);
        });
    });

    describe("compound durations", () => {
        it("parses hours and minutes", () => {
            expect(parseDuration("1h30m")).toBe(5400000);
            expect(parseDuration("2h15min")).toBe(8100000);
        });

        it("parses days with smaller units", () => {
            expect(parseDuration("2d6h")).toBe(2 * 86400000 + 6 * 3600000);
            expect(parseDuration("1d 2h 30m")).toBe(86400000 + 2 * 3600000 + 30 * 60000);
        });

        it("parses minutes and seconds", () => {
            expect(parseDuration("20m 1s")).toBe(1201000);
            expect(parseDuration("20m1s")).toBe(1201000);
        });

        it("parses hours, minutes, and seconds", () => {
            expect(parseDuration("1h30m15s")).toBe(5415000);
            expect(parseDuration("1h 30m 15s")).toBe(5415000);
        });
    });

    describe("plain numbers (treated as minutes)", () => {
        it("treats plain numbers as minutes", () => {
            expect(parseDuration("30")).toBe(1800000);
            expect(parseDuration("1")).toBe(60000);
        });
    });

    describe("invalid input", () => {
        it("distinguishes an explicit zero age from a malformed or overflowing duration", () => {
            expect(requireDuration("0d")).toBe(0);
            expect(requireDuration("2h15min")).toBe(8_100_000);
            for (const value of ["", "3 dyas", `${"9".repeat(350)}d`]) {
                expect(() => requireDuration(value)).toThrow("Invalid duration");
            }
        });
        it("returns 0 for invalid strings", () => {
            expect(parseDuration("")).toBe(0);
            expect(parseDuration("abc")).toBe(0);
            expect(parseDuration("   ")).toBe(0);
        });
    });
});

describe("formatRelativeTime", () => {
    beforeEach(() => {
        jest.useFakeTimers();
        jest.setSystemTime(new Date("2026-02-24T12:00:00Z"));
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    describe("default (verbose) mode", () => {
        it("returns 'just now' for < 1 minute", () => {
            expect(formatRelativeTime(new Date("2026-02-24T11:59:30Z"))).toBe("just now");
        });

        it("returns '1 minute ago'", () => {
            expect(formatRelativeTime(new Date("2026-02-24T11:59:00Z"))).toBe("1 minute ago");
        });

        it("returns 'N minutes ago'", () => {
            expect(formatRelativeTime(new Date("2026-02-24T11:55:00Z"))).toBe("5 minutes ago");
        });

        it("returns '1 hour ago'", () => {
            expect(formatRelativeTime(new Date("2026-02-24T11:00:00Z"))).toBe("1 hour ago");
        });

        it("returns 'N hours ago'", () => {
            expect(formatRelativeTime(new Date("2026-02-24T09:00:00Z"))).toBe("3 hours ago");
        });

        it("returns 'N days ago'", () => {
            expect(formatRelativeTime(new Date("2026-02-22T12:00:00Z"))).toBe("2 days ago");
        });

        it("returns '1 day ago' for singular", () => {
            expect(formatRelativeTime(new Date("2026-02-23T12:00:00Z"))).toBe("1 day ago");
        });
    });

    describe("compact mode", () => {
        it("returns 'now' for < 1 minute", () => {
            expect(formatRelativeTime(new Date("2026-02-24T11:59:30Z"), { compact: true })).toBe("now");
        });

        it("returns 'Nm ago' for minutes", () => {
            expect(formatRelativeTime(new Date("2026-02-24T11:55:00Z"), { compact: true })).toBe("5m ago");
        });

        it("returns 'Nh ago' for hours", () => {
            expect(formatRelativeTime(new Date("2026-02-24T09:00:00Z"), { compact: true })).toBe("3h ago");
        });

        it("returns 'Nd ago' for days", () => {
            expect(formatRelativeTime(new Date("2026-02-22T12:00:00Z"), { compact: true })).toBe("2d ago");
        });

        it("returns ISO date for >= 7 days", () => {
            expect(formatRelativeTime(new Date("2026-02-10T12:00:00Z"), { compact: true })).toBe("2026-02-10");
        });
    });

    describe("options", () => {
        it("uses fallbackFormat when maxDays exceeded", () => {
            const result = formatRelativeTime(new Date("2026-01-24T12:00:00Z"), {
                maxDays: 7,
                fallbackFormat: (d) => d.toISOString().slice(0, 10),
            });
            expect(result).toBe("2026-01-24");
        });

        it("uses rounding: round", () => {
            const result = formatRelativeTime(new Date("2026-02-24T09:18:00Z"), { rounding: "round" });
            expect(result).toBe("3 hours ago");
        });
    });
});

describe("formatBytes", () => {
    it("formats sub-KB without decimals", () => {
        expect(formatBytes(0)).toBe("0 B");
        expect(formatBytes(500)).toBe("500 B");
        expect(formatBytes(1023)).toBe("1023 B");
    });

    it("formats KB", () => {
        expect(formatBytes(1024)).toBe("1.0 KB");
        expect(formatBytes(1536)).toBe("1.5 KB");
    });

    it("formats MB", () => {
        expect(formatBytes(1048576)).toBe("1.0 MB");
    });

    it("formats GB", () => {
        expect(formatBytes(1073741824)).toBe("1.0 GB");
    });

    it("formats TB", () => {
        expect(formatBytes(1099511627776)).toBe("1.0 TB");
    });
});

describe("formatCost", () => {
    it("formats with 4 decimal places and dollar sign", () => {
        expect(formatCost(0)).toBe("$0.0000");
        expect(formatCost(1.23456)).toBe("$1.2346");
        expect(formatCost(0.001)).toBe("$0.0010");
    });

    // "$0.0000" is indistinguishable from free, and cheap models put real calls
    // below the 4-decimal floor routinely.
    it("switches to exponential for a positive cost under the decimal floor", () => {
        expect(formatCost(0.00003)).toBe("$3.00e-5");
        expect(formatCost(0.0001)).toBe("$0.0001");
    });

    it("keeps exact zero as $0.0000 rather than exponential", () => {
        expect(formatCost(0)).toBe("$0.0000");
    });
});

describe("formatTokens", () => {
    it("formats sub-1000 as plain number", () => {
        expect(formatTokens(0)).toBe("0");
        expect(formatTokens(999)).toBe("999");
    });

    it("formats thousands with K", () => {
        expect(formatTokens(1000)).toBe("1.0K");
        expect(formatTokens(1500)).toBe("1.5K");
    });

    it("formats millions with M", () => {
        expect(formatTokens(1000000)).toBe("1.0M");
    });
});

describe("formatList", () => {
    it("joins all items when within limit", () => {
        expect(formatList(["a", "b", "c"])).toBe("a, b, c");
    });

    it("truncates with '+N more' when exceeding limit", () => {
        expect(formatList(["a", "b", "c", "d", "e", "f", "g"], 3)).toBe("a, b, c +4 more");
    });

    it("handles exact limit", () => {
        expect(formatList(["a", "b", "c"], 3)).toBe("a, b, c");
    });

    it("handles empty array", () => {
        expect(formatList([])).toBe("");
    });
});

describe("formatCount", () => {
    it("names one thing in the singular and any other count in the plural", () => {
        expect(formatCount(1, "item")).toBe("1 item");
        expect(formatCount(5, "item")).toBe("5 items");
        expect(formatCount(0, "path")).toBe("0 paths");
    });

    it("takes an irregular plural", () => {
        expect(formatCount(2, "batch", "batches")).toBe("2 batches");
        expect(formatCount(1, "copy", "copies")).toBe("1 copy");
        expect(formatCount(3, "repository", "repositories")).toBe("3 repositories");
    });
});

describe("formatNumber", () => {
    it("formats sub-1000 as plain number", () => {
        expect(formatNumber(0)).toBe("0");
        expect(formatNumber(999)).toBe("999");
    });

    it("formats thousands with K", () => {
        expect(formatNumber(1000)).toBe("1.0K");
    });

    it("formats millions with M", () => {
        expect(formatNumber(1000000)).toBe("1.0M");
    });

    it("formats billions with B", () => {
        expect(formatNumber(1000000000)).toBe("1.0B");
    });
});

describe("formatCountdown", () => {
    it("reads 00:00 for zero and for a negative remainder", () => {
        expect(formatCountdown(0)).toBe("00:00");
        expect(formatCountdown(-1000)).toBe("00:00");
    });

    it("formats seconds, minutes and hours", () => {
        expect(formatCountdown(5000)).toBe("00:05");
        expect(formatCountdown(90_000)).toBe("01:30");
        expect(formatCountdown(3_661_000)).toBe("01:01:01");
    });

    it("rounds a partial second up so the display never shows 00:00 early", () => {
        expect(formatCountdown(100)).toBe("00:01");
    });
});

describe("generateId", () => {
    it("is non-empty and unique across 100 calls", () => {
        const ids = new Set(Array.from({ length: 100 }, () => generateId()));

        expect(ids.size).toBe(100);
        expect([...ids].every((id) => id.length > 0)).toBe(true);
    });
});

describe("tsvLine", () => {
    it("joins cells with tabs and keeps every row on one line", () => {
        expect(tsvLine(["a", 1, undefined, null, "two\twords", "line\r\nbreak"])).toBe(
            "a\t1\t\t\ttwo words\tline break"
        );
    });
});

describe("timecodes", () => {
    it("writes H:MM:SS and reads it back with M:SS and plain seconds", () => {
        expect(formatTimecode(19295.55)).toBe("5:21:35");
        expect(formatTimecode(65)).toBe("0:01:05");
        expect(parseTimecode("5:21:35")).toBe(19295);
        expect(parseTimecode("21:35")).toBe(1295);
        expect(parseTimecode("19295.5")).toBe(19295.5);
        expect(parseTimecode("62:03")).toBe(3723);
        expect(formatTimecode(65, { hours: "auto" })).toBe("1:05");
        expect(formatTimecode(3725, { hours: "auto" })).toBe("1:02:05");
        expect(formatTimecode(61.84, { hours: "auto", tenths: true })).toBe("1:01.8");
        expect(formatTimecode(59.96, { hours: "auto", tenths: true })).toBe("1:00.0");
    });

    it("refuses minutes or seconds past 59 and text that is no timecode", () => {
        expect(parseTimecode("1:75:00")).toBeNull();
        expect(parseTimecode("1:00:60")).toBeNull();
        expect(parseTimecode("90m")).toBeNull();
        expect(parseTimecode("9".repeat(400))).toBeNull();
        expect(parseTimecode(`${"9".repeat(400)}:00`)).toBeNull();
    });
});
