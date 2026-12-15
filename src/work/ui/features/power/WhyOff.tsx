/** Why the main button of a dialog is off, as a line beside it: a disabled button shows no tooltip. */
export function WhyOff({ why }: { why: string | undefined }) {
    if (why === undefined) {
        return null;
    }

    return (
        <span className="text-xs text-muted-foreground" role="status" data-power-why-off="">
            {why}
        </span>
    );
}
