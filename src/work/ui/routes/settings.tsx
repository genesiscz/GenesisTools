import { SettingsPage } from "@app/work/ui/features/settings/SettingsPage";
import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/settings")({
    component: () => (
        <div className="work-scroll">
            <SettingsPage />
        </div>
    ),
});
