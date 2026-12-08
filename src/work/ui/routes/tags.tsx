import { TagsPage } from "@app/work/ui/features/tags/TagsPage";
import { createFileRoute } from "@tanstack/react-router";

/** The tag registry: saved and ad hoc tags of every project, with rename, merge, colour and delete (P15). */
export const Route = createFileRoute("/tags")({
    component: TagsPage,
});
