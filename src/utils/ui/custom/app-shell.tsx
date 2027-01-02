import { Separator } from "@ui/components/separator";
import { SidebarInset, SidebarProvider, type SidebarShortcut, SidebarTrigger } from "@ui/components/sidebar";
import { cn } from "@ui/lib/utils";
import { ThemeProvider } from "@ui/theme/provider";
import type React from "react";
import type { DashboardKey } from "../dashboards";
import { GlowOrbsNexus } from "./glow-orbs";
import { ThemeSwitch } from "./theme-switch";

interface AppShellProps {
    sidebar: React.ReactNode;
    title?: string;
    description?: string;
    statusLabel?: string;
    /** Draws the status in place of the default pill: a dashboard that knows its connection gives its own mark. */
    status?: React.ReactNode;
    /** Extra controls on the right of the top bar (before the status pill). */
    headerEnd?: React.ReactNode;
    /** Ambient bloom. Default "subtle" (dashboard / DashboardLayout-safe, no
     *  perf cost). "rich" = warm amber+teal static bloom. "playful" = restrained
     *  4-hue (amber/teal/magenta/violet) static wash. "rich-animated" = +pulse
     *  (low-cost single-purpose pages only — see GlowOrbsNexus). */
    glowVariant?: "subtle" | "rich" | "rich-animated" | "playful";
    /** Token theme class applied to the shell root (e.g. "cyberpunk", "wow").
     *  Pins token values regardless of ambient; default inherits (dashboard). */
    themeClass?: string;
    /** Registry key of this dashboard; shows the look switch in the top bar. Pass the
     *  matching `useDashboardTheme(key).className` as `themeClass`. */
    themeKey?: DashboardKey;
    /** The key that toggles the sidebar; absent: Cmd or Ctrl with B. Null: none. */
    sidebarShortcut?: SidebarShortcut | null;
    gridBackground?: boolean;
    scanLinesEffect?: boolean;
    /** A 44 px top bar for a dense app. Default: the 64 px bar. */
    compact?: boolean;
    /** Classes of the content area. Default `p-6`; a full-bleed app passes `p-0`. */
    mainClassName?: string;
    /** The element of the top bar's title. Default "h1"; an app whose pages carry their own h1 passes "p". */
    titleTag?: "h1" | "p";
    children: React.ReactNode;
}

export function AppShell({
    sidebar,
    title,
    description,
    statusLabel = "System Online",
    status,
    headerEnd,
    glowVariant = "subtle",
    themeClass,
    themeKey,
    sidebarShortcut,
    gridBackground,
    scanLinesEffect,
    compact,
    mainClassName,
    titleTag: TitleTag = "h1",
    children,
}: AppShellProps) {
    return (
        <ThemeProvider variant="nexus">
            <SidebarProvider className={cn("nexus", themeClass)} shortcut={sidebarShortcut}>
                <div className="fixed inset-0 -z-20 bg-background pointer-events-none" />
                <div data-glow-orbs className="fixed inset-0 -z-10 overflow-hidden pointer-events-none">
                    <GlowOrbsNexus variant={glowVariant} />
                </div>
                {gridBackground && (
                    <div className="fixed inset-0 -z-10 cyber-grid opacity-[0.35] pointer-events-none" />
                )}
                {scanLinesEffect && (
                    <div className="fixed inset-0 z-50 scan-lines opacity-[0.04] pointer-events-none" />
                )}

                {sidebar}
                <SidebarInset className="min-w-0 bg-transparent">
                    <header
                        className={cn(
                            "sticky top-0 z-10 flex items-center gap-3 border-b border-primary/20 backdrop-blur-xl px-4",
                            // A dense page scrolls text under the bar, and at 70% it stays readable there.
                            compact ? "min-h-11 bg-background/95 py-1" : "min-h-16 bg-background/70 py-2.5"
                        )}
                    >
                        <SidebarTrigger className="size-9 p-2 text-muted-foreground hover:text-amber-500 hover:bg-amber-500/10 transition-colors rounded-lg shrink-0" />
                        <Separator orientation="vertical" className="h-6 bg-amber-500/20 shrink-0" />
                        {title && (
                            <div className="flex flex-col justify-center leading-tight">
                                <TitleTag className="text-sm font-semibold tracking-tight gradient-text">
                                    {title}
                                </TitleTag>
                                {description && <p className="text-[10px] text-muted-foreground">{description}</p>}
                            </div>
                        )}

                        <div className="ml-auto flex items-center gap-2">
                            {headerEnd}
                            {themeKey && <ThemeSwitch themeKey={themeKey} />}
                            {status ?? (
                                <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                                    <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                    <span className="first-letter:uppercase">{statusLabel}</span>
                                </div>
                            )}
                        </div>
                    </header>

                    {/* SidebarInset is the page's one main landmark; the content area is a plain box in it. */}
                    <div className={cn("flex-1", mainClassName ?? "p-6")}>{children}</div>
                </SidebarInset>
            </SidebarProvider>
        </ThemeProvider>
    );
}
