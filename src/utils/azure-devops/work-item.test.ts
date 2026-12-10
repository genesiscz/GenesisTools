import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SafeJSON } from "@genesiscz/utils/json";
import { azCliGetJson } from "./az-cli";
import { readAzureConfigFile } from "./config-file";
import { type AdoGetJson, readWorkItemState } from "./work-item";

const ORG = "https://dev.azure.com/acme";

function fakeAdo(categories: Record<string, string>, failStates = false): { getJson: AdoGetJson; asked: string[] } {
    const asked: string[] = [];
    const getJson: AdoGetJson = async (url) => {
        asked.push(url);

        if (url.includes("/workitemtypes/")) {
            if (failStates) {
                throw new Error("Azure DevOps answered 503 Service Unavailable");
            }

            return { value: Object.entries(categories).map(([name, category]) => ({ name, category })) };
        }

        return { id: 7, fields: { "System.State": "Done", "System.WorkItemType": "User Story" } };
    };
    return { getJson, asked };
}

describe("readWorkItemState", () => {
    test("reads the state and its category, and the type's states once per process", async () => {
        const ado = fakeAdo({ New: "Proposed", Done: "Completed" });
        const ref = { org: ORG, project: "Web Shop", id: 7 };

        expect(await readWorkItemState(ref, ado.getJson)).toEqual({
            state: "Done",
            type: "User Story",
            category: "Completed",
        });
        await readWorkItemState(ref, ado.getJson);
        expect(ado.asked).toEqual([
            `${ORG}/Web%20Shop/_apis/wit/workitems/7?api-version=7.1&fields=System.State%2CSystem.WorkItemType`,
            `${ORG}/Web%20Shop/_apis/wit/workitemtypes/User%20Story/states?api-version=7.1`,
            `${ORG}/Web%20Shop/_apis/wit/workitems/7?api-version=7.1&fields=System.State%2CSystem.WorkItemType`,
        ]);
    });

    test("a failed read of the states throws and is asked again next time", async () => {
        const ref = { org: ORG, project: "Retry", id: 7 };
        await expect(readWorkItemState(ref, fakeAdo({}, true).getJson)).rejects.toThrow("503");
        expect((await readWorkItemState(ref, fakeAdo({ Done: "Completed" }).getJson)).category).toBe("Completed");
        expect((await readWorkItemState({ ...ref, project: "Other" }, fakeAdo({}).getJson)).category).toBeNull();
    });
});

describe("azCliGetJson", () => {
    const json = (body: unknown, init: ResponseInit = {}) =>
        new Response(SafeJSON.stringify(body), { headers: { "content-type": "application/json" }, ...init });

    test("signs each GET with one CLI token and throws on a refusal, a page or a failed sign-in", async () => {
        let tokens = 0;
        const headers: string[] = [];
        const answers = [json({ a: 1 }), json({}, { status: 401, statusText: "Unauthorized" }), new Response("<html>")];
        const getJson = azCliGetJson({
            token: async () => ({ ok: true, token: `t${++tokens}` }),
            fetch: async (_url, init) => {
                headers.push(new Headers(init.headers).get("authorization") ?? "");
                return answers.shift() ?? json({});
            },
        });

        expect(await getJson(`${ORG}/x`)).toEqual({ a: 1 });
        await expect(getJson(`${ORG}/y`)).rejects.toThrow("Azure DevOps answered 401 Unauthorized");
        await expect(getJson(`${ORG}/z`)).rejects.toThrow("az login");
        expect(headers).toEqual(["Bearer t1", "Bearer t1", "Bearer t1"]);

        const signedOut = azCliGetJson({ token: async () => ({ ok: false, stderr: "ERROR: Please run 'az login'" }) });
        await expect(signedOut(`${ORG}/x`)).rejects.toThrow("Azure CLI sign-in failed: Please run 'az login'");
    });
});

describe("readAzureConfigFile", () => {
    let folder = "";

    afterEach(() => {
        rmSync(folder, { recursive: true, force: true });
    });

    test("finds the config above the folder, and reads a searched file that does not parse as none", () => {
        folder = mkdtempSync(join(tmpdir(), "ado-config-"));
        const below = join(folder, "app", "src");
        mkdirSync(join(folder, ".claude", "azure"), { recursive: true });
        mkdirSync(below, { recursive: true });
        const file = join(folder, ".claude", "azure", "config.json");
        writeFileSync(file, SafeJSON.stringify({ org: ORG, project: "Web Shop" }));

        expect(readAzureConfigFile<{ org: string; project: string }>({ searchFrom: below, cwd: below })).toEqual({
            org: ORG,
            project: "Web Shop",
        });
        writeFileSync(file, "{ not json");
        expect(readAzureConfigFile({ searchFrom: below, cwd: below })).toBeNull();
    });
});
