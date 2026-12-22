import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { bearerToken } from "./client";
import { DeviceStore, hashToken, MAX_PAIR_FAILURES } from "./device-store";

describe("device pairing", () => {
    let dir: string;
    let file: string;
    let devices: DeviceStore;
    let clock: number;

    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "device-pairing-"));
        file = join(dir, "devices.json");
        clock = Date.parse("2026-01-01T00:00:00Z");
        devices = new DeviceStore({ file, tokenPrefix: "gtshare_", now: () => clock });
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("recognizes bearer schemes without changing token case", () => {
        expect(
            bearerToken(
                new Request("https://share.example.com", {
                    headers: { Authorization: "bearer MixedCaseToken" },
                })
            )
        ).toBe("MixedCaseToken");
        expect(
            bearerToken(
                new Request("https://share.example.com", {
                    headers: { Authorization: "Basic MixedCaseToken" },
                })
            )
        ).toBeNull();
    });

    test("a pairing code works once, the server keeps only the token's hash, and the token authenticates", async () => {
        const { code } = devices.createPairingCode();
        const paired = await devices.pair(code, "work");

        expect(paired).not.toBeNull();
        expect(await devices.pair(code, "again")).toBeNull();

        const stored = readFileSync(file, "utf8");
        expect(stored).not.toContain(paired?.token ?? "missing");
        expect(stored).toContain(hashToken(paired?.token ?? ""));
        expect((await devices.authenticate(paired?.token ?? ""))?.name).toBe("work");
        expect(await devices.authenticate("gtshare_not-a-real-token")).toBeNull();
    });

    test("an expired code fails, and enough wrong codes drop every pending code", async () => {
        const expired = devices.createPairingCode({ ttlMs: 1000 });
        clock += 2000;
        expect(await devices.pair(expired.code, "late")).toBeNull();

        const live = devices.createPairingCode();

        for (let attempt = 0; attempt < MAX_PAIR_FAILURES; attempt++) {
            expect(await devices.pair("WRONG-CODE", "guess")).toBeNull();
        }

        expect(await devices.pair(live.code, "too late")).toBeNull();
    });

    test("a right code ends the row of wrong ones, so typos before and after it never add up", async () => {
        const first = devices.createPairingCode();
        const second = devices.createPairingCode();

        for (let attempt = 1; attempt < MAX_PAIR_FAILURES; attempt++) {
            expect(await devices.pair("WRONG-CODE", "typo")).toBeNull();
        }

        expect(await devices.pair(first.code, "work")).not.toBeNull();

        for (let attempt = 1; attempt < MAX_PAIR_FAILURES; attempt++) {
            expect(await devices.pair("WRONG-CODE", "typo")).toBeNull();
        }

        expect(await devices.pair(second.code, "phone")).not.toBeNull();
    });

    test("concurrent redemptions preserve both devices in the version 1 file", async () => {
        const first = devices.createPairingCode();
        const second = devices.createPairingCode();
        const paired = await Promise.all([devices.pair(first.code, "desk"), devices.pair(second.code, "laptop")]);

        const reloaded = new DeviceStore({ file, tokenPrefix: "gtshare_", now: () => clock });
        const saved = await reloaded.list();
        expect(saved.map(({ name }) => name).sort()).toEqual(["desk", "laptop"]);
        expect(saved.map(({ tokenHash }) => tokenHash).sort()).toEqual(
            paired.map((entry) => hashToken(entry?.token ?? "")).sort()
        );
    });

    test("a code with a subject makes a device of that subject; a code without one stores none", async () => {
        const forDana = devices.createPairingCode({ subject: "p_dana0001" });
        const plain = devices.createPairingCode();
        const paired = await devices.pair(forDana.code, "dana laptop");
        const unpaired = await devices.pair(plain.code, "shared desk");

        expect(paired?.subject).toBe("p_dana0001");
        expect(unpaired).not.toHaveProperty("subject");
        expect((await devices.authenticate(paired?.token ?? ""))?.subject).toBe("p_dana0001");

        const saved = SafeJSON.parse(readFileSync(file, "utf8"), { strict: true });
        expect(saved.devices.find((device: { name: string }) => device.name === "shared desk")).not.toHaveProperty(
            "subject"
        );
    });

    test("issue makes a device without a code, and revokeSubject ends every device of a subject", async () => {
        const first = await devices.issue({ name: "dana phone", subject: "p_dana0001" });
        const second = await devices.issue({ name: "dana laptop", subject: "p_dana0001" });
        const alice = await devices.issue({ name: "alice desk", subject: "p_alice001" });
        const nobody = await devices.issue({ name: "kiosk" });

        expect(first.subject).toBe("p_dana0001");
        expect(nobody).not.toHaveProperty("subject");
        expect((await devices.authenticate(first.token))?.name).toBe("dana phone");

        expect(await devices.revokeSubject("p_dana0001")).toBe(2);
        expect(await devices.revokeSubject("p_dana0001")).toBe(0);
        expect(await devices.authenticate(first.token)).toBeNull();
        expect(await devices.authenticate(second.token)).toBeNull();
        expect((await devices.authenticate(alice.token))?.name).toBe("alice desk");
        expect((await devices.authenticate(nobody.token))?.name).toBe("kiosk");
    });

    test("a devices file without subjects loads, and revokeSubject leaves its devices alone", async () => {
        const device = {
            id: "0123456789ab",
            name: "desk",
            tokenHash: hashToken("gtshare_old-device-token"),
            createdAt: new Date(clock).toISOString(),
        };
        writeFileSync(file, SafeJSON.stringify({ version: 1, devices: [device] }), { mode: 0o600 });

        expect(await devices.list()).toEqual([device]);
        expect(await devices.revokeSubject("p_dana0001")).toBe(0);
        expect(await devices.list()).toEqual([device]);
    });

    test("a token on disk from the old server authenticates after reload", async () => {
        const token = "gtshare_0123456789abcdef0123456789abcdef0123456789a";
        const device = {
            id: "0123456789ab",
            name: "desk",
            tokenHash: "11c81b1f6fdc893f8594699c16c2b405090387528d2205ccd80165d5aa627e55",
            createdAt: new Date(clock).toISOString(),
        };
        writeFileSync(file, SafeJSON.stringify({ version: 1, devices: [device] }), { mode: 0o600 });

        const reloaded = new DeviceStore({ file, tokenPrefix: "another_", now: () => clock });
        expect(await reloaded.authenticate(token)).toEqual(device);
        expect(await devices.list()).toEqual([{ ...device, lastUsedAt: new Date(clock).toISOString() }]);
    });
});
