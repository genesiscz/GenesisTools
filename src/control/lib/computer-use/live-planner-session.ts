import { rmSync } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AccountEntry } from "@genesiscz/utils/ai/config/schema";
import { CodexAccountBinding } from "@genesiscz/utils/ai/openai/account-binding";
import { buildAccountLaunchOptions } from "@genesiscz/utils/ai/openai/account-launch-options";
import {
    AppServerClient,
    type AppServerProcess,
    type RpcNotification,
    type RpcServerRequest,
    type SpawnAppServerOptions,
    spawnAppServer,
} from "@genesiscz/utils/ai/openai/app-server-client";
import { resolveCodexBinary } from "@genesiscz/utils/ai/openai/codex-binary";
import { codexHomeFor } from "@genesiscz/utils/ai/providers/plugins/openai-sub/usage";
import { recordUsage } from "@genesiscz/utils/ai/usage";
import { withTimeout } from "@genesiscz/utils/async";
import { Executor } from "@genesiscz/utils/cli";
import { codexLoginCommand } from "@genesiscz/utils/genesis-tools/tools/ai";
import { loadCanvas } from "@genesiscz/utils/image/canvas";
import { SafeJSON } from "@genesiscz/utils/json";
import { logger } from "@genesiscz/utils/logger";
import { profiler } from "@genesiscz/utils/profile";
import { nativeHome } from "@genesiscz/utils/providers/session-paths";
import { untilAborted } from "@genesiscz/utils/until-aborted";
import { parse } from "@iarna/toml";
import { z } from "zod";
import { controlChatAccount, requireControlModels } from "../model-policy";
import type { LivePlanner, PlanReceipt, PlanRequest } from "./live-planner";

const prof = profiler.scope("control-live");
const log = logger.child({ component: "control:planner-session" });

/** How long a turn that nobody reads may take to stop before the planner interrupts it, or leaves its thread. */
const STOP_MS = 2000;

/** GPT-6 models like to write the steps as commentary and then again as the final answer. */
const oneMessage = "Write exactly one message: the final answer. Never write commentary before it.";

/** The installed Codex CLI, as this planner uses it. Tests pass a fake. */
export interface PlannerTransport {
    /** The CLI's own model catalog. */
    models(home: string): Promise<unknown>;
    start(options: SpawnAppServerOptions): AppServerProcess;
}

const codexCli: PlannerTransport = {
    async models(home) {
        const codex = new Executor({ prefix: resolveCodexBinary(), env: { CODEX_HOME: home, HOME: home } });
        const { stdout } = await codex.exec(["debug", "models"], { timeout: 10_000 });
        return SafeJSON.parse(stdout, { strict: true });
    },
    start: spawnAppServer,
};

/**
 * The whole configuration of the planner's Codex. It lives in a scratch home, so the user's settings, MCP servers,
 * skills and AGENTS.md never load. The keys remove what Codex adds by itself: tools, agents and extra context.
 */
const isolation = (effort: string, catalog: string) => `model_catalog_json = ${SafeJSON.stringify(catalog)}
model_reasoning_effort = ${SafeJSON.stringify(effort)}
web_search = "disabled"
project_doc_max_bytes = 0
include_environment_context = false
include_permissions_instructions = false
include_apps_instructions = false
include_collaboration_mode_instructions = false

[agents]
enabled = false

[analytics]
enabled = false

[history]
persistence = "none"

[skills]
include_instructions = false

[skills.bundled]
enabled = false

[tools.experimental_request_user_input]
enabled = false

[features]
apps = false
goals = false
hooks = false
image_generation = false
plugins = false
shell_tool = false
sleep_tool = false
view_image = false
`;

const catalogSchema = z.object({
    models: z.array(
        z.looseObject({
            slug: z.string(),
            supported_reasoning_levels: z.array(z.looseObject({ effort: z.string() })).min(1),
            input_modalities: z.array(z.string()).default(["text", "image"]),
            service_tiers: z.array(z.looseObject({ id: z.string() })).default([]),
        })
    ),
});

