import { describe, expect, test } from "bun:test";
import {
    projectFlagHint,
    projectOfUrl,
    projectScopedKey,
    scopeConfigToProject,
} from "@app/azure-devops/lib/project-scope";
import type { AzureConfig } from "@app/azure-devops/types";
import { extractTeamFromUrl } from "@app/azure-devops/url-parser";

describe("extractTeamFromUrl", () => {
    test("reads the team from a backlog URL and decodes it", () => {
        expect(
            extractTeamFromUrl("https://dev.azure.com/contoso/Widgets/_backlogs/backlog/Payments%20Team/Stories")
        ).toBe("Payments Team");
    });

    test("reads the team from a sprint taskboard URL", () => {
        expect(
            extractTeamFromUrl(
                "https://dev.azure.com/contoso/Widgets/_sprints/taskboard/Payments%20Team/Widgets/Sprint%201"
            )
        ).toBe("Payments Team");
    });

    test("reads the team from a /_boards/board/t/ URL", () => {
        expect(extractTeamFromUrl("https://dev.azure.com/contoso/Widgets/_boards/board/t/Team%20A/Stories")).toBe(
            "Team A"
        );
    });

    test("reads the team from a /_boards/board/<team>/<level> URL", () => {
        expect(extractTeamFromUrl("https://dev.azure.com/contoso/Widgets/_boards/board/Team%20B/Stories")).toBe(
            "Team B"
        );
    });

    test("a team query parameter wins over the path", () => {
        expect(extractTeamFromUrl("https://dev.azure.com/contoso/Widgets/_workitems?team=Team%20D&view=list")).toBe(
            "Team D"
        );
    });

    test("a plus sign in the query parameter decodes to a space", () => {
        expect(extractTeamFromUrl("https://dev.azure.com/contoso/Widgets/_workitems?team=Team+D")).toBe("Team D");
    });

    test("returns null for a work item URL, which carries no team", () => {
        expect(extractTeamFromUrl("https://dev.azure.com/contoso/Widgets/_workitems/edit/12345")).toBeNull();
    });

    test("returns null for a query URL", () => {
        expect(
            extractTeamFromUrl(
                "https://dev.azure.com/contoso/Widgets/_queries/query/00000000-0000-0000-0000-000000000000"
            )
        ).toBeNull();
    });
});

describe("projectOfUrl", () => {
    test("reads a project with underscores from a wiki page URL", () => {
        expect(projectOfUrl("https://dev.azure.com/contoso/Project_A_2/_wiki/wikis/Project_A_2.wiki/42/Intro")).toBe(
            "Project_A_2"
        );
    });

    test("percent-decodes the project", () => {
        expect(projectOfUrl("https://dev.azure.com/contoso/Caf%C3%A9%20Team/_workitems/edit/7")).toBe("Café Team");
    });

    test("reads a visualstudio.com URL, with or without DefaultCollection", () => {
        expect(projectOfUrl("https://contoso.visualstudio.com/ProjectA/_queries/query/abc")).toBe("ProjectA");
        expect(projectOfUrl("https://contoso.visualstudio.com/DefaultCollection/ProjectA/_wiki")).toBe("ProjectA");
    });

    test("returns null for an id, a path and an organization-level URL", () => {
        expect(projectOfUrl("42")).toBeNull();
        expect(projectOfUrl("/Intro/Setup")).toBeNull();
        expect(projectOfUrl("https://dev.azure.com/contoso/_apis/projects")).toBeNull();
        expect(projectOfUrl("https://example.com/contoso/ProjectA")).toBeNull();
    });
});

describe("scopeConfigToProject", () => {
    const config: AzureConfig = {
        org: "https://dev.azure.com/contoso",
        project: "ProjectA",
        projectId: "00000000-0000-0000-0000-00000000000a",
        apiResource: "resource",
        team: "Team A",
    };

    test("keeps the configured project when nothing names another", () => {
        expect(scopeConfigToProject(config, { input: "42" })).toBe(config);
        expect(scopeConfigToProject(config, {})).toBe(config);
    });

    test("takes the project from a URL whose organization differs only in case", () => {
        const scoped = scopeConfigToProject(config, {
            input: "https://dev.azure.com/Contoso/Project_B/_wiki/wikis/Project_B.wiki/55/Common-2.0.x",
        });

        expect(scoped.org).toBe("https://dev.azure.com/contoso");
        expect(scoped.project).toBe("Project_B");
        expect(scoped.projectId).toBe("Project_B");
        expect(scoped.team).toBeUndefined();
    });

    test("--project wins over the URL, and the configured project matches case-insensitively", () => {
        const url = "https://dev.azure.com/contoso/Project_B/_wiki/wikis/Project_B.wiki/55";

        expect(scopeConfigToProject(config, { input: url, project: "Project C" }).project).toBe("Project C");
        expect(scopeConfigToProject(config, { input: "55", project: "projecta" })).toBe(config);
    });

    test("a cache key keeps the bare id in the configured project and names any other project", () => {
        const other = scopeConfigToProject(config, { project: "Café Team" });

        expect(projectScopedKey("q-1", config, config)).toBe("q-1");
        expect(projectScopedKey("q-1", { ...config, project: "projecta" }, config)).toBe("q-1");
        expect(projectScopedKey("q-1", other, config)).toBe("q-1@Caf%C3%A9%20Team");
    });

    test("refuses a URL of another organization", () => {
        expect(() =>
            scopeConfigToProject(config, { input: "https://dev.azure.com/fabrikam/Project_B/_wiki/wikis/x/1" })
        ).toThrow("organization 'fabrikam'");
    });
});

test("a copied --project hint keeps a project name with shell syntax as one literal word", () => {
    const configured: AzureConfig = {
        org: "https://dev.azure.com/acme",
        project: "Home",
        projectId: "p1",
        apiResource: "resource",
    };
    const scoped = { ...configured, project: "A $(id) B's" };
    expect(projectFlagHint(scoped, configured)).toBe(" --project 'A $(id) B'\\''s'");
});
