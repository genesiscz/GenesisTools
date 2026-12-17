/** True when the day exists in that month: 2026-02-30 and 2026-13-01 are not calendar dates. */
function isCalendarDate(year: number, month: number, day: number): boolean {
    return month >= 1 && month <= 12 && day >= 1 && day <= new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** A date-only value is local midnight; anything else goes through Date. A day the month does not have is refused. */
export function parseDateOption(value: string): Date {
    const parts = /^(\d{4})-(\d{2})-(\d{2})/.exec(value);

    if (parts && !isCalendarDate(Number(parts[1]), Number(parts[2]), Number(parts[3]))) {
        throw new Error(`"${value}" is not a calendar date. Use YYYY-MM-DD or an ISO time.`);
    }

    const date =
        parts && parts[0] === value
            ? new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]))
            : new Date(value);

    if (Number.isNaN(date.getTime())) {
        throw new Error(`"${value}" is not a date. Use YYYY-MM-DD or an ISO time.`);
    }

    return date;
}

export function formatLocal(date: Date | null): string {
    if (!date) {
        return "-";
    }

    const two = (n: number) => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}