/** Each model asks for its own tools in the catalog, whatever the features say, so its record must not ask. */
const withoutTools = {
    tool_mode: "direct",
    shell_type: "disabled",
    apply_patch_tool_type: null,
    multi_agent_version: "disabled",
    experimental_supported_tools: [],
    supports_search_tool: false,
};

/** The planner uses the fast tier only when the user already chose it for this account's Codex. */
async function choseFastTier(account: AccountEntry): Promise<boolean> {
    const path = join(codexHomeFor(account) ?? nativeHome("codex"), "config.toml");

    try {
        const tier = parse(await readFile(path, "utf8")).service_tier;
        return tier === "fast" || tier === "priority";
    } catch (error) {
        log.debug({ error }, "no readable Codex settings; the planner uses the standard tier");
        return false;
    }
}

const PATCH = 32;
const MAX_SIDE = 2048;
const MAX_PATCHES = 2500;

/**
 * OpenAI covers a picture with 32 px patches, and a started patch costs a whole one. Detail `high` allows 2048 px a
 * side and 2500 patches on every current model; a larger picture is scaled down after the upload.
 * https://developers.openai.com/api/docs/guides/images-vision, read 2026-12-22.
 */
export function patchGrid({ width, height }: { width: number; height: number }): { width: number; height: number } {
    const scale = Math.min(
        1,
        MAX_SIDE / Math.max(width, height),
        Math.sqrt((MAX_PATCHES * PATCH ** 2) / (width * height))
    );
    const fit = (side: number) => Math.max(1, Math.floor((side * scale) / PATCH)) * PATCH;
    return { width: fit(width), height: fit(height) };
}

export async function modelPicture(png: Uint8Array): Promise<string> {
    const { createCanvas, loadImage } = await loadCanvas();
    const image = await loadImage(Buffer.from(png));
    const { width, height } = patchGrid(image);
    const canvas = createCanvas(width, height);
    const context = canvas.getContext("2d");
    // "high" doubles the time of the whole conversion, and 11 pt text reads the same.
    context.imageSmoothingQuality = "medium";
    context.drawImage(image, 0, 0, width, height);
    const jpeg = await canvas.encode("jpeg", 80);
    return `data:image/jpeg;base64,${jpeg.toString("base64")}`;
}

const threadReply = z.object({ thread: z.object({ id: z.string() }) });
const turnReply = z.object({ turn: z.object({ id: z.string() }) });
const eventSchema = z.object({
    threadId: z.string(),
    itemId: z.string().optional(),
    delta: z.string().optional(),
    turn: z
        .object({
            id: z.string(),
            status: z.string(),
            error: z.object({ codexErrorInfo: z.unknown() }).nullish(),
        })
        .optional(),
    tokenUsage: z
        .object({
            last: z.object({ inputTokens: z.number(), cachedInputTokens: z.number(), outputTokens: z.number() }),
        })
        .optional(),
});

/** Only the kind of a provider error is used. Its message can contain the window's contents. */
function providerError(info: unknown): Error {
    const kind = typeof info === "string" ? info : Object.keys(z.looseObject({}).catch({}).parse(info))[0];
    const reasons: Record<string, string> = {
        usageLimitExceeded: "The subscription has no usage left. Wait for its reset or choose another account.",
        unauthorized: `The subscription refused the login. Sign in again with ${codexLoginCommand()}.`,
        serverOverloaded: "OpenAI is overloaded. Try again.",
        contextWindowExceeded: "The planner's session is full. Open a new live session.",
    };
    return new Error(
        reasons[kind ?? ""] ?? "The planner's model request failed. Check model access and picture support."
    );
}

interface Turn {
    id: PromiseWithResolvers<string>;
    /** Settles when Codex reports that the turn is over, or when it never began. */
    end: PromiseWithResolvers<void>;
    over: boolean;
    /** The message that carries the plan. A second message repeats it, and its steps must not run twice. */
    message?: string;
    planned: PromiseWithResolvers<void>;
    read(chunk: string): void;
}

