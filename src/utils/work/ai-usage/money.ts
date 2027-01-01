/** "$0.00", "$12.30", "$1,501". Under a cent it shows four decimals, because "$0.00" reads as nothing paid. */
export function usd(value: number): string {
    if (value >= 1000) {
        return `$${Math.round(value).toLocaleString("en-US")}`;
    }

    if (value === 0 || value >= 0.01) {
        return `$${value.toFixed(2)}`;
    }

    return value < 0.0001 ? "<$0.0001" : `$${value.toFixed(4)}`;
}
