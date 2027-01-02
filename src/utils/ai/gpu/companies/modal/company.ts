import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { env } from "@genesiscz/utils/env";
import { moduleDir } from "@genesiscz/utils/fs/module-dir";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { z } from "zod";
import { type GpuModelId, gpuAppName } from "../../models";
import type { GpuCompany, GpuDeployOrder, GpuLogin, GpuModel, GpuState } from "../../types";

/** Read 2027-01-01 at modal.com/pricing, dollars for each second. */
const GPU_USD: Record<GpuModel["machine"]["gpu"], number> = { H100: 0.001192 };
const CPU_USD = 0.0000131;
const GIB_USD = 0.00000222;

const READ_TIMEOUT_MS = 60_000;
/** A first start loads 64 GiB of weights and builds the image. */
const DEPLOY_TIMEOUT_MS = 30 * 60_000;

const appsSchema = z.array(z.object({ app_id: z.string(), description: z.string(), state: z.string() }));
const containersSchema = z.array(z.object({ app_id: z.string(), start_time: z.string().nullish() }));
const billSchema = z.array(z.object({ description: z.string(), cost: z.coerce.number() }));
const environmentsSchema = z.array(z.object({ name: z.string(), active: z.union([z.boolean(), z.string()]) }));
const tokenSchema = z.object({ "Modal-Key": z.string().min(1), "Modal-Secret": z.string().min(1) });

const activeOf = (environments: z.infer<typeof environmentsSchema>): string =>
    environments.find(({ active }) => active === true || active === "True")?.name ?? "main";

export interface ModalRunResult {
    code: number;
    out: string;
    err: string;
}

export type ModalRun = (
    args: string[],
    options: { timeoutMs: number; signal?: AbortSignal; idleSec?: number }
) => Promise<ModalRunResult>;

const appDir = (): string => moduleDir(import.meta);