interface Session {
    client: AppServerClient;
    account: AccountEntry;
    model: string;
    tier: string;
    cwd: string;
}

/**
 * One warm Codex thread on a ChatGPT subscription that writes every plan of a live session. Codex keeps the
 * conversation on one socket and sends only the new input, so a plan carries only its prompt, and a picture only when
 * the pixels changed.
 *
 * Prepare it as soon as a live session starts, not at its first goal: Codex still connects and warms its socket for
 * about 3 s after `prepare` returns, no notification says when that ends, and a plan before it waits.
 */
export class SessionPlanner implements LivePlanner {
    private readonly transport: PlannerTransport;
    private session?: Session;
    private thread?: string;
    private turn?: Turn;
    /** Settles when the last cancelled turn is over. It never rejects. */
    private stopped: Promise<void> = Promise.resolve();
    /** The newest picture, and whether the current thread has it. */
    private picture?: { url: string; sent: boolean };
    private failure?: Error;
    private release?: () => void;

    constructor(private readonly options: { model: string; system: string; transport?: PlannerTransport }) {
        this.transport = options.transport ?? codexCli;
    }

    get usable(): boolean {
        return this.failure === undefined;
    }

    async prepare({ signal, timeoutMs }: { signal: AbortSignal; timeoutMs: number }): Promise<void> {
        const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

        limit.throwIfAborted();
        const opening = this.open(limit);

        try {
            await prof.measureAsync("planner-prepare", () => untilAborted(opening, limit));
        } catch (error) {
            this.close();
            // An abort ends only the wait. Whatever the open still made goes when it settles.
            void opening.catch(() => {}).finally(() => this.close());
            throw error;
        }
    }

    async plan({ prompt, frame, signal, timeoutMs, onText }: PlanRequest): Promise<PlanReceipt> {
        const started = performance.now();
        const limit = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
        limit.throwIfAborted();
        await requireControlModels();

        if (frame) {
            const url = await prof.measureAsync("planner-picture", () => modelPicture(frame.bytes));
            this.picture = { url, sent: false };
        }

        await untilAborted(this.stopped, limit);
        limit.throwIfAborted();
        const { client } = this.ready();

        if (this.turn) {
            throw new Error("The planner already writes a plan. Cancel that plan first.");
        }

        let firstTextMs: number | undefined;
        const cancelled = Promise.withResolvers<never>();
        const cancel = () => cancelled.reject(limit.reason);
        const turn: Turn = {
            id: Promise.withResolvers(),
            end: Promise.withResolvers(),
            over: false,
            planned: Promise.withResolvers(),
            read(chunk) {
                firstTextMs ??= performance.now() - started;

                try {
                    onText(chunk);
                } catch (error) {
                    turn.read = () => {};
                    cancelled.reject(error);
                }
            },
        };
        this.turn = turn;
        const picture = this.picture?.sent ? undefined : this.picture;
        limit.addEventListener("abort", cancel, { once: true });

        try {
            const thread = this.thread;
            client
                .request("turn/start", {
                    threadId: thread,
                    input: [
                        ...(picture ? [{ type: "image", url: picture.url, detail: "original" }] : []),
                        { type: "text", text: prompt, text_elements: [] },
                    ],
                })
                .then((reply) => {
                    turn.id.resolve(turnReply.parse(reply).turn.id);

                    // A late reply for a thread that was given up says nothing about the new one.
                    if (picture && this.thread === thread) {
                        picture.sent = true;
                    }
                })
                .catch(() => this.finish(turn, this.failure ?? providerError(undefined)));
            await Promise.race([turn.planned.promise, turn.end.promise, cancelled.promise]);

            if (!turn.over) {
                this.stopped = this.drain(turn);
            }
        } catch (error) {
            turn.read = () => {};

            if (!turn.over) {
                this.stopped = this.stop(turn);
            }

            throw error;
        } finally {
            limit.removeEventListener("abort", cancel);
        }

        const totalMs = performance.now() - started;
        prof.record("planner-first-text", firstTextMs ?? totalMs);
        prof.record("planner-plan", totalMs);
        return { firstTextMs, totalMs, sentBytes: Buffer.byteLength(prompt) + (picture?.url.length ?? 0) };
    }

