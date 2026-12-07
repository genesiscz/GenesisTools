import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { openClient, TelegramSessionError } from "../session";
import { TelegramToolConfig } from "../TelegramToolConfig";
import { TGClient } from "../TGClient";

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
