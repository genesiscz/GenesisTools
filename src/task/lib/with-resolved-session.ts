import { TaskSessionStore } from "@app/task/lib/session-store";
import { out } from "@genesiscz/utils/logger";

/**
 * Resolves `--session` for a command that only reads a session. A name that is not exact but is contained in
 * one other name resolves to it, and stderr says so, so a reader never takes another session for the one it asked.
 */
export async function resolveReadSession(store: TaskSessionStore, sessionFlag: string | undefined): Promise<string> {
    if (!sessionFlag) {
        const session = await store.resolveSession();
        out.printlnErr(`(auto-resolved session: ${session})`);

        return session;
    }

    const resolution = await store.resolveNamedSession(sessionFlag);

    if (!resolution.exact) {
        out.printlnErr(`(resolved "${resolution.asked}" to "${resolution.session}": no session has exactly that name)`);
    }

    return resolution.session;
}

export async function withResolvedSession(
    sessionFlag: string | undefined,
    run: (session: string) => Promise<void>
): Promise<void> {
    const store = new TaskSessionStore();

    try {
        const session = await resolveReadSession(store, sessionFlag);

        await run(session);
    } catch (err) {
        out.printlnErr(`error: ${err instanceof Error ? err.message : String(err)}`);
        await out.flush();
        process.exit(1);
    }
}
