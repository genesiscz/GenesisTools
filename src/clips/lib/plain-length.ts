/** "10 s", "4 min 10 s", "1 h 3 min": a length in a sentence for a person, as the window writes it. */
export function plainLength(seconds: number): string {
    const whole = Math.max(0, Math.round(seconds));
    const [hours, minutes, rest] = [Math.floor(whole / 3600), Math.floor(whole / 60) % 60, whole % 60];

    if (hours > 0) {
        return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
    }

    if (minutes > 0) {
        return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
    }

    return `${rest} s`;
}
