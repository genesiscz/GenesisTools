/**
 * The table of worker faces that the native Work screen's `WorkSessionFace` must read the same way (work UX round 4,
 * native P2). The web's own `workerFace` and `faceTooltip` write every answer; nobody types an expected value. The
 * Swift test `WorkSessionsTests` reads the file, and `model.test.ts` fails when it is older than the code.
 *
 * bun src/work/ui/lib/__fixtures__/make-worker-faces.ts          writes worker-faces.json
 * bun src/work/ui/lib/__fixtures__/make-worker-faces.ts --check  exits 1 when the file is not what the code answers
 *
 * Every session id, title and name here is invented.
 */
import { join } from "node:path";
import { faceTooltip, type WorkerFace, type WorkerStampLike, workerFace } from "@app/work/ui/components/worker-face";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { SafeJSON } from "@genesiscz/utils/json";
import { out } from "@genesiscz/utils/logger";
import type { SessionRow } from "@genesiscz/utils/work/sessions";

export const WORKER_FACES_PATH = join(moduleDir(import.meta), "worker-faces.json");

export interface WorkerFaceCase {
    name: string;
    who: string | WorkerStampLike;
    sessions: SessionRow[];
    face: WorkerFace;
    /** `faceTooltip` without its "Last active" line, whose words follow the time zone of the machine. */
    tooltip: string;
}

export interface WorkerFaceTable {
    v: 1;
    cases: WorkerFaceCase[];
}

const TITLED = "a1b2c3d4-1111-4111-8111-111111111111";
const UNTITLED = "b2c3d4e5-2222-4222-8222-222222222222";
const UNKNOWN = "c3d4e5f6-3333-4333-8333-333333333333";

const SESSIONS: SessionRow[] = [
    {
        sessionId: TITLED,
        harness: "claude-code",
        harnessLabel: "Claude Code",
        title: "Fix the login form",
        project: "Orchard",
        model: "opus",
        lastAt: "2026-12-09T16:48:00.000Z",
        live: true,
        items: 3,
        projects: ["Orchard"],
    },
    {
        sessionId: UNTITLED,
        harness: "codex",
        harnessLabel: "Codex",
        title: null,
        project: "Orchard",
        model: "gpt-5",
        lastAt: "2026-12-01T08:05:00.000Z",
        live: false,
        items: 1,
        projects: ["Orchard", "Garden"],
    },
];

function stamp(input: Partial<WorkerStampLike> & Pick<WorkerStampLike, "kind" | "harness">): WorkerStampLike {
    return { sessionId: null, sessionTitle: null, model: null, ...input };
}

const WHO: { name: string; who: string | WorkerStampLike; sessions: SessionRow[] }[] = [
    {
        name: "a stamp with a title",
        who: stamp({
            kind: "agent",
            harness: "claude-code",
            sessionId: TITLED,
            sessionTitle: "Fix the login form",
            model: "opus",
        }),
        sessions: SESSIONS,
    },
    {
        name: "a stamp without a title that the sessions read names",
        who: stamp({ kind: "agent", harness: "codex", sessionId: UNTITLED }),
        sessions: SESSIONS,
    },
    {
        name: "a stamp without a title that no read knows",
        who: stamp({ kind: "agent", harness: "claude-code", sessionId: UNKNOWN, model: "sonnet" }),
        sessions: [],
    },
    { name: "a row's label that a session row names", who: "claude-code a1b2c3d4", sessions: SESSIONS },
    { name: "a row's label with a middle dot (the older detail)", who: "codex · b2c3d4e5", sessions: SESSIONS },
    { name: "a row's label that no session row names", who: "grok 0f0e0d0c", sessions: SESSIONS },
    // Before the sessions read ends the harness reads by its name; a word no driver claims stays the store's word.
    { name: "a row's label before the sessions read ends", who: "claude-code a1b2c3d4", sessions: [] },
    { name: "a row's label of a harness no driver names", who: "other-agent 0a1b2c3d", sessions: [] },
    { name: "a whole session id as an assignee, known to the read", who: TITLED, sessions: SESSIONS },
    { name: "a whole session id that no read knows", who: UNKNOWN, sessions: SESSIONS },
    { name: "a person", who: "dana", sessions: SESSIONS },
    { name: "a person with a space in the name", who: "Alice Smith", sessions: SESSIONS },
    { name: "the owner at a surface", who: stamp({ kind: "owner", harness: "web" }), sessions: SESSIONS },
    { name: "the owner with no surface", who: stamp({ kind: "owner", harness: "" }), sessions: SESSIONS },
    { name: "the owner's claim from a surface with no session", who: "web ?", sessions: SESSIONS },
    { name: "the owner by the store's words", who: "Owner · web", sessions: SESSIONS },
    { name: "the owner by a typed word", who: "me", sessions: SESSIONS },
    { name: "a connector stamp", who: stamp({ kind: "connector", harness: "github" }), sessions: SESSIONS },
];

/** Every case as the web's code answers it today. */
export function workerFaceTable(): WorkerFaceTable {
    return {
        v: 1,
        cases: WHO.map(({ name, who, sessions }) => {
            const face = workerFace(who, sessions);
            const tooltip = faceTooltip(face)
                .split("\n")
                .filter((line) => !line.startsWith("Last active"))
                .join("\n");
            return { name, who, sessions, face, tooltip };
        }),
    };
}

/** The file's text: what the maker writes and what `--check` compares. */
export function workerFaceText(): string {
    return `${SafeJSON.stringify(workerFaceTable(), { strict: true }, 4)}\n`;
}

if (import.meta.main) {
    const text = workerFaceText();

    if (process.argv.includes("--check")) {
        const saved = await Bun.file(WORKER_FACES_PATH)
            .text()
            .catch(() => "");

        if (saved !== text) {
            out.log.error(
                "worker-faces.json is not what the web's workerFace answers. Run bun src/work/ui/lib/__fixtures__/make-worker-faces.ts"
            );
            process.exit(1);
        }

        out.log.success("worker-faces.json matches the web's workerFace.");
    } else {
        await Bun.write(WORKER_FACES_PATH, text);
        out.log.success(`Wrote ${WORKER_FACES_PATH}`);
    }
}