    close(): void {
        this.fail(new Error("The planner's session is closed."));
        const { client } = this.session ?? {};
        const release = this.release;
        this.session = undefined;
        this.release = undefined;
        void Promise.resolve(client?.close())
            .catch((error: unknown) => log.debug({ error }, "closing the planner's Codex failed"))
            .finally(() => release?.());
    }

    private async open(signal: AbortSignal): Promise<void> {
        const target = await controlChatAccount(this.options.model);

        if (target.plugin.id !== "openai-sub") {
            throw new Error(
                `The planner's session needs a ChatGPT subscription account, and this model uses ${target.plugin.id}.`
            );
        }

        signal.throwIfAborted();
        const root = await mkdtemp(join(tmpdir(), "gt-live-planner-"));
        let server: AppServerProcess | undefined;
        const remove = () => rmSync(root, { recursive: true, force: true, maxRetries: 3 });
        // A Codex that stops by itself still writes its state, and that brings the folder back.
        const abandon = () => {
            server?.kill("SIGKILL");
            remove();
        };
        process.once("exit", abandon);
        this.release = () => {
            process.off("exit", abandon);
            remove();
        };
        const [home, cwd, catalog] = ["home", "empty", "models.json"].map((name) => join(root, name));
        await Promise.all([mkdir(home), mkdir(cwd)]);
        const [models, binding, fast] = await Promise.all([
            this.transport.models(home),
            login(target.account),
            choseFastTier(target.account),
            loadCanvas(),
        ]);
        const record = catalogSchema.parse(models).models.find((model) => model.slug === target.model.id);

        if (!record) {
            throw new Error(
                `The installed Codex CLI does not know ${target.model.id}. Update Codex or change the model.`
            );
        }

        if (!record.input_modalities.includes("image")) {
            throw new Error(`${target.model.id} does not read pictures. Choose another model.`);
        }

        await Promise.all([
            writeFile(catalog, SafeJSON.stringify({ models: [{ ...record, ...withoutTools }] }, { strict: true })),
            writeFile(join(home, "config.toml"), isolation(record.supported_reasoning_levels[0].effort, catalog)),
        ]);
        signal.throwIfAborted();
        const launch = buildAccountLaunchOptions({ sharedHome: home, accountName: target.account.name, cwd });
        server = this.transport.start({ ...launch, envOverrides: { ...launch.envOverrides, HOME: home } });
        const client = new AppServerClient(server, {
            onNotification: (notification) => this.receive(notification),
            onServerRequest: (request) => answer(request, binding),
            onExit: (code) =>
                this.fail(new Error(`The planner's Codex stopped (exit code ${code}). Open a new live session.`)),
            onStderr: (text) => log.debug({ bytes: text.length }, "the planner's Codex wrote to stderr"),
        });
        this.session = {
            client,
            account: target.account,
            model: target.model.id,
            tier: fast && record.service_tiers.some((tier) => tier.id === "priority") ? "priority" : "default",
            cwd,
        };
        await client.request("initialize", {
            clientInfo: { name: "genesis-tools-control", title: "GenesisTools control", version: "0.1.0" },
            capabilities: {
                experimentalApi: true,
                // Each repeats the whole input, picture included.
                optOutNotificationMethods: ["item/started", "item/completed"],
            },
        });
        await client.notify("initialized");
        await binding.authenticate(client);
        await this.openThread();
    }

