/** Who listens to a clip while a call works on it: the lines of a REPL turn, or the answer of an MCP tool. */
const listeners = new Map<string, (text: string) => void>();

/** The last one who works with a clip hears its notices. */
export function listenTo(clipId: string, say: ((text: string) => void) | undefined): void {
    if (say) {
        listeners.set(clipId, say);
    } else {
        listeners.delete(clipId);
    }
}

/** Says something before a wait, so that nobody takes the wait for a fault. */
export const tell = (clipId: string, text: string): void => listeners.get(clipId)?.(text);
