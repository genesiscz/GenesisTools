const LONGEST = 4000;

/** Everything that an error says about itself, with what caused it below, for a person who looks for the fault. */
export function errorText(error: unknown): string {
    const lines: string[] = [];

    for (let at: unknown = error, depth = 0; at !== undefined && at !== null && depth < 5; depth += 1) {
        const text = at instanceof Error ? at.message : String(at);
        const name = at instanceof Error && !/^(Error|RpcError)$/u.test(at.name) ? `${at.name}: ` : "";
        lines.push(`${depth > 0 ? "because: " : ""}${name}${text}`.trim());
        at = at instanceof Error ? at.cause : undefined;
    }

    return lines.join("\n").slice(0, LONGEST);
}
