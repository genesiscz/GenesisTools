/** A date-only value is local midnight; anything else goes through Date. */
export function parseDateOption(value: string): Date {
    const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    const date = dateOnly
        ? new Date(Number(dateOnly[1]), Number(dateOnly[2]) - 1, Number(dateOnly[3]))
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
