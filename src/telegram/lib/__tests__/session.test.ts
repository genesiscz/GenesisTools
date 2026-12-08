import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import bigInt from "big-integer";
import { Api } from "telegram";
import {
    buildFreshConfig,
    connectWithDeadline,
    disconnectWithDeadline,
    openClient,
    saveSignedInSession,
    TelegramSessionError,
} from "../session";
import { TelegramToolConfig } from "../TelegramToolConfig";
import { TGClient } from "../TGClient";
import type { TelegramConfigDataV2 } from "../types";

class SessionConfig extends TelegramToolConfig {
    constructor(private readonly hasSession: boolean) {
        super();
    }

    override hasValidSession(): boolean {
        return this.hasSession;
    }
}

class FakeClient extends TGClient {
    readonly disconnectCalls = mock(async () => {});

    constructor(private readonly authorized: boolean) {
        super(1, "0".repeat(32));
    }

    override async connect(): Promise<boolean> {
        return this.authorized;
    }

    override async disconnect(): Promise<void> {
        await this.disconnectCalls();
    }
}

class MemoryConfig extends TelegramToolConfig {
    constructor(public stored: TelegramConfigDataV2 | null) {
        super();
    }

    override async load(): Promise<TelegramConfigDataV2 | null> {
        return this.stored;
    }

    override async save(config: TelegramConfigDataV2): Promise<void> {
        this.stored = config;
    }
}

function invented(phone: string, firstName: string): Api.User {
    return new Api.User({ id: bigInt(4242), firstName, phone });
}

describe("connectWithDeadline and disconnectWithDeadline", () => {
    it("rejects at the deadline and closes a connect that finishes after it", async () => {
        let finishConnect: (authorized: boolean) => void = () => undefined;
        const disconnected = mock(async () => {});
        const client = new FakeClient(true);
        Object.assign(client, {
            connect: () =>
                new Promise<boolean>((resolve) => {
                    finishConnect = resolve;
                }),
            disconnect: disconnected,
        });

        const error = await connectWithDeadline(client, 5).catch((err: unknown) => err);
        finishConnect(true);
        await Bun.sleep(1);

        expect(error instanceof Error ? error.message : "").toContain("did not finish the connect");
        expect(disconnected).toHaveBeenCalledTimes(1);
    });

    it("returns when the teardown stalls past its deadline", async () => {
        const client = new FakeClient(true);
        Object.assign(client, { disconnect: () => new Promise<void>(() => undefined) });

        await disconnectWithDeadline(client, 5);

        expect(true).toBe(true);
    });
});

describe("saveSignedInSession", () => {
    it("saves the signed-in identity with the session and keeps the watched chats", async () => {
        const before = buildFreshConfig({
            apiId: 1,
            apiHash: "0".repeat(32),
            session: "old",
            me: invented("+10000000001", "Alice"),
        });
        const config = new MemoryConfig({
            ...before,
            contacts: [
                {
                    ...before.globalDefaults,
                    userId: "77",
                    displayName: "Invented",
                    chatType: "user",
                    actions: [],
                    replyDelayMin: 0,
                    replyDelayMax: 0,
                },
            ],
        });

        const same = await saveSignedInSession(config, {
            apiId: 1,
            apiHash: "0".repeat(32),
            session: "new",
            me: invented("+10000000001", "Alice B"),
        });

        expect(same).toEqual({ accountChanged: false });
        expect([config.stored?.session, config.stored?.me?.firstName, config.stored?.contacts.length]).toEqual([
            "new",
            "Alice B",
            1,
        ]);

        const other = await saveSignedInSession(config, {
            apiId: 1,
            apiHash: "0".repeat(32),
            session: "newer",
            me: invented("+10000000002", "Bob"),
        });

        expect(other).toEqual({ accountChanged: true });
        expect([config.stored?.me?.firstName, config.stored?.me?.phone]).toEqual(["Bob", "+10000000002"]);
    });
});

describe("openClient", () => {
    afterEach(() => {
        mock.restore();
    });

    it("disconnects an unauthorized client and throws an expired TelegramSessionError", async () => {
        const fake = new FakeClient(false);
        spyOn(TGClient, "fromConfig").mockReturnValue(fake);

        const error = await openClient(new SessionConfig(true)).catch((err: unknown) => err);

        expect(error).toBeInstanceOf(TelegramSessionError);
        expect(error instanceof TelegramSessionError ? error.reason : null).toBe("expired");
        expect(error instanceof Error ? error.message : "").toContain("telegram login");
        expect(fake.disconnectCalls).toHaveBeenCalledTimes(1);
    });

    it("throws not-configured without creating a client when no session is saved", async () => {
        const fromConfig = spyOn(TGClient, "fromConfig");

        const error = await openClient(new SessionConfig(false)).catch((err: unknown) => err);

        expect(error instanceof TelegramSessionError ? error.reason : null).toBe("not-configured");
        expect(fromConfig).not.toHaveBeenCalled();
    });

    it("returns an authorized client still connected", async () => {
        const fake = new FakeClient(true);
        spyOn(TGClient, "fromConfig").mockReturnValue(fake);

        const client = await openClient(new SessionConfig(true));

        expect(client).toBe(fake);
        expect(fake.disconnectCalls).not.toHaveBeenCalled();
    });
});