const runModal: ModalRun = async (args, { timeoutMs, signal, idleSec }) => {
    const deadline = AbortSignal.timeout(timeoutMs);
    const child = Bun.spawn(["modal", ...args], {
        cwd: appDir(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        env: {
            ...env.getProcessEnv(),
            PYTHONDONTWRITEBYTECODE: "1",
            ...(idleSec === undefined ? {} : { GENESIS_GPU_IDLE_SEC: String(idleSec) }),
        },
    });
    const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    return { code: await child.exited, out, err };
};

export function createModalCompany(run: ModalRun = runModal): GpuCompany {
    /** The output of a command is never logged: one of them prints a secret. */
    const ask = async (args: string[], options: Parameters<ModalRun>[1]): Promise<string> => {
        const name = args.slice(0, 3).join(" ");
        logger.debug({ command: name }, "[gpu] modal");
        const { code, out, err } = await run(args, options);

        if (code !== 0) {
            const said = err.trim().split("\n").slice(-4).join(" ");
            throw new Error(`modal ${name} failed (exit ${code}). ${said}`.trim());
        }

        return out;
    };

    const json = async <T>(args: string[], schema: z.ZodType<T>): Promise<T> => {
        const out = await ask(args, { timeoutMs: READ_TIMEOUT_MS });
        return schema.parse(SafeJSON.parse(out, { strict: true }));
    };

    const appOf = async (model: GpuModelId) => {
        const apps = await json(["app", "list", "--json"], appsSchema);
        return apps.find((app) => app.description === gpuAppName(model) && app.state === "deployed") ?? null;
    };

    const stateOf = async (appId: string): Promise<GpuState> => {
        try {
            const mine = (await json(["container", "list", "--json"], containersSchema)).filter(
                (container) => container.app_id === appId
            );

            if (mine.length === 0) {
                return { kind: "asleep" };
            }

            return mine.every(({ start_time }) => !start_time || start_time === "Pending")
                ? { kind: "starting" }
                : { kind: "awake" };
        } catch (error) {
            logger.warn({ error }, "[gpu] the containers cannot be listed");
            return { kind: "unknown", why: error instanceof Error ? error.message : String(error) };
        }
    };

    const makeLogin = async (signal: AbortSignal | undefined): Promise<GpuLogin> => {
        const active = activeOf(await json(["environment", "list", "--json"], environmentsSchema));
        const out = await ask(["workspace", "proxy-tokens", "create", "--json"], {
            timeoutMs: READ_TIMEOUT_MS,
            signal,
        });
        let id: string;
        let secret: string;

        try {
            const token = tokenSchema.parse(SafeJSON.parse(out, { strict: true }));
            id = token["Modal-Key"];
            secret = token["Modal-Secret"];
        } catch {
            // No cause: a parse error can repeat the text, which holds the secret.
            throw new Error(
                "Modal made a proxy token, but its answer could not be read. Delete it in the Modal dashboard."
            );
        }

        await ask(["workspace", "proxy-tokens", "allow", id, active], { timeoutMs: READ_TIMEOUT_MS, signal });
        return { callKey: `${id}.${secret}` };
    };

    return {
        id: "modal",
        title: "Modal",
        site: "modal.com",
        budget: {
            page: "https://modal.com/settings/usage",
            words: "Modal gives $30 of credit each month, and a budget can be set on its usage page.",
        },
        usdPerSec: ({ gpu, cpus, memoryGb }) => GPU_USD[gpu] + cpus * CPU_USD + memoryGb * GIB_USD,

        async missingProgram() {
            return Bun.which("modal") ? null : { name: "modal", install: "uv tool install modal && modal setup" };
        },

        program(model) {
            const files = [join(appDir(), `${model}.py`), join(appDir(), "..", "..", "models", model, "serve.py")];

            if (!files.every((file) => existsSync(file))) {
                return null;
            }

            const hash = createHash("sha256");

            for (const file of files) {
                hash.update(readFileSync(file));
            }

            return hash.digest("hex").slice(0, 12);
        },

        async place() {
            const environments = await json(["environment", "list", "--json"], environmentsSchema);
            const info = await ask(["token", "info"], { timeoutMs: READ_TIMEOUT_MS });
            const workspace = /^Workspace:\s+(\S+)/m.exec(info)?.[1];

            if (!workspace) {
                throw new Error("Modal named no workspace for the login of this Mac.");
            }

            return `${workspace}/${activeOf(environments)}`;
        },

        async deploy({ model, idleSec, login, signal, progress }: GpuDeployOrder) {
            const file = `${model.id}.py`;

            if (!existsSync(join(appDir(), file))) {
                throw new Error(`Modal has no app for ${model.title} in this copy of GenesisTools.`);
            }

            progress?.(null, "Loading the weights to a Modal volume");
            await ask(["run", `${file}::download`], { timeoutMs: DEPLOY_TIMEOUT_MS, signal, idleSec });
            progress?.(null, "Deploying the app");
            const out = await ask(["deploy", file], { timeoutMs: DEPLOY_TIMEOUT_MS, signal, idleSec });
            const url = /https:\/\/[a-z0-9.-]+\.modal\.(?:direct|run)/i.exec(out)?.[0];

            if (!url) {
                throw new Error("The app is deployed, but Modal named no address for it.");
            }

            // Last, so a failed deploy leaves no token behind.
            progress?.(null, "Making the call key");
            return { url, login: login ?? (await makeLogin(signal)) };
        },

        async find(model) {
            const app = await appOf(model);
            return app ? { url: null, state: await stateOf(app.app_id) } : null;
        },

        async billUsd(model) {
            try {
                const rows = await json(["billing", "report", "--for", "this month", "--json"], billSchema);
                const name = gpuAppName(model);
                return rows.filter((row) => row.description === name).reduce((sum, row) => sum + row.cost, 0);
            } catch (error) {
                logger.warn({ error }, "[gpu] the bill of Modal cannot be read");
                return null;
            }
        },

        headers: ({ callKey }) => ({ Authorization: `Bearer ${callKey}` }),

        async remove(model) {
            const name = gpuAppName(model);
            const app = await appOf(model);

            if (app) {
                await ask(["app", "stop", "--yes", name], { timeoutMs: READ_TIMEOUT_MS });
            }

            await ask(["volume", "delete", "--yes", "--allow-missing", name], { timeoutMs: READ_TIMEOUT_MS });
        },
    };
}