    /** Codex also connects and warms the socket for a new thread, so the first plan finds it open. */
    private async openThread(): Promise<void> {
        const { client, model, tier, cwd } = this.ready();
        const reply = await client.request("thread/start", {
            model,
            modelProvider: "openai",
            serviceTier: tier,
            ephemeral: true,
            cwd,
            sandbox: "read-only",
            approvalPolicy: "never",
            environments: [],
            dynamicTools: [],
            baseInstructions: "",
            developerInstructions: `${this.options.system}\n${oneMessage}`,
        });
        this.thread = threadReply.parse(reply).thread.id;

        if (this.picture) {
            this.picture.sent = false;
        }
    }

    private ready(): Session {
        if (this.failure) {
            throw this.failure;
        }

        if (!this.session) {
            throw new Error("The planner's session is not open.");
        }

        return this.session;
    }

    private receive({ method, params }: RpcNotification): void {
        const event = eventSchema.safeParse(params);
        const { turn, session } = this;

        if (!event.success || event.data.threadId !== this.thread || !turn || !session) {
            return;
        }

        const { data } = event;

        if (method === "turn/started" && data.turn) {
            turn.id.resolve(data.turn.id);
        } else if (method === "item/agentMessage/delta" && data.delta) {
            turn.message ??= data.itemId;

            if (data.itemId === turn.message) {
                turn.read(data.delta);
            } else {
                turn.planned.resolve();
            }
        } else if (method === "thread/tokenUsage/updated" && data.tokenUsage) {
            const { inputTokens, cachedInputTokens, outputTokens } = data.tokenUsage.last;
            void recordUsage({
                app: "control",
                accountId: session.account.id,
                provider: "openai-sub",
                modelId: session.model,
                inputTokens: inputTokens - cachedInputTokens,
                outputTokens,
                meta: { cacheReadTokens: cachedInputTokens },
            });
        } else if (method === "turn/completed" && data.turn) {
            this.finish(
                turn,
                data.turn.status === "completed" ? undefined : providerError(data.turn.error?.codexErrorInfo)
            );
        }
    }

    private finish(turn: Turn, error?: Error): void {
        turn.over = true;

        if (this.turn === turn) {
            this.turn = undefined;
        }

        if (error) {
            turn.end.reject(error);
        } else {
            turn.end.resolve();
        }
    }

    /** The first reason stays: a later close does not hide why the session died. */
    private fail(error: Error): void {
        this.failure ??= error;

        if (this.turn) {
            this.finish(this.turn, this.failure);
        }
    }

    /** Lets a turn with a finished plan end by itself: an interrupt costs a new socket and all input again. */
    private async drain(turn: Turn): Promise<void> {
        await withTimeout(turn.end.promise, STOP_MS).catch(() => (turn.over ? undefined : this.stop(turn)));
    }

    /** Interrupts a cancelled turn. A turn that does not stop keeps its thread, and the planner takes a new one. */
    private async stop(turn: Turn): Promise<void> {
        const over = turn.end.promise.catch(() => {});
        const interrupt = async () => {
            const { client } = this.ready();
            await client.request("turn/interrupt", { threadId: this.thread, turnId: await turn.id.promise });
            await over;
        };

        try {
            await withTimeout(Promise.race([over, interrupt()]), STOP_MS);
        } catch (error) {
            if (turn.over || this.failure) {
                return;
            }

            log.debug({ error }, "a cancelled plan did not stop; the planner opens a new thread");
            this.turn = undefined;
            await this.openThread().catch(() => this.fail(new Error("The planner's session could not restart.")));
        }
    }
}

/** Reads the token before Codex starts, so an expired login fails at once and a good one is ready. */
async function login(account: AccountEntry): Promise<CodexAccountBinding> {
    const binding = await CodexAccountBinding.create(account.id, { allowRefresh: true });
    await binding.tokens();
    return binding;
}

async function answer({ method, params }: RpcServerRequest, binding: CodexAccountBinding): Promise<unknown> {
    if (method !== "account/chatgptAuthTokens/refresh") {
        throw new Error("The planner has no tools and gives no approvals.");
    }

    const { previousAccountId } = z.object({ previousAccountId: z.string().nullish() }).parse(params);
    return binding.refresh(previousAccountId ?? null);
}
