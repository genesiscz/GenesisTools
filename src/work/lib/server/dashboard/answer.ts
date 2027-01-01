/** What this Mac's dashboard answers: the API of the store, the ask page's door, and the built page. */
import type { BrainDeps } from "@app/brain/lib/service";
import { WORK_API_PREFIX } from "@genesiscz/utils/work/remote/routes";
import { BRAIN_API_PREFIX, createBrainDoor } from "../brain-door";
import { loopbackEntry } from "../entry";
import { createWorkHttpHandler } from "../http";
import { type StaticFiles, staticAnswer } from "../static";

const under = (pathname: string, prefix: string) => pathname === prefix || pathname.startsWith(`${prefix}/`);

export function createDashboardAnswer({
    port,
    build,
    dir,
    older,
    brain,
}: {
    port: number;
    build: string;
    dir: string;
    older?: StaticFiles["older"];
    /** A test's sources and settings. */
    brain?: Omit<BrainDeps, "reader">;
}) {
    const url = `http://127.0.0.1:${port}`;
    const api = createWorkHttpHandler({
        entry: loopbackEntry({ allowedOrigins: [url, `http://localhost:${port}`] }),
        build,
    });
    const door = createBrainDoor(port, brain);

    return async (request: Request): Promise<Response> => {
        const at = new URL(request.url);

        if (under(at.pathname, WORK_API_PREFIX)) {
            return (await api(request)) ?? new Response("Not found", { status: 404 });
        }

        if (under(at.pathname, BRAIN_API_PREFIX)) {
            return door(request);
        }

        return staticAnswer(request, at, { dir, publicUrl: url, older });
    };
}
