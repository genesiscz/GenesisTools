import AppKit
import Combine
import SwiftUI

// GenesisTools --hub [--mode sessions|worktrees|prs] [--session <provider:id or id prefix>|::procs] [--pr <n>]
//                    [--tab transcript|changes|files|decisions] [--no-activate] [--snapshot <png>] [--snapshot-tree]
//                    [--bench <json>] [--panes transcript,changes,…] [--width <pt>] [--glass on|off]
//                    [--file <repo-relative path>] [--height <pt>] [--style split|unified]
//                    [--worktree <path>|cleanup|cleanup-blocked] [--set <key>=true|false]
//                    [--panel-find <scope>:<text>] [--panel-find-next <n>] (Hub/HubPanelFind.swift)
//                    [--timeline-open <event id>] [--timeline-action <action id>] (Hub/HubTimeline.swift)
//                    [--session-search [text]] [--digest] (Hub/HubDaily.swift) [--prompts] [--handoff]
//                    [--decision <id>|--question <id>] (the Inbox at that card, Hub/HubInbox.swift)
//                    [--commit <sha> with --pr <ref> (that commit in the PR) or --repo <path|owner/repo>]
//                    (Hub/HubCommitLink.swift)
// (`tools hub` builds the app when needed and runs this; a second launch goes to the running hub.)
// `--snapshot` and `--bench` run off screen on a scratch copy of the hub's settings (HubDefaults).
// The session view shows its panes SIDE BY SIDE, and the scratch copy starts from the live hub's open panes. `--tab`
// only picks the focused pane and adds it to them: with transcript, changes and files open, `--tab changes` and
// `--tab files` draw the same three panes, so a before/after pair taken with `--tab` showed identical afters for both.
// One pane alone needs `--panes <name>`: `--session <id> --panes files --snapshot files.png`; two side by side need
// `--panes transcript,changes`. A `--snapshot` waits for the overlays it opens (`--digest`, `--prompts`, `--handoff`,
// `--rules`) to load, at most 20 s, and then prints `hub snapshot: still loading: <part>` (Hub/HubSnapshotLoads.swift).
//
// Every agent session in one window: live and recent sessions on the left (with the account each
// one is pinned to), one session on the right with its transcript, the changes in its folder
// (the review window, "Send to agent" aimed at this session) and its open decisions.

/// The `--hub` arguments. A launch while a hub runs hands the same list to that hub
/// (Hub/HubSingleInstance.swift), so both paths parse it here.
struct HubRequest {
    var snapshotPath: String?
    /// With `--snapshot`: also write <shot>.tree.json for `tools control compare-tree` (`--snapshot-tree`). Opt-in,
    /// because walking the accessibility tree costs about 0.7 ms per element (700 ms on a 1,050-element digest).
    var snapshotTree = false
    var benchPath: String?
    var session: String?
    /// With `--session`: this sub-agent, teammate or worker of it opens in the Agents mode (`--agent <id|name>`).
    var agent: String?
    var pr: HubPRRef?
    /// With `--pr`: this repo-relative file opens in that PR's review (`--reveal <path>`, the browser
    /// extension's "Open in GenesisTools" on a diff file).
    var reveal: String?
    /// `--commit <sha>` (7 to 40 hex characters, a prefix of the full sha): with `--pr`, that commit is
    /// selected in the PR's review; without it, with `--repo`, it opens in the Worktrees mode's diff.
    var commit: String?
    /// With `--commit` and no `--pr`: the commit's project, a checkout path or its forge path
    /// (`owner/repo`, `group/sub/app`), `--repo`.
    var repo: String?
    var tab: HubTab?
    var mode: HubMode?
    var panes: [HubTab]?
    var width: CGFloat?
    var height: CGFloat?
    /// A snapshot shows the diff split or unified (`--style`), whatever the live window uses.
    var style: DiffViewOptions.Style?
    var glass: Bool?
    /// A snapshot opens this file of the diff (repo-relative path) before it captures.
    var file: String?
    /// The session list's filter (which also searches history), `--filter <text>`.
    var filter: String?
    /// Opens the command palette with this text, `--palette <text>`.
    var palette: String?
    /// Opens find in files with this query, `--find <text>`.
    var find: String?
    /// Opens the session's transcript with this search applied (whole session), `--transcript-query`.
    var transcriptQuery: String?
    /// Opens the transcript search over every session with this text (`--session-search [text]`) and
    /// the Today digest (`--digest`), Hub/HubDaily.swift.
    var sessionSearch: String?
    var digest = false
    /// Opens the notification rules panel (`--rules`, Hub/HubRules.swift).
    var rules = false
    /// Opens the ⌘⇧P prompt picker (`--prompts`, Hub/HubPrompts.swift) and the handoff composer for
    /// the `--session` session (`--handoff`, Hub/HubHandoffComposer.swift).
    var prompts = false
    var handoff = false
    var widgetDestination: String?
    var widgetContext: String?
    var widgetCwd: String?
    var widgetProvider: String?
    /// Selects this worktree path in the Worktrees mode, or the cleanup panel (`--worktree cleanup`).
    var worktree: String?
    /// --work <ref> opens one task or handoff in Work.
    var workItem: String?
    /// --work-project <name> opens the named project's Items pane.
    var workProject: String?
    /// Inbox mode: opens the resume dialog (`--inbox-resume <id>`) or the session info popover
    /// (`--inbox-info <id>`) for this session (id or prefix) once the list has loaded; for snapshots.
    var inboxResume: String?
    var inboxInfo: String?
    /// Inbox mode: selects and scrolls to this card, a decision or todo (`--decision d_3_<session>`) or
    /// a pending form (`--question ask_…`). A question banner's click sends it (src/question/lib/hub-link.ts).
    var inboxItem: String?
    /// Activity: runs this row's action once the feed holds it (`--timeline-open <event id>`, with
    /// `--timeline-action diff` for a review comment's "Open in the diff"), else the row's click.
    var timelineOpen: String?
    var timelineAction: String?
    /// Usage mode: opens this section (`--usage-section spend`) or one session's analysis (`--usage-session <id>`,
    /// Usage/HubUsageModel.swift).
    var usageSection: String?
    var usageSession: String?
    /// The harness of `--usage-session` when known (`--usage-harness codex`).
    var usageHarness: String?
    /// Usage mode: shows these accounts' lanes (`--usage-account <id or name>`, repeatable).
    var usageAccounts: [String] = []
    /// Usage mode: shows every account, dropping a selection an earlier link or click made (`--usage-all-accounts`,
    /// the widget's alert that names no account). A bare `--usage-section` keeps the selection: a saved place uses it.
    var usageAllAccounts = false
    /// Usage mode: the Tools section filtered to one tool (`--usage-tool clips`, the link of a notification).
    var usageTool: String?

    /// The request names a Usage place: a section, a session, accounts, or every account.
    var opensUsage: Bool { usageSection != nil || usageSession != nil || !usageAccounts.isEmpty || usageAllAccounts || usageTool != nil }
    /// `--set <key>=<true|false>`: a setting of the scratch copy a scripted run starts from (the PR
    /// threads list open: `--set review.prThreads.open=true`). Never written to the live settings.
    var settings: [String: Bool] = [:]
    /// `--set <key>=<text>` for any other value (`--set hub.timeline.range=last30`).
    var textSettings: [String: String] = [:]
    /// `--menu "<Menu>/<Item>"`: runs that menu bar item once the hub has settled, as a click would
    /// (`--menu "Go/Pull Request…"` opens the palette with "pr " typed). Verifies the menu in a snapshot.
    var menu: String?
    var activate = true
    /// Who asked for the place, for the history (`--actor user|agent|link`; a request without it counts as a link),
    /// why (`--note`), the agent's session (`--from`) and the entry `tools hub nav open` stored (`--nav`).
    var actor: String?
    var note: String?
    var from: String?
    var nav: String?

    /// What the request named that the hub cannot open (an unknown mode or tab, a file with no PR), said in the
    /// header instead of dropped without a word.
    var problems: [String] = []

    /// The file `--reveal` names, in the PR `--pr` names.
    var prReveal: PRReveal? {
        guard let pr, let reveal, !reveal.isEmpty else { return nil }
        return PRReveal(ref: pr, path: reveal, threadID: nil)
    }

    /// The mode a first launch opens in: `--mode`, else the mode of the place the request names. A `--worktree` alone
    /// opened the Sessions mode, while a running hub took the same request to Worktrees (`navigate`).
    var launchMode: HubMode {
        if let mode { return mode }
        if agent != nil { return .agents }
        if opensUsage { return .usage }
        if pr != nil { return .prs }
        if commit != nil || worktree != nil { return .worktrees }
        return inboxItem != nil ? .inbox : .sessions
    }

    /// Off screen, never active, on scratch settings.
    var isScripted: Bool { snapshotPath != nil || benchPath != nil }

    /// The overlay loads a `--snapshot` waits for before it captures (Hub/HubSnapshotLoads.swift): each overlay the
    /// request opens must finish its first load, so the shot shows the day's reading and not "Reading the day…".
    var snapshotLoads: Set<String> {
        var parts: Set<String> = []
        if digest { parts.insert("digest") }
        if prompts { parts.insert("prompts") }
        if handoff { parts.insert("handoff") }
        if rules { parts.insert("rules") }
        if mode == .usage || opensUsage { parts.insert("usage") }
        return parts
    }

    init(_ args: [String]) {
        var index = 0
        while index < args.count {
            let value = index + 1 < args.count ? args[index + 1] : nil
            switch args[index] {
            case "--snapshot": snapshotPath = value; index += 1
            case "--snapshot-tree": snapshotTree = true
            case "--bench": benchPath = value; index += 1
            case "--session": session = value; index += 1
            case "--agent": agent = value; index += 1
            case "--pr": pr = value.flatMap(HubPRRef.init); index += 1
            case "--reveal": reveal = value; index += 1
            case "--commit": commit = value; index += 1
            case "--repo": repo = value; index += 1
            case "--tab":
                tab = value.flatMap(HubTab.init(rawValue:))
                if tab == nil, let value {
                    problems.append("tab=\(value) is no hub tab (\(HubTab.allCases.map(\.rawValue).joined(separator: ", ")))")
                }
                index += 1
            case "--mode":
                mode = value.flatMap(HubMode.init(rawValue:))
                if mode == nil, let value {
                    problems.append("mode=\(value) is no hub mode (\(HubMode.allCases.map(\.rawValue).joined(separator: ", ")))")
                }
                index += 1
            case "--panes":
                let list = (value ?? "").split(separator: ",").compactMap { HubTab(rawValue: String($0)) }
                panes = list.isEmpty ? nil : list
                index += 1
            case "--width": width = value.flatMap(Double.init).map { CGFloat($0) }; index += 1
            case "--file": file = value; index += 1
            case "--height": height = value.flatMap(Double.init).map { CGFloat($0) }; index += 1
            case "--style": style = value.flatMap(DiffViewOptions.Style.init(rawValue:)); index += 1
            case "--glass": glass = value.map { $0 == "on" || $0 == "1" || $0 == "true" }; index += 1
            case "--filter": filter = value; index += 1
            case "--palette":
                palette = Self.optionalText(value) ?? ""
                index += Self.optionalText(value) == nil ? 0 : 1
            case "--find":
                find = Self.optionalText(value) ?? ""
                index += Self.optionalText(value) == nil ? 0 : 1
            case "--transcript-query": transcriptQuery = value; index += 1
            case "--session-search":
                sessionSearch = Self.optionalText(value) ?? ""
                index += Self.optionalText(value) == nil ? 0 : 1
            case "--digest": digest = true
            case "--rules": rules = true
            case "--prompts": prompts = true
            case "--handoff": handoff = true
            case "--widget-destination": widgetDestination = value; index += 1
            case "--widget-context": widgetContext = value; index += 1
            case "--widget-cwd": widgetCwd = value; index += 1
            case "--widget-provider": widgetProvider = value; index += 1
            case "--worktree": worktree = value; index += 1
            case "--work-project":
                mode = .work
                workProject = Self.optionalText(value)
                if workProject?.isEmpty != false { workProject = nil; problems.append("--work-project needs a project") }
                index += 1
            case "--work":
                mode = .work
                workItem = Self.optionalText(value)
                if workItem?.isEmpty != false { workItem = nil; problems.append("--work needs an item id") }
                index += 1
            case "--inbox-resume": inboxResume = value; index += 1
            case "--inbox-info": inboxInfo = value; index += 1
            case "--decision", "--question": inboxItem = value; index += 1
            case "--timeline-open": timelineOpen = value; index += 1
            case "--timeline-action": timelineAction = value; index += 1
            case "--usage-section":
                usageSection = value
                if let value, HubUsageSection(rawValue: value) == nil {
                    problems.append("usage-section=\(value) is no usage section (\(HubUsageSection.allCases.map(\.rawValue).joined(separator: ", ")))")
                }
                index += 1
            case "--usage-session": usageSession = value; index += 1
            case "--usage-tool": usageTool = value; index += 1
            case "--usage-harness": usageHarness = value; index += 1
            case "--usage-account":
                if let value { usageAccounts.append(value) }
                index += 1
            case "--usage-all-accounts": usageAllAccounts = true
            case "--set":
                let pair = (value ?? "").split(separator: "=", maxSplits: 1).map(String.init)
                if pair.count == 2 {
                    if ["true", "false", "1", "0"].contains(pair[1]) {
                        settings[pair[0]] = pair[1] == "true" || pair[1] == "1"
                    } else {
                        textSettings[pair[0]] = pair[1]
                    }
                }
                index += 1
            case "--menu": menu = value; index += 1
            case "--actor": actor = value; index += 1
            case "--note": note = value; index += 1
            case "--from": from = value; index += 1
            case "--nav": nav = value; index += 1
            case "--no-activate": activate = false
            default: break
            }
            index += 1
        }
        if reveal != nil, pr == nil {
            problems.append("reveal=\(reveal ?? "") opens a file in a PR's review: the link names no PR (pr=)")
        }
    }

    /// The text of `--palette [text]` and `--find [text]`: the next argument unless it is another
    /// flag, so `--palette --snapshot x.png` keeps its snapshot path.
    private static func optionalText(_ value: String?) -> String? {
        guard let value, !value.hasPrefix("--") else { return nil }
        return value
    }

    /// The flags a link may carry (Host/HubLink.swift).
    static var linkKeys: Set<String> { HubLink.linkKeys }

    /// `genesis-tools://hub?…` as `--hub` arguments (Host/HubLink.swift).
    static func arguments(fromLink raw: String) -> [String]? {
        HubLink.arguments(fromLink: raw)
    }
}

package func runHub(_ args: [String]) -> Never {
    PerfLog.phase("hub.launch")
    // A relaunch's place is the one the person left, not a link's.
    let resuming = args.contains(HubPlace.resumeFlag)
    // `--resume` (a rebuild's relaunch) opens the place the hub last showed (Hub/HubPlace.swift).
    let args = HubPlace.expand(args)
    let request = HubRequest(args)
    let snapshotPath = request.snapshotPath
    let wantedSession = request.session
    let wantedPR = request.pr
    let tab = request.tab ?? .transcript
    // `--pr` alone means the PRs mode, as it does for a request handed to a running hub (`apply`).
    let mode = request.launchMode
    let activate = request.activate
    if !request.isScripted, !HubSingleInstance.claim() {
        exit(HubSingleInstance.forwardToRunningHub(args) ? 0 : 1)
    }
    if request.isScripted {
        // Its stall lines say so (`run=snapshot pid=…`), and it spawns no `sample` (GenesisKit PerfContext).
        PerfContext.run = request.benchPath != nil ? "bench" : "snapshot"
        HubDefaults.isolate()
        // An embedded review re-anchors and saves comments; a scripted run must not touch the user's file.
        ReviewCommentStore.readOnly = true
        if let glass = request.glass { HubDefaults.store.set(glass, forKey: HubPreferences.Key.glass) }
        for (key, value) in request.settings { HubDefaults.store.set(value, forKey: key) }
        for (key, value) in request.textSettings { HubDefaults.store.set(value, forKey: key) }
    }

    let app = NSApplication.shared
    // A snapshot run must never become the active app: it would take the keystrokes of whoever is
    // typing (their words ended up in the hub's search field, 2026-09-24). A `--no-activate` launch may not become
    // active until it has launched (Hub/HubLaunchGate.swift).
    let launchGate = MainActor.assumeIsolated { HubLaunchGate(scripted: request.isScripted, activates: activate) }
    let delegate = HubAppDelegate()
    delegate.launchGate = launchGate
    app.delegate = delegate
    installBrowserURLForwarder()
    if !request.isScripted {
        installNotificationClicksForWindowFace()
        MainActor.assumeIsolated { WindowCycle.install() }
    }

    let model = HubModel(wantedSession: wantedSession, tab: tab)
    MainActor.assumeIsolated {
        AppMainMenu.install(hub: model)
    }
    model.initialMode = mode
    if !request.isScripted {
        // Who asked for the launch's place: the first time the hub shows it, the history entry carries it.
        model.pendingNav = resuming ? nil : HubNavRequest(request)
        MainActor.assumeIsolated { model.connectNavLog() }
    }
    if let panes = request.panes { model.panes = panes }
    if let worktree = request.worktree {
        model.selectedWorktree = WorktreeCleanup.selection(for: worktree)
    }
    model.applyOverlays(request)
    MainActor.assumeIsolated {
        if let agent = request.agent {
            model.agents.request(parent: request.session, child: agent)
        } else if mode == .agents, let session = request.session {
            // `--mode agents --session <p>` opens that session's Main row.
            model.agents.request(parent: session, child: AgentTree.mainChild)
        }
        if let wantedPR {
            model.prs.request(wantedPR, reveal: request.prReveal, commit: request.commit)
        } else if let commit = request.commit {
            model.openCommitLink(commit, repo: request.repo)
        }
        // The Inbox count in the mode switch; the Inbox mode itself loads when it opens.
        if !request.isScripted && mode != .inbox {
            model.inbox.load()
        }
    }
    let window = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 1440, height: 900),
        styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
        backing: .buffered,
        defer: false
    )
    // The window is named after the mode it shows (the Window menu, Mission Control); the root view follows a switch.
    window.title = mode.title
    // Hub UX wave 2 (`--sketch transcript=a`): the window's centred title pushes every title bar row into the right
    // half of the window; the option's subject header needs the row from the sidebar's edge
    // (Sketches/TranscriptSketchHubA.swift), so the title is not drawn. The window keeps its name for the system.
    MainActor.assumeIsolated {
        if HubLayout.option("transcript") == "a" { window.titleVisibility = .hidden }
    }
    window.titlebarAppearsTransparent = true
    window.appearance = NSAppearance(named: .darkAqua)
    window.backgroundColor = ReviewPalette.background
    // The title bar strip zooms on a double-click and drags the window (WindowTitlebar.swift).
    window.contentView = HubGlass.makeContentView(root: HubRootView(model: model).defaultAppStorage(HubDefaults.store).titlebarZone())
    window.center()
    if request.isScripted {
        // Start from the live hub's size, but never write a scripted resize back into it.
        window.setFrameUsingName("GenesisToolsHub")
        if request.width != nil || request.height != nil {
            var frame = window.frame
            frame.size.width = request.width ?? frame.width
            frame.size.height = request.height ?? frame.height
            window.setFrame(frame, display: false)
        }
    } else {
        window.setFrameAutosaveName("GenesisToolsHub")
    }
    delegate.window = window
    MainActor.assumeIsolated {
        HubGlass.apply(to: window, enabled: HubLook.current.seeThrough)
        HubLiveResize.shared.watch(window)
    }

    if let benchPath = request.benchPath {
        model.onSettled = {
            // The Changes pane's web diff renders after the transcript settles.
            DispatchQueue.main.asyncAfter(deadline: .now() + 3) {
                MainActor.assumeIsolated { HubBench.run(window: window, model: model, output: benchPath) }
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 240) {
            FileHandle.standardError.write(Data("hub bench: did not finish within 240 s, writing a partial report\n".utf8))
            if !MainActor.assumeIsolated({ HubBench.finishEarly() }) { exit(1) }
        }
        window.orderInForSnapshot()
    } else if let snapshotPath {
        model.onSettled = {
            MainActor.assumeIsolated {
                // PRs mode shows the PR's own review, not the selected session's.
                let review: @MainActor () -> ReviewModel? = { model.mainReview }
                HubSnapshotFocus.whenReady(review: review, file: request.file, style: request.style, showsDiff: { model.snapshotShowsDiff }) {
                    DispatchQueue.main.asyncAfter(deadline: .now() + HubSnapshotLoads.pause) {
                        MainActor.assumeIsolated {
                            // An overlay that loads after it appears (the digest's day reading) is waited for on its
                            // own load signal, with a deadline (Hub/HubSnapshotLoads.swift).
                            HubSnapshotLoads.afterLoads(request.snapshotLoads) {
                                let web = (review()?.renderer as? PierreWebDiffRenderer)?.webView
                                let showsDiff = model.mode == .prs || model.panes.contains(.changes)
                                // A modal panel covers the diff: the web view's own image, drawn last, showed through it.
                                // Every overlay with a load to wait for is such a panel.
                                let covered = !request.snapshotLoads.isEmpty || request.sessionSearch != nil || request.palette != nil || request.find != nil
                                if let rows = HubBench.transcriptRowsLine(in: window) {
                                    PerfLog.mark("hub.snapshot \(rows)")
                                    FileHandle.standardError.write(Data("hub snapshot: \(rows)\n".utf8))
                                }
                                // Where a click on the title bar row lands: the empty strip must reach the zone, no
                                // control may start under the traffic lights or the title, and a mode with a header
                                // has its first row up there with no empty band under it. A modal panel's dim layer
                                // covers the strip on purpose.
                                let titlebar = (covered ? "(a modal panel covers it) " : "")
                                    + HubPerf.measure("snapshot.audit") { WindowTitlebar.audit(window, expectsRow: model.showsTitlebarHeader).line }
                                PerfLog.mark("hub.snapshot titlebar \(titlebar)")
                                FileHandle.standardError.write(Data("hub snapshot: titlebar \(titlebar)\n".utf8))
                                ReviewSnapshot.write(window: window, webView: showsDiff && !covered ? web : nil, to: snapshotPath) {
                                    // The size, scale and build beside the PNG (Host/App/SnapshotGeometry.swift).
                                    SnapshotGeometry.write(png: snapshotPath, face: "hub", backingScale: window.backingScaleFactor,
                                                           points: window.contentView?.bounds.size)
                                    // The view tree for `tools control compare-tree` (Host/App/SnapshotViewTree.swift).
                                    if request.snapshotTree {
                                        SnapshotViewTree.write(png: snapshotPath, face: "hub", window: window)
                                    }
                                    exit(0)
                                }
                            }
                        }
                    }
                }
            }
        }
        // The give-up timer bounds the whole run and counts every phase: the settle, the focus wait, the pause and the
        // configured load wait (GENESIS_HUB_SNAPSHOT_WAIT, up to 50 s), so it never fires before the fallback capture.
        let giveUp = HubSnapshotLoads.giveUp()
        DispatchQueue.main.asyncAfter(deadline: .now() + giveUp) {
            FileHandle.standardError.write(Data("hub snapshot: not settled within \(Int(giveUp)) s\n".utf8))
            exit(1)
        }
        window.orderInForSnapshot()
    } else {
        window.makeKeyAndOrderFront(nil)
        if activate {
            app.activate(ignoringOtherApps: true)
        } else {
            MainActor.assumeIsolated { model.onSettled = launchGate.releaseOnSettle(model.onSettled) }
        }
        // Polls pause while nobody can see the window (Hub/HubVisibility.swift); scripted runs never pause.
        MainActor.assumeIsolated { HubVisibility.shared.watch(window) }
        HubSingleInstance.serve { args in
            let later = HubRequest(args)
            // An agent's place while agents only add to History: the view and the focus stay where they are.
            guard model.apply(later) else { return }
            if let path = later.menu {
                MainActor.assumeIsolated { AppMainMenu.perform(path) }
            }
            if window.isMiniaturized {
                window.deminiaturize(nil)
            }
            window.makeKeyAndOrderFront(nil)
            if later.activate {
                MainActor.assumeIsolated {
                    launchGate.bringForward("a request asked for the hub") { app.activate(ignoringOtherApps: true) }
                }
            }
        }
    }

    MainActor.assumeIsolated {
        HangWatch.start()
        FrameWatch.start()
        HubStallTest.scheduleIfRequested()
        delegate.keymapRegistrations = HubKeymap.registerWindowCommands(model: model, window: window)
        if !request.isScripted {
            HubNavInput.install(window: window, model: model)
            // The menu bar item of the live recordings (`tools meetings record`, control sessions): the hub is the
            // face that runs all day, so it hosts it.
            LiveRecordingsStatusItem.shared.start()
        }
    }
    // `--menu` runs once the hub has settled on its mode and selection, as it does for a request
    // forwarded to a running hub: right after the model was made, File/New Agent Session had no folder
    // and the diff commands no review. Before the snapshot or bench, which run on the same signal.
    if let path = request.menu {
        let settled = model.onSettled
        var performed = false
        model.onSettled = {
            if !performed {
                performed = true
                MainActor.assumeIsolated { AppMainMenu.perform(path) }
            }
            settled?()
        }
    }
    model.loadSessions()
    MainActor.assumeIsolated { model.startSessionRefresh() }
    // The hub is a live monitor: transcripts stream in while it sits behind other windows. App Nap
    // throttled the whole process there (main-queue work ran 0.5–1 s late and even a dedicated
    // userInteractive sampler thread woke only at the end of each "stall"). Only this face opts out.
    let liveWindow = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep], reason: "GenesisTools hub: live session monitor")
    app.run()
    ProcessInfo.processInfo.endActivity(liveWindow)
    exit(0)
}

private final class HubAppDelegate: NSObject, NSApplicationDelegate {
    weak var window: NSWindow?
    /// Holds a `--no-activate` launch back from becoming active (Hub/HubLaunchGate.swift).
    var launchGate: HubLaunchGate?
    /// The hub window's key handlers. Held here so they last as long as the app does.
    var keymapRegistrations: [KeymapRegistration] = []

    /// A local `.html` file Launch Services handed to this running face (LocalFileHandoff).
    func application(_ application: NSApplication, open urls: [URL]) {
        LocalFileHandoff.deliver(urls)
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }

    /// A click on the Dock tile (or the app in the switcher with no window up) brings the hub back
    /// (Sources/App/AppDock.swift).
    @MainActor
    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        launchGate?.release("a Dock click")
        return AppDock.reopenHub(window)
    }

    @MainActor
    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        AppDock.menu(hubWindow: window)
    }
}

/// A note in a hub pane's header and its tone, stored together by the code that knows whether it failed: the headers
/// used to guess a failure from words ("failed", "cmux:"), and a note without such a word showed a failure in green.
struct HubNotice: Equatable {
    let text: String
    let tone: NoticePill.Tone
    /// An error's report, for the notice's Details (the failure window, Report a bug): the one passed, or one made
    /// from the words.
    let report: FailureReport?

    init(_ text: String, _ tone: NoticePill.Tone, report: FailureReport? = nil) {
        self.text = text
        self.tone = tone
        if let report {
            self.report = report
        } else if tone == .error {
            var made = FailureReport.unexpected(text, outcome: "A hub action failed", action: "Use the hub", area: "hub", app: .launch)
            made.headline = FailureLog.sentence(text) ?? text
            self.report = made
        } else {
            self.report = nil
        }
    }

    /// "Details" under an error note.
    @MainActor
    var fixes: [NoticeFix] { report.map { [NoticeFix.details($0)] } ?? [] }

    @MainActor
    var stacked: StackedNotice {
        StackedNotice(text: text, tone: tone, actions: fixes.map { .init(fix: $0) })
    }

    /// A note set as plain text (`model.notice = "…"`) by a pane not moved to `post(_:_:)` yet: the words the
    /// headers read before, in one place. Goes away with the last `String` setter.
    init(guessing text: String) {
        let failed = text.hasPrefix("cmux:") || text.hasPrefix("Could not") || text.contains("failed") || text.contains("not in")
        self.init(text, failed ? .error : .success)
    }
}

/// What the left column lists: agent sessions, the worktrees (branches) they worked in, PRs, the
/// sessions waiting for an answer (Hub/HubInbox.swift), or today's activity (Hub/HubTimeline.swift).
enum HubMode: String, CaseIterable {
    case sessions, worktrees, prs, inbox, timeline, agents, usage, work, ask

    var title: String {
        switch self {
        case .usage: return "Usage"
        case .work: return "Work"
        case .ask: return "Ask"
        case .sessions: return "Sessions"
        case .worktrees: return "Worktrees"
        case .prs: return "PRs"
        case .inbox: return "Inbox"
        case .timeline: return "Activity"
        case .agents: return "Agents"
        }
    }

    /// The mode switch's tooltip for one segment; `waiting` is the Inbox's count of answers due.
    func tooltip(waiting: Int) -> String {
        switch self {
        case .sessions: return "Sessions: every agent session of the last days, with its transcript, changes and files"
        case .worktrees: return "Worktrees: the branches the sessions work in, with their diffs"
        case .prs: return "PRs and MRs of those projects, with their diffs, threads and checks"
        case .inbox: return waiting > 0 ? "Inbox: sessions waiting for your answer (\(waiting))" : "Inbox: sessions waiting for your answer (none right now)"
        case .timeline: return "Activity: sessions, commits, pushes, PR events, review comments, decisions and CI results across your projects, by day"
        case .agents: return "Agents: every session's sub-agents, teammates and codex or grok workers, live, each with its whole transcript"
        case .usage: return "Usage: every AI account's limits, burn and forecast, spend over time, who ate the bar, plans and workers"
        case .work: return "Work: each project's handoffs and their tasks, the spotted items, the reopened ones and who hears about them"
        case .ask: return "Ask: one question over your notes, work items, sessions, meetings, mail and Teams"
        }
    }

    /// The mode switch's icon, when the sidebar is too narrow for the titles, and the folded sidebar's rail.
    var symbol: String {
        switch self {
        case .sessions: return "text.bubble"
        case .worktrees: return "arrow.triangle.branch"
        case .prs: return "arrow.triangle.pull"
        case .inbox: return "tray"
        case .timeline: return "clock"
        case .agents: return "person.2"
        case .usage: return "chart.bar.xaxis"
        case .work: return "checklist"
        case .ask: return "questionmark.bubble"
        }
    }
}

enum HubTab: String, CaseIterable {
    case transcript, changes, files, decisions

    var title: String {
        switch self {
        case .transcript: return "Transcript"
        case .changes: return "Changes"
        case .files: return "Files"
        case .decisions: return "Decisions"
        }
    }

    /// Narrower than this, a pane's own content clips (the transcript list, the diff with its file list).
    var minPaneWidth: CGFloat {
        switch self {
        // The session screen's own column minimum: at 420 its search and filter rows overflowed
        // and were cut off at both edges.
        case .transcript: return 460
        case .changes: return 440
        case .files: return 220
        case .decisions: return 320
        }
    }

    /// The Files list stops growing: three short names took a third of a 1028 pt window, and the diff beside
    /// it cut its lines at about 530 pt (H18). The other panes take the rest.
    var maxPaneWidth: CGFloat {
        self == .files ? 380 : .infinity
    }

    var idealPaneWidth: CGFloat {
        switch self {
        case .transcript: return 640
        case .changes: return 700
        case .files: return 300
        case .decisions: return 440
        }
    }

    var symbol: String {
        switch self {
        case .transcript: return "text.bubble"
        case .changes: return "plusminus"
        case .files: return "doc.text"
        case .decisions: return "checklist"
        }
    }
}

// MARK: - Model

/// Observation (`@Observable`): a view re-runs only for the properties it read. As an `ObservableObject` every one of
/// its 35 published writes re-ran the root, every list and the review column (4 to 6 times per mode switch, probe sweep
/// 2026-10-29), because `@ObservedObject` re-renders on any publish.
@Observable
final class HubModel {
    static let recentHours = 72
    static let pageSize = 80

    var sessions: [HubSession] = [] {
        didSet {
            worktreeSessions = nil
            sessionSearchText = Dictionary(sessions.map { ($0.id, Self.searchText($0)) }, uniquingKeysWith: { first, _ in first })
        }
    }
    private var sessionSearchText: [String: String] = [:]
    var loadingSessions = false
    /// The list on screen is the last run's, from disk, and the fresh one is loading (Hub/HubSWR.swift).
    private(set) var showingCachedSessions = false
    /// Sessions the last refresh added or moved; their rows flash once.
    private(set) var changedSessions = Set<String>()
    var error: String?
    /// The last session list read that failed: the pane's placeholder while no list is on screen, a strip over the
    /// list while an older one stays (a failed minute refresh used to only log and keep the stale rows).
    var sessionsFailure: FailureReport?
    /// The sidebar's filter text, which every mode's list applies.
    var filter = "" {
        didSet {
            if filter != oldValue {
                MainActor.assumeIsolated { HubMainBusy.measure("filter.\(mode.rawValue)") }
            }
        }
    }
    var selectedID: String?
    /// The pane that was asked for last (`--tab`, "Open diff"); it is always among `panes`.
    var tab: HubTab {
        didSet {
            if !panes.contains(tab) {
                panes = tabOrder.filter { panes.contains($0) || $0 == tab }
            }
        }
    }
    /// The panes shown side by side (transcript, changes, decisions), saved between launches.
    var panes: [HubTab] = (HubDefaults.store.stringArray(forKey: "hub.panes") ?? ["transcript"]).compactMap(HubTab.init(rawValue:)) {
        didSet {
            HubDefaults.store.set(panes.map(\.rawValue), forKey: "hub.panes")
            // The header's totals chip shows once the transcript pane closes; `select` skipped its list.
            if !panes.contains(.transcript), transcript.isEmpty, !loadingTranscript, selected != nil {
                loadTranscript(older: false)
            }
        }
    }
    /// Display order of the pane-toggle buttons; drag one onto another to reorder (`paneToggles`
    /// in `SessionDetailView`). Independent of `HubTab.allCases`' declaration order once the
    /// user has dragged anything. A case added after someone already saved an order (`.files`,
    /// here) is appended rather than dropped.
    var tabOrder: [HubTab] = {
        let saved = (HubDefaults.store.stringArray(forKey: "hub.tabOrder") ?? []).compactMap(HubTab.init(rawValue:))
        return saved + HubTab.allCases.filter { !saved.contains($0) }
    }() {
        didSet { HubDefaults.store.set(tabOrder.map(\.rawValue), forKey: "hub.tabOrder") }
    }

    /// A pane button dropped on another: the two trade places, and the open panes follow the order.
    func swapTabs(_ dragged: HubTab, _ target: HubTab) {
        guard dragged != target, let from = tabOrder.firstIndex(of: dragged), let to = tabOrder.firstIndex(of: target) else { return }
        tabOrder.swapAt(from, to)
    }

    /// Show or hide a pane; at least one stays. `only` shows just this one (option-click).
    func togglePane(_ pane: HubTab, only: Bool = false) {
        if only {
            panes = [pane]
        } else if panes.contains(pane) {
            if panes.count > 1 {
                panes.removeAll { $0 == pane }
            }
        } else {
            panes = tabOrder.filter { panes.contains($0) || $0 == pane }
        }
        if !panes.contains(tab), let first = panes.first {
            tab = first
        } else if panes.contains(pane) {
            tab = pane
        }
    }
    var transcript: [TranscriptItem] = []
    var transcriptLimit = HubModel.pageSize
    var transcriptTruncated = false
    var transcriptTotals: String?
    var transcriptEnded: String?
    var loadingTranscript = false
    var transcriptError: String?
    var expandedTools: Set<String> = []
    var decisions: [InboxItem] = []
    /// `tools question inbox --session` is running for the selected session (Hub/HubDecisionsSource.swift).
    var loadingDecisions = false
    /// Bumped per decisions load: only the newest one may publish (Hub/HubDecisionsSource.swift).
    var decisionsRequest = 0
    /// The newest decisions load failed: the pane shows it with Try again instead of "no decisions".
    var decisionsFailure: FailureReport?
    var review: ReviewModel? {
        // A worktree or a timeline commit that replaces the session's review makes the next click on that
        // session set it up again, or the Changes pane kept the worktree's or the commit's diff.
        didSet {
            if review !== sessionReview {
                selectedSetUp = nil
            }
        }
    }
    /// The review `select` built for the selected session.
    private weak var sessionReview: ReviewModel?
    var mode = HubMode.sessions
    var worktrees: [HubWorktree] = [] {
        didSet { worktreeSessions = nil }
    }
    /// Sessions per worktree path, built once per change of `sessions` or `worktrees`; rows read it
    /// on every body pass, and the raw match is sessions × worktrees per row.
    private var worktreeSessions: [String: [HubSession]]?
    var loadingWorktrees = false
    var selectedWorktree: String?
    /// Independent action results stay visible across pane and selection changes.
    @ObservationIgnored @MainActor lazy var notices = NoticeStackModel()
    private var latestNotice: HubNotice?
    var headerNotice: HubNotice? {
        get { latestNotice }
        set {
            latestNotice = newValue
            if let newValue { MainActor.assumeIsolated { notices.push(newValue.stacked) } }
        }
    }
    /// The note as plain text, for panes that still set a `String`: it gets the tone the headers used to guess.
    var notice: String? {
        get { headerNotice?.text }
        set { headerNotice = newValue.map(HubNotice.init(guessing:)) }
    }

    /// Shows `text` in the panes' headers with `tone`; any hub file in this module posts through it (Activity included).
    @discardableResult
    func post(_ text: String, _ tone: NoticePill.Tone, report: FailureReport? = nil,
              replacing id: StackedNotice.ID? = nil) -> StackedNotice.ID {
        let notice = HubNotice(text, tone, report: report)
        latestNotice = notice
        return MainActor.assumeIsolated { notices.push(notice.stacked, replacing: id) }
    }

    /// Only the latest commit lookup may navigate, and any later selection invalidates it.
    var commitLinkRequest = UUID()
    /// ⌘⇧F / palette "grep": the find-in-files panel is open with this query ("" = empty field).
    var findQuery: String? {
        didSet {
            if findQuery == nil {
                findRoot = nil
            }
        }
    }
    /// The project folder a palette "<project> grep" named; it replaces `findRoots` until the panel closes.
    var findRoot: String?
    /// `--palette <text>`: the root view opens the palette with this text, then clears it.
    var paletteRequest: String?
    /// `--transcript-query <text>`: the transcript opens with this search applied.
    var transcriptQuery: String?

    /// Folders added in Files for the selected session ("Add folder"), each with its own changes.
    private(set) var extraFolders: [String] = []
    /// The git repository of each added folder that is inside one, keyed by folder.
    private(set) var folderRepos: [String: String] = [:]
    /// Which roots Changes shows (the session's folder and added ones); empty = only the session's.
    private(set) var changesRoots: Set<String> = []

    var onSettled: (() -> Void)?
    var initialMode = HubMode.sessions
    private let wantedSession: String?
    private var transcriptGeneration = 0
    private var sessionsGeneration = 0
    private var didSettleLaunch = false
    private var settlingLaunch = false
    var readSessions: (Int) async throws -> [HubSession] = { try await HubSource.sessions(hours: $0) }
    var readSessionCache: (Int) async -> [HubSession]? = { await HubSessionListCache.read(hours: $0) }
    var writeSessionCache: ([HubSession], Int) -> Void = { HubSessionListCache.write($0, hours: $1) }
    /// The PR of a branch of the checkout at a root, from the forge (`HubCommitLookup.branchPR`); runs off the main thread.
    var findBranchPR: @Sendable (_ root: String, _ branch: String) -> String? = { HubCommitLookup.branchPR(root: $0, branch: $1) }
    var readTranscript: (HubSession, Int) async throws -> TranscriptEnvelope = { try await HubSource.transcript($0, limit: $1) }
    var readDecisions: (String) throws -> SessionDecisionsEnvelope = {
        try JSONDecoder().decode(SessionDecisionsEnvelope.self, from: HubSource.bridge.output(["question", "inbox", "--session", $0, "--json"]))
    }
    /// The session `select` last set up (review, decisions, folders).
    private var selectedSetUp: String?
    private var firstPageObserver: NSObjectProtocol?

    /// PRs mode state (`tools hub pr list/show`). Main-actor: created on the main thread in `runHub`.
    let prs: PRsModel

    /// Back, forward and the History list (Hub/HubNavigation.swift). Taken from the published selection itself, so
    /// every path that changes it (rows, the palette, a handed-over `--session`, "Open", a link) is recorded.
    private(set) var history = HubNavHistory()
    /// The History popover (⌘Y, the clock beside the arrows).
    var historyOpen = false
    /// The commit a link or an Activity row shows in the Worktrees diff: part of that place in the history.
    private(set) var shownCommit: HubShownCommit?
    /// The commit a link selected in a PR's review: part of that PR's place while it stays selected.
    private var prLinkedCommit: (prID: String, commit: String)?
    /// The place an agent or a link asked for, with who and why, until the hub shows it.
    var pendingNav: HubNavRequest?
    /// A `repo=…&commit=…` link's commit as written (one sha or `<from>..<to>`), for the place `showCommit` shows.
    var commitLinkRaw: String?
    /// `tools hub nav`; nil in a scripted run, which never reads or writes the log.
    private var navStore: HubNavStore?
    /// Entries made before the log was read back: written once it is, unless they merged into its last entry.
    private var navUnsaved: [String]?
    private var navLimitWatch: AnyCancellable?
    private var navRecorder: AnyCancellable?
    private var workTitleWatch: AnyCancellable?
    private var navRecordPending = false
    private var navRestoring = false

    /// Inbox mode state (`tools question inbox`), Hub/HubInbox.swift.
    let inbox: HubInboxModel
    /// Today mode state (`tools hub timeline`), Hub/HubTimeline.swift.
    let timeline: HubTimelineModel
    /// Agents mode state (`tools hub agents`), Hub/HubAgents.swift.
    let agents: HubAgentsModel
    /// Usage mode state (`tools ai usage … --json`), Usage/HubUsageModel.swift.
    let usage: HubUsageModel
    /// Work mode state (the `work` area of the actions service), Work/HubWork.swift.
    let work: HubWorkModel
    /// Ask mode state (the `brain` area of the actions service), Hub/HubAsk.swift.
    let ask: HubAskModel

    init(wantedSession: String?, tab: HubTab, workSource: WorkSource? = nil) {
        prs = MainActor.assumeIsolated { PRsModel() }
        inbox = MainActor.assumeIsolated { HubInboxModel() }
        timeline = MainActor.assumeIsolated { HubTimelineModel() }
        agents = MainActor.assumeIsolated { HubAgentsModel() }
        work = MainActor.assumeIsolated { HubWorkModel(source: workSource) }
        ask = MainActor.assumeIsolated { HubAskModel() }
        // A scripted run reads and writes its scratch copy of the settings, and tells no other process.
        usage = MainActor.assumeIsolated {
            HubUsageModel(preferences: HubDefaults.isolated
                ? UsagePreferences(defaults: HubDefaults.store, broadcasts: false, observeExternalChanges: false) : .shared)
        }
        self.wantedSession = wantedSession
        self.tab = tab
        if !panes.contains(tab) {
            panes = HubTab.allCases.filter { panes.contains($0) || $0 == tab }
        }
        MainActor.assumeIsolated {
            startNavRecorder()
            startNavLog()
        }
        // A scripted run with the transcript pane settles on that pane's first page (see `select`).
        firstPageObserver = NotificationCenter.default.addObserver(forName: HubSessionDetailHost.firstPageDone, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated {
                self?.onSettled?()
                self?.onSettled = nil
            }
        }
    }

    // MARK: Back and forward

    @MainActor
    private func startNavRecorder() {
        let changes: [AnyPublisher<Void, Never>] = [
            prs.$selectedID.map { _ in () }.eraseToAnyPublisher(),
            inbox.$selectedID.map { _ in () }.eraseToAnyPublisher(),
            agents.$selectedID.map { _ in () }.eraseToAnyPublisher(),
            work.screen.$itemRef.dropFirst().handleEvents(receiveOutput: { [weak self] next in
                // The publisher still sees the list here. The deferred recorder would only see the open item
                // if the list and its first keyboard selection happened in the same main-queue turn.
                guard let self, next != nil, !self.navRestoring, self.mode == .work,
                      self.work.screen.itemRef == nil, self.work.screen.project != nil,
                      self.work.screen.pane == .items else { return }
                self.recordPlace()
            }).map { _ in () }.eraseToAnyPublisher(),
            work.screen.$project.dropFirst().map { _ in () }.receive(on: DispatchQueue.main).eraseToAnyPublisher(),
        ]
        navRecorder = Publishers.MergeMany(changes).sink { [weak self] in
            self?.placeChanged()
        }
        workTitleWatch = work.screen.$itemDetail.compactMap { $0 }.sink { [weak self] detail in
            guard let self, let ref = self.work.screen.itemRef, let id = self.history.currentID,
                  self.history.entry(id)?.target["work"] == ref else { return }
            self.persistNav(self.history.retitle(id, "Work: \(detail.item.title)"))
        }
        watchOwnPlace()
    }

    /// The model's own part of the place (mode, selection, worktree, shown commit) through Observation: one
    /// callback per change of any of them, re-armed after each (`withObservationTracking` fires once).
    @MainActor
    private func watchOwnPlace() {
        withObservationTracking {
            _ = (mode, selectedID, selectedWorktree, shownCommit)
        } onChange: { [weak self] in
            // Fires on the mutating thread (the main actor) before the change lands, as `@Published` did: the commit
            // link request flips at once, so a lookup started before the change sees itself superseded, and the record
            // is taken on the next turn (`scheduleNavRecord`). Re-armed here, since one registration fires once.
            guard let self else { return }
            MainActor.assumeIsolated {
                self.placeChanged()
                self.watchOwnPlace()
            }
        }
    }

    private func placeChanged() {
        if !settlingLaunch {
            commitLinkRequest = UUID()
        }
        scheduleNavRecord()
    }

    /// Observation and `@Published` both announce a change before it lands, and one click often changes two values
    /// (mode and selection), so the place is taken once, on the next turn of the main queue.
    private func scheduleNavRecord() {
        guard !navRecordPending else { return }
        navRecordPending = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.navRecordPending = false
            MainActor.assumeIsolated { self.recordPlace() }
        }
    }

    /// The History setting's cap, followed at once.
    @MainActor
    private func startNavLog() {
        let preferences = HubDefaults.preferences
        history.setLimit(preferences.navigationLimit)
        navLimitWatch = preferences.$navigationLimit.dropFirst().sink { [weak self] limit in
            self?.history.setLimit(limit)
            self?.persistNavLimit(limit)
        }
    }

    private func persistNavLimit(_ limit: Int) {
        guard let store = navStore else { return }
        HubNavStore.queue.async {
            do { try store.setLimit(limit) }
            catch { PerfLog.mark("hub.nav configure failed: \(error)") }
        }
    }

    /// The log (`tools hub nav`): read back once, off the main thread, and put behind what this window did since it
    /// opened; every later entry is written to it. Only the live hub connects: a scripted run and a test model
    /// neither read nor write the person's log.
    @MainActor
    func connectNavLog() {
        guard navStore == nil, !HubDefaults.isolated else { return }
        let store = HubNavStore(limit: HubDefaults.preferences.navigationLimit)
        navStore = store
        persistNavLimit(history.limit)
        navUnsaved = []
        HubNavStore.queue.async { [weak self] in
            let span = HubPerf.begin("nav.load")
            var older: [NavigationEntry<HubNavTarget>] = []
            do {
                older = try store.load()
                span.end("\(older.count) entries")
            } catch {
                span.end("failed")
                PerfLog.mark("hub.nav load failed: \(error)")
            }
            DispatchQueue.main.async {
                MainActor.assumeIsolated { self?.adoptNavLog(older) }
            }
        }
    }

    @MainActor
    private func adoptNavLog(_ older: [NavigationEntry<HubNavTarget>]) {
        let merged = Set(history.adoptOlder(older))
        let unsaved = navUnsaved ?? []
        navUnsaved = nil
        for id in unsaved where !merged.contains(id) {
            if let entry = history.entry(id) {
                writeNav(entry)
            }
        }
    }

    /// Takes the place on screen into the history: a place with nothing picked is provisional, a place an agent or a
    /// link asked for carries who and why, anything else is the person's.
    @MainActor
    private func recordPlace() {
        let place = navEntry
        HubPlace.record(place, tab: tab)
        guard !navRestoring else { return }
        if let linked = prLinkedCommit, place.mode == .prs, place.selection != linked.prID {
            prLinkedCommit = nil
        }
        guard place.selection != nil || place.workItem != nil else {
            history.visit(navTarget(place), title: navTitle(place), provisional: true)
            return
        }
        if let asked = pendingNav {
            let age = Date().timeIntervalSince(asked.asked)
            if navRequestMatches(asked) {
                pendingNav = nil
                if asked.pr != nil, let commit = asked.commit, place.mode == .prs, let id = place.selection {
                    prLinkedCommit = (id, commit)
                }
                let target = navTarget(place)
                let title = navTitle(target)
                if asked.restoring, let id = asked.id {
                    persistNav(history.retarget(id, to: target, title: title))
                } else {
                    persistNav(history.visit(target, title: title, actor: asked.actor, agentSession: asked.from,
                                             note: asked.note, id: asked.id))
                }
                return
            }
            if age > HubNavRequest.patience {
                pendingNav = nil
                HubPerf.log("nav.request expired: \(asked.title) never showed")
            } else if age < HubNavRequest.settle {
                // The hub's own steps toward the asked place (a mode switch, the old row still selected).
                return
            }
        }
        persistNav(history.visit(navTarget(place), title: navTitle(navTarget(place))))
    }

    /// The place on screen with the commit shown in it.
    @MainActor
    func navTarget(_ place: HubNavEntry) -> HubNavTarget {
        switch place.mode {
        case .prs:
            if let linked = prLinkedCommit, linked.prID == place.selection {
                return HubNavTarget(place: place, commit: linked.commit)
            }
        case .worktrees:
            if let shown = shownCommit, shown.repo == place.selection {
                return HubNavTarget(place: place, commit: shown.commit, repo: shown.repo)
            }
        case .sessions, .inbox, .timeline, .agents, .usage, .work, .ask:
            break
        }
        return HubNavTarget(place: place)
    }

    /// Whether the hub now shows the place a request asked for.
    @MainActor
    func navRequestMatches(_ asked: HubNavRequest) -> Bool {
        if let ref = asked.workItem { return mode == .work && work.screen.itemRef == ref }
        if let project = asked.workProject {
            return mode == .work && work.screen.itemRef == nil && work.screen.project == project && work.screen.pane == .items
        }
        if let pr = asked.pr {
            return mode == .prs && prs.selected.map(pr.matches) == true
        }
        if let commit = asked.commit {
            let from = HubCommitSpan(commit)?.from ?? commit.lowercased()
            return mode == .worktrees && shownCommit.map { $0.commit.lowercased().hasPrefix(from) && selectedWorktree == $0.repo } == true
        }
        if let worktree = asked.worktree {
            // A folder inside a worktree selects that worktree.
            let wanted = WorktreeCleanup.selection(for: worktree)
            return mode == .worktrees && selectedWorktree.map { wanted == $0 || wanted.hasPrefix($0 + "/") } == true
        }
        if asked.agent != nil || asked.mode == .agents, asked.session != nil || asked.agent != nil {
            return mode == .agents && agents.matchesRequest(parent: asked.session, child: asked.agent ?? AgentTree.mainChild)
        }
        if let session = asked.session {
            return mode == .sessions && (selectedID == session || selected?.sessionId.hasPrefix(session) == true)
        }
        if let wanted = asked.mode {
            return mode == wanted && (wanted != .work || work.screen.itemRef == nil)
        }
        return false
    }

    /// Writes a new or changed entry to the log, off the main thread, and one line to app-perf.log.
    @MainActor
    private func persistNav(_ entry: NavigationEntry<HubNavTarget>?) {
        guard let entry else { return }
        HubPerf.log("nav \(entry.actor.rawValue) \(entry.title)\(entry.note.map { " (\($0))" } ?? "")")
        writeNav(entry)
    }

    @MainActor
    private func writeNav(_ entry: NavigationEntry<HubNavTarget>) {
        guard let store = navStore else { return }
        if navUnsaved != nil {
            if navUnsaved?.contains(entry.id) == false { navUnsaved?.append(entry.id) }
            return
        }
        let keep = history.limit
        HubNavStore.queue.async {
            do {
                try store.record(entry, keep: keep)
            } catch {
                PerfLog.mark("hub.nav record failed: \(error)")
            }
        }
    }

    @MainActor
    var navEntry: HubNavEntry {
        switch owner(of: mode) {
        case .sessions: return HubNavEntry(mode: .sessions, selection: selectedID)
        case .worktrees: return HubNavEntry(mode: .worktrees, selection: selectedWorktree)
        case .model(let model):
            if mode == .work, let ref = work.screen.itemRef {
                return HubNavEntry(mode: .work, selection: nil, workItem: ref)
            }
            return HubNavEntry(mode: mode, selection: model.navSelection)
        }
    }

    /// The selection of a mode entry that shows its whole list (Inbox, Today).
    static let wholeList = "*"

    /// Seeds the back stack. A mode switch would load a list; the keymap test does not.
    func replaceHistory(_ history: HubNavHistory) {
        self.history = history
    }

    @MainActor
    func goBack() {
        if let entry = history.goBack() {
            restore(entry, how: "back")
        }
    }

    @MainActor
    func goForward() {
        if let entry = history.goForward() {
            restore(entry, how: "forward")
        }
    }

    /// Any entry of the History list.
    @MainActor
    func hop(to id: String) {
        if let entry = history.hop(to: id) {
            restore(entry, how: "hop")
        }
    }

    /// Shows a place from the history with the same methods the rows use; the changes it makes are not recorded
    /// again. A place an agent named (link keys only) opens as its link would, and its entry takes the form of
    /// the place the hub shows once it is there.
    @MainActor
    private func restore(_ entry: NavigationEntry<HubNavTarget>, how: String) {
        navRestoring = true
        pendingNav = nil
        let target = entry.target
        HubPerf.log("nav.\(how) \(entry.actor.rawValue) \(entry.title)")
        if let place = target.place {
            restorePlace(place, commit: target["commit"], repo: target["repo"])
        } else {
            var asked = HubNavRequest(HubRequest(target.arguments))
            asked?.actor = entry.actor
            asked?.id = entry.id
            asked?.restoring = true
            pendingNav = asked
            navigate(HubRequest(target.arguments))
        }
        // The recorder's turn for these changes is already queued, so it runs first and skips them.
        DispatchQueue.main.async { [weak self] in self?.navRestoring = false }
    }

    @MainActor
    private func restorePlace(_ entry: HubNavEntry, commit: String?, repo: String?) {
        setMode(entry.mode)
        if entry.mode == .work {
            restoreWorkItem(entry.workItem, project: entry.selection)
            return
        }
        guard let id = entry.selection else { return }
        switch entry.mode {
        case .sessions:
            select(id)
        case .worktrees:
            if let worktree = worktrees.first(where: { $0.path == id }) {
                selectWorktree(worktree)
            } else {
                selectedWorktree = id
                shownCommit = nil
            }
            if let commit, let repo {
                // Said at once, so the place on screen is the entry while the commit is looked up again.
                shownCommit = HubShownCommit(repo: id, commit: commit)
                openCommitLink(commit, repo: repo)
            }
        case .prs:
            prLinkedCommit = commit.map { (id, $0) }
            if let pr = prs.prs.first(where: { $0.id == id }) {
                if let commit, let ref = HubPRRef(id) {
                    prs.request(ref, commit: commit)
                } else {
                    if prs.selectedID != pr.id { prs.select(pr) }
                    prs.showWholePR()
                }
            } else {
                prs.showUnavailable(id)
                post(prs.state == "all"
                    ? "That PR is not in the PR list any more."
                    : "That PR is not in the \(prs.state) list any more; pick All to find it.", .warning)
            }
        case .inbox:
            inbox.selectedID = id == Self.wholeList ? nil : id
        case .timeline:
            break
        case .usage:
            if let place = HubUsagePlace(selection: id) {
                if let session = place.session {
                    usage.openSession(session.id, harness: session.harness)
                } else {
                    usage.section = place.section
                }
            }
        case .work:
            if id != Self.wholeList { work.openProject(id) }
        case .ask:
            break
        case .agents:
            if id == Self.wholeList {
                agents.selectedID = nil
            } else if let key = AgentTree.split(id) {
                agents.select(parent: key.parent, child: key.child)
            }
        }
    }

    /// A place's title with the commit shown in it: "PR #563 Fix it · commit 0751d8a971". A commit of a branch the
    /// checkout's row does not name says what holds it: "app feat/x (PR #12) · commit 0751d8a971".
    @MainActor
    func navTitle(_ target: HubNavTarget) -> String {
        guard let place = target.place else { return HubNavRequest(HubRequest(target.arguments))?.title ?? "Hub" }
        var name = navTitle(place)
        guard let commit = target["commit"] else { return name }
        if place.mode == .worktrees, let shown = shownCommit, shown.repo == place.selection, shown.commit == commit,
           let holder = shown.holder {
            name = "\(worktrees.first { $0.path == shown.repo }?.repo ?? (shown.repo as NSString).lastPathComponent) \(holder)"
        }
        return "\(name) · commit \(commit.split(separator: ".").filter { !$0.isEmpty }.map { String($0.prefix(10)) }.joined(separator: ".."))"
    }

    /// Names what holds the shown commit once it is known (a branch's PR arrives from the forge after the place
    /// showed the branch alone): the label, and the title of the place's History entry when it is recorded already.
    /// False when the hub shows something else by now.
    @MainActor
    func nameCommitHolder(_ holder: String, for shown: HubShownCommit) -> Bool {
        guard shownCommit == shown else { return false }
        // A label is no navigation: a newer link's lookup still in flight keeps its turn.
        let request = commitLinkRequest
        shownCommit = HubShownCommit(repo: shown.repo, commit: shown.commit, holder: holder)
        commitLinkRequest = request
        let target = navTarget(navEntry)
        if let id = history.currentID, history.entry(id)?.target == target {
            persistNav(history.retitle(id, navTitle(target)))
        }
        return true
    }

    /// What a history entry shows, for the arrows' tooltips.
    @MainActor
    func navTitle(_ entry: HubNavEntry) -> String {
        if let ref = entry.workItem {
            if work.screen.itemRef == ref, let title = work.screen.itemDetail?.item.title { return "Work: \(title)" }
            return entry.selection.map { "Work item in \($0)" } ?? "Work item"
        }
        guard let id = entry.selection else { return entry.mode.title }
        let name: String
        switch owner(of: entry.mode) {
        case .sessions:
            name = id == AgentProcs.selectionID ? "agent processes"
                : "session " + (sessions.first { $0.id == id }?.displayTitle ?? String(id.suffix(8)))
        case .worktrees:
            name = id == WorktreeCleanup.selectionID ? "worktree cleanup"
                : "worktree " + (worktrees.first { $0.path == id }.map { "\($0.repo) \($0.branch)" } ?? (id as NSString).lastPathComponent)
        case .model(let model):
            name = model.navTitle(selection: id)
        }
        return name.count > 70 ? String(name.prefix(69)) + "…" : name
    }

    var selected: HubSession? {
        sessions.first { $0.id == selectedID } ?? leadOutsideList.flatMap { $0.id == selectedID ? $0 : nil }
    }

    /// The Agents mode's lead session when the Sessions list does not hold it (older than the list's window).
    private var leadOutsideList: HubSession?

    /// The Agents mode's detail: its lead session becomes the selected one, so the Changes, Files and
    /// Decisions panes (and "Open diff") work on it exactly as in Sessions mode.
    func selectLead(_ session: HubSession) {
        // Replaced on every pick, so no stale snapshot of an earlier lead outlives the next one.
        leadOutsideList = sessions.contains(where: { $0.id == session.id }) ? nil : session
        select(session.id)
    }

    var filtered: [HubSession] {
        let needle = filter.trimmed.lowercased()
        guard !needle.isEmpty else { return sessions }
        return sessions.filter { sessionSearchText[$0.id]?.contains(needle) == true }
    }

    static func searchText(_ row: HubSession) -> String {
        [row.displayTitle, row.project ?? "", row.account ?? "", row.host?.kind ?? "", row.provider, row.sessionId, row.cwd]
            .joined(separator: " ").lowercased()
    }

    static func timeGroups(_ rows: [HubSession], now: Date) -> [(title: String, rows: [HubSession], managed: Bool)] {
        var live: [HubSession] = [], today: [HubSession] = [], earlier: [HubSession] = []
        let calendar = Calendar.current
        for row in rows {
            if row.isLive(at: now) { live.append(row) }
            else if calendar.isDate(row.lastActivity ?? .distantPast, inSameDayAs: now) { today.append(row) }
            else { earlier.append(row) }
        }
        return [("Live", live, false), ("Today", today, false), ("Earlier", earlier, false)].filter { !$0.1.isEmpty }
    }

    func setMode(_ next: HubMode) {
        didSettleLaunch = true
        // A switch costs the renders after it: the old mode's views go and the new mode's arrive.
        MainActor.assumeIsolated { HubMainBusy.measure("mode.\(next.rawValue)") }
        let previous = mode
        mode = next
        MainActor.assumeIsolated {
            // The two modes that watch or poll stop when they leave the screen.
            if next != .agents { agents.deactivate() }
            if next != .usage { usage.deactivate() }
            if next != .work { work.deactivate() }
            // No `default`: the compiler names this switch for a new mode, which never opens as Sessions unnoticed.
            switch next {
            case .agents:
                agents.activate()
                // One screen with two sidebars: the session open in Sessions stays open, as its Main row
                // (Martin, 2026-10-01). An agent of that same session that was open stays open.
                if previous == .sessions, let session = selected, session.provider == MonitorSessionRow.claudeProvider,
                   agents.selectedParent?.sessionId != session.sessionId {
                    agents.request(parent: session.sessionId, child: AgentTree.mainChild)
                    if !agents.parents.contains(where: { $0.sessionId == session.sessionId }) {
                        agents.refresh(sessions: [session.sessionId])
                    }
                }
            case .usage:
                usage.activate()
            case .work:
                work.activate(sessions: sessions)
            case .ask:
                break
            case .inbox:
                inbox.loadIfStale()
            case .timeline:
                timeline.loadIfStale()
            case .prs:
                loadPRsIfNeeded()
            case .worktrees:
                loadWorktreesIfNeeded()
            case .sessions:
                break
            }
        }
    }

    /// The first open of Worktrees finds every checkout the sessions worked in; later opens keep the list.
    private func loadWorktreesIfNeeded() {
        if worktrees.isEmpty && !loadingWorktrees {
            loadingWorktrees = true
            let sessions = sessions
            // The worktree a link asked for is discovered with the session folders, whatever its repo.
            let extra = selectedWorktree.flatMap { $0 == WorktreeCleanup.selectionID ? nil : [$0] } ?? []
            DispatchQueue.global(qos: .userInitiated).async {
                let span = HubPerf.begin("worktrees.discover", "\(sessions.count) sessions")
                // The last run's worktrees paint while git answers again (Hub/HubSWR.swift).
                if let cached = WorktreeDiscovery.cached(), !cached.isEmpty {
                    DispatchQueue.main.async { [weak self] in
                        guard let self, self.loadingWorktrees, self.worktrees.isEmpty else { return }
                        HubSWR.painted("worktrees.discover", "\(cached.count) worktrees")
                        self.worktrees = cached
                        self.selectDefaultWorktree(cached)
                    }
                }
                let found = WorktreeDiscovery.discover(sessions: sessions, extra: extra)
                span.end("\(found.count) worktrees")
                WorktreeDiscovery.save(found)
                DispatchQueue.main.async { [weak self] in
                    guard let self else { return }
                    if self.worktrees != found {
                        // The cached page painted first: a scan that changed a few rows slides, a first paint lands at once.
                        withAnimation(Self.worktreesAnimation(from: self.worktrees, to: found)) { self.worktrees = found }
                    }
                    self.loadingWorktrees = false
                    self.selectDefaultWorktree(found)
                    if let wanted = self.selectedWorktree, wanted != WorktreeCleanup.selectionID,
                              !found.contains(where: { $0.path == wanted }) {
                        // Selected while this walk ran (a commit link's checkout): it joins the list on its own.
                        self.addWorktreesIfMissing(wanted, intoEmptyList: true)
                    }
                    self.onSettled?()
                    self.onSettled = nil
                }
            }
        }
    }

    func sessions(for worktree: HubWorktree) -> [HubSession] {
        if worktreeSessions == nil {
            worktreeSessions = HubPerf.measure("worktrees.map", "\(sessions.count) sessions \(worktrees.count) worktrees") {
                WorktreeDiscovery.sessionsByWorktree(sessions, worktrees: worktrees)
            }
        }
        return worktreeSessions?[worktree.path] ?? []
    }

    func sessionCount(for worktree: HubWorktree) -> Int {
        sessions(for: worktree).count
    }

    /// Discovery's default selection is initialization, not a later navigation by the reader.
    func selectDefaultWorktree(_ rows: [HubWorktree]) {
        guard selectedWorktree == nil,
              let busiest = rows.max(by: { sessionCount(for: $0) < sessionCount(for: $1) }) else { return }
        let wasSettling = settlingLaunch
        settlingLaunch = true
        defer { settlingLaunch = wasSettling }
        selectWorktree(busiest)
    }

    /// The review the Worktrees page shows for `worktree`: the one made for it. Matched on `home`, never `repo`:
    /// the first load moves `repo` to the diff layout's root, which spells git's `/private/tmp/…` as `/tmp/…`, so
    /// a worktree under /tmp or /var stayed on "Loading the worktree's changes…" (2026-10-26).
    func review(showing worktree: HubWorktree) -> ReviewModel? {
        review.flatMap { $0.home.path == worktree.path ? $0 : nil }
    }

    func selectWorktree(_ worktree: HubWorktree) {
        selectedWorktree = worktree.path
        shownCommit = nil
        notice = nil
        if review?.home.path != worktree.path {
            let next = ReviewModel(repo: URL(fileURLWithPath: worktree.path), options: DiffViewOptions.remembered(), session: sessions(for: worktree).first?.sessionId)
            next.embedded = true
            next.scope = worktree.isMain ? .uncommitted : .branch
            next.worktreeChosen = true
            review = next
        } else {
            review?.setScope(worktree.isMain ? .uncommitted : .branch)
        }
    }

    /// One commit of the checkout `repo` in the Worktrees mode's diff: Activity's commit rows and a
    /// `--repo` + `--commit` link. The checkout is selected before the mode opens, so a first walk of
    /// the worktrees includes it; a launch that has not settled yet opens the mode when it settles.
    @MainActor
    func showCommit(repo: String, sha: String, title: String, base: String? = nil, link: String? = nil, holder: String? = nil) {
        cancelSessionNavigation()
        commitLinkRequest = UUID()
        selectedWorktree = repo
        shownCommit = HubShownCommit(repo: repo, commit: link ?? String(sha.prefix(12)), holder: holder)
        notice = nil
        if didSettleLaunch || initialMode != .worktrees {
            setMode(.worktrees)
        }
        let next = ReviewModel(repo: URL(fileURLWithPath: repo), options: DiffViewOptions.remembered())
        next.embedded = true
        // A range link's commits: from the parent of its first commit to its last.
        next.setScope(base.map { .range(base: $0, head: sha, label: title) } ?? .commit(sha: sha, title: title))
        review = next
        addWorktreesIfMissing(repo)
    }

    /// A transcript tool row's "Open diff": the Changes tab, scrolled to that file.
    func showChange(path: String, line: Int?) {
        tab = .changes
        guard let review else {
            post("This session's folder is not on this Mac.", .warning)
            return
        }
        // An absolute path finds its file in whichever ticked root holds it.
        review.reveal(path: path)
    }

    func openSession(_ session: HubSession) {
        setMode(.sessions)
        select(session.id)
    }

    func resume(_ session: HubSession) -> String {
        guard let command = AgentLauncher.resumeCommand(for: session) else {
            return "No resume command for \(session.provider)."
        }

        return AgentLauncher.openInTerminal(name: session.displayTitle, cwd: session.cwd, command: command)
            ?? "Resuming \(session.displayTitle) in a new cmux workspace."
    }

    func newSession(in worktree: HubWorktree) -> String {
        AgentLauncher.openInTerminal(name: worktree.branch, cwd: worktree.path, command: ["tools", "claude", "run"])
            ?? "Started a new Claude session in \(worktree.name)."
    }

    @MainActor
    func exportWorktree(_ worktree: HubWorktree) async -> String {
        let files = (review?.files ?? []).map { ["path": $0.path, "status": $0.status.rawValue, "added": $0.additions, "removed": $0.deletions] as [String: Any] }
        let touching = sessions(for: worktree).map {
            ["provider": $0.provider, "title": $0.displayTitle, "account": $0.account ?? "", "last activity": HubFormat.ago($0.lastActivity), "id": $0.sessionId] as [String: Any]
        }
        let payload: [String: Any] = [
            "worktree": ["branch": worktree.branch, "repo": worktree.repo, "path": worktree.path, "scope": review?.scope.title ?? ""],
            "changed files": files,
            "sessions": touching,
        ]
        return await HubMarkdownExport.export(title: "\(worktree.repo) · \(worktree.branch)", payload: payload, fileStem: "worktree-\(worktree.name)")
    }

    @MainActor
    func exportSession(_ session: HubSession) async -> String {
        // With the transcript pane open, `select` fetched no list: the export reads its recent turns now.
        let owned = session.id == selectedID
        var capturedTranscript = owned ? transcript : []
        var capturedTotals = owned ? transcriptTotals : nil
        let capturedFiles = owned && review?.session == session.sessionId ? review?.files ?? [] : []
        let capturedDecisions = owned ? decisions : []
        if capturedTranscript.isEmpty, let envelope = try? await readTranscript(session, Self.pageSize) {
            capturedTranscript = TranscriptTimeline.build(envelope.turns)
            capturedTotals = envelope.totals?.summary
        }
        var turns: [[String: Any]] = []
        for item in capturedTranscript.suffix(12) {
            switch item {
            case .user(let turn): turns.append(["who": "You", "text": String(turn.text.prefix(600))])
            case .assistant(let turn): turns.append(["who": "Agent", "text": String(turn.text.prefix(600))])
            case .work(_, _, let tools): turns.append(["who": "Tools", "text": summarizeGroup(tools)])
            }
        }
        let payload: [String: Any] = [
            "session": [
                "title": session.displayTitle, "provider": session.provider, "account": session.account ?? "",
                "model": session.model ?? "", "folder": session.cwd, "id": session.sessionId,
                "last activity": HubFormat.ago(session.lastActivity), "tokens": capturedTotals ?? "",
            ],
            "changed files": capturedFiles.map { ["path": $0.path, "added": $0.additions, "removed": $0.deletions] as [String: Any] },
            "decisions": capturedDecisions.map { ["number": $0.number, "title": $0.title, "status": $0.status, "answer": $0.draftOption ?? ""] as [String: Any] },
            "recent turns": turns,
        ]
        return await HubMarkdownExport.export(title: session.displayTitle, payload: payload, fileStem: "session-\(session.sessionId.prefix(8))")
    }

    func loadSessions() {
        sessionsGeneration += 1
        let generation = sessionsGeneration
        loadingSessions = true
        let hours = Self.recentHours
        let ledger = ToolsCallLedger()
        Task { @MainActor in
            let fetch = Task { try await ledger.record { try await readSessions(hours) } }
            // The last run's list paints at once and the window settles on it, unless a scripted
            // `--session` names one it does not hold; the fresh list then slides in behind it.
            if sessions.isEmpty, let cached = await readSessionCache(hours), !cached.isEmpty,
               sessions.isEmpty, generation == sessionsGeneration {
                HubSWR.painted("sessions.list", "\(cached.count) sessions")
                showingCachedSessions = true
                applySessions(cached)
                // Worktrees mode discovers from the session list once, so it settles on the fresh rows only.
                if initialMode != .worktrees,
                   wantedSession == nil || wantedSession == AgentProcs.selectionID || wantedSessionRow != nil {
                    settleSessions()
                }
            }
            do {
                let rows = try await fetch.value
                guard generation == sessionsGeneration else { return }
                PerfLog.markOnce("hub.sessions.first-loaded")
                loadingSessions = false
                showingCachedSessions = false
                sessionsFailure = nil
                writeSessionCache(rows, hours)
                applySessions(rows)
                settleSessions()
                resolvePendingSession(fresh: true)
            } catch {
                guard generation == sessionsGeneration else { return }
                loadingSessions = false
                showingCachedSessions = false
                self.error = "\(error)"
                reportSessionsFailure(error, ledger: ledger, hours: hours, generation: generation)
                if !didSettleLaunch {
                    onSettled?()
                }
            }
        }
    }

    /// A `--session` a running hub got before its list held it; selected by the next list that does.
    private var pendingSession: String?

    /// After a list landed: the pending session, when it is there now; else, on the fresh list, says so.
    @MainActor
    private func resolvePendingSession(fresh: Bool) {
        guard let wanted = pendingSession else { return }
        if let match = sessions.first(where: { $0.id == wanted || $0.sessionId.hasPrefix(wanted) }) {
            pendingSession = nil
            select(match.id)
        } else if fresh {
            pendingSession = nil
            openOlderSession(wanted, settle: false)
        }
    }

    /// How far back a session asked for by id is looked for when the list's window does not hold it.
    static let olderSessionHours = 24 * 30
    private var olderSessionRequest = 0

    /// New navigation supersedes both the older-session lookup and a session waiting on the recent list.
    func cancelSessionNavigation() {
        olderSessionRequest += 1
        pendingSession = nil
    }

    /// A session asked for by id (`--session`, a link, Agent processes) that the list's last
    /// `recentHours` do not hold: the list is asked once for the last 30 days, and the session joins
    /// the list and opens. Not found, it says so. It used to open the newest session instead, saying
    /// nothing (`settle`: a launch that must still settle on something).
    @MainActor
    func openOlderSession(_ wanted: String, settle: Bool) {
        HubPerf.log("sessions.older \(wanted.prefix(8))")
        olderSessionRequest += 1
        let request = olderSessionRequest
        let modeAtStart = mode
        let selectionAtStart = selectedID
        Task { @MainActor in
            let rows = (try? await readSessions(Self.olderSessionHours)) ?? []
            // A newer lookup owns the navigation now, and a reader who picked another session or mode while
            // this one ran must not be pulled back. A launch lookup (`settle`) has nobody to be pulled from.
            guard request == olderSessionRequest, settle || (mode == modeAtStart && selectedID == selectionAtStart) else {
                HubPerf.log("sessions.older \(wanted.prefix(8)) superseded")
                return
            }
            if let match = rows.first(where: { $0.id == wanted || $0.sessionId.hasPrefix(wanted) }) {
                if !sessions.contains(where: { $0.id == match.id }) {
                    sessions.append(match)
                }
                setMode(.sessions)
                select(match.id)
                return
            }

            post("No session \(wanted.prefix(8)) in the last \(Self.olderSessionHours / 24) days", .warning)
            if settle {
                if let first = sessions.first {
                    select(first.id)
                } else {
                    onSettled?()
                }
            }
        }
    }

    /// A worktree a link or the browser extension names that the list does not hold (its repository
    /// has no recent session): its repository's worktrees join the list, so it opens instead of
    /// "Pick a worktree" with no word about what was asked for.
    /// An empty list waits for the full discovery (`setMode(.worktrees)` runs it only while the list is empty), so a
    /// link must not fill it with one repository first; the discovery's own completion passes `intoEmptyList`.
    @MainActor
    func addWorktreesIfMissing(_ path: String, intoEmptyList: Bool = false) {
        guard intoEmptyList || !worktrees.isEmpty, !worktrees.contains(where: { $0.path == path }),
              FileManager.default.fileExists(atPath: path) else { return }
        DispatchQueue.global(qos: .userInitiated).async {
            let found = WorktreeDiscovery.discover(sessions: [], extra: [path])
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                let added = found.filter { row in !self.worktrees.contains { $0.path == row.path } }
                if !added.isEmpty {
                    withAnimation(Self.worktreesAnimation(from: self.worktrees, to: self.worktrees + added)) { self.worktrees += added }
                }
                if !self.worktrees.contains(where: { $0.path == path }) {
                    // A folder inside a worktree (a link to `src/` of a checkout) selects that worktree.
                    if let owner = WorktreeCleanup.owner(of: path, in: self.worktrees) {
                        if self.selectedWorktree == path {
                            self.selectedWorktree = owner.path
                        }
                    } else {
                        self.error = "\(path) is not a git worktree"
                    }
                }
            }
        }
    }

    private var wantedSessionRow: HubSession? {
        wantedSession.flatMap { wanted in
            sessions.first { $0.id == wanted || $0.sessionId.hasPrefix(wanted) }
        }
    }

    /// Keeps the session list current while the hub is open: a refresh every minute while the window can be seen.
    /// The list used to load once at launch, so a session that worked all afternoon still read "active 53m ago"
    /// (Martin, 2026-10-25). A failed refresh logs and keeps the old list, with no error banner.
    @MainActor
    func startSessionRefresh(every seconds: Double = 60) {
        sessionRefresh?.cancel()
        sessionRefresh = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .seconds(seconds)) } catch { return }
                await HubVisibility.shared.untilVisible()
                guard let self, !self.loadingSessions else { continue }
                let generation = self.sessionsGeneration
                let ledger = ToolsCallLedger()
                let read = self.readSessions
                do {
                    let rows = try await ledger.record { try await read(Self.recentHours) }
                    guard generation == self.sessionsGeneration else { continue }
                    self.sessionsFailure = nil
                    self.applySessions(rows, flash: false)
                    self.writeSessionCache(rows, Self.recentHours)
                } catch {
                    PerfLog.mark("hub.sessions.refresh failed: \(error)")
                    guard !(error is CancellationError), generation == self.sessionsGeneration else { continue }
                    self.reportSessionsFailure(error, ledger: ledger, hours: Self.recentHours, generation: generation)
                }
            }
        }
    }

    private var sessionRefresh: Task<Void, Never>?

    /// A failed session list read as a report, its log read after it shows.
    @MainActor
    private func reportSessionsFailure(_ error: Error, ledger: ToolsCallLedger, hours: Int, generation: Int) {
        let report = FailureReport.toolsCall(
            error, outcome: sessions.isEmpty ? "The session list did not load" : "The session list did not refresh",
            action: "List the recent sessions", call: ledger.failed,
            argv: [SessionListClient.subcommand] + SessionListClient.arguments(hours: hours),
            title: "Session list failed", area: "hub", expected: "The sidebar lists the sessions of the last \(hours) hours.")
        sessionsFailure = report
        Task { @MainActor [weak self] in
            let full = await report.addingCallLog()
            guard let self, generation == self.sessionsGeneration, self.sessionsFailure == report else { return }
            self.sessionsFailure = full
        }
    }

    /// The spring for a small change of the worktree rows, nil (instant) for a page of them.
    private static func worktreesAnimation(from old: [HubWorktree], to new: [HubWorktree]) -> Animation? {
        SWR.animation(
            before: Dictionary(old.map { ($0.id, "\($0.hashValue)") }, uniquingKeysWith: { first, _ in first }),
            after: new.map { ($0.id, "\($0.hashValue)") }
        )
    }

    /// Shows `rows`, sliding new ones in; over a list already on screen, the new and moved ones flash.
    @MainActor
    private func applySessions(_ rows: [HubSession], flash: Bool = true) {
        var fresh = rows
            .filter { !($0.archived ?? false) }
            .sorted { $0.mtime > $1.mtime }
        // A session opened from search or the digest (older than the list's window) stays while
        // it is selected, or the detail pane would go blank on the next load.
        if let current = selected, !fresh.contains(where: { $0.id == current.id }) {
            fresh.append(current)
            fresh.sort { $0.mtime > $1.mtime }
        }
        guard fresh != sessions else { return }
        let before = Dictionary(sessions.map { ($0.id, "\($0.mtime)") }, uniquingKeysWith: { first, _ in first })
        let after = fresh.map { ($0.id, "\($0.mtime)") }
        let moved = SWR.changed(before: before, after: after)
        // A first paint or a big swap lands at once (`SWR.animation(before:after:)`).
        let animation = SWR.animation(before: before, after: after)
        // A periodic refresh moves rows without the change flash: a row whose only news is a later time is not news.
        guard flash else {
            withAnimation(animation) { sessions = fresh }
            return
        }
        withAnimation(animation) {
            sessions = fresh
            changedSessions = moved
        }
        SWR.fade(moved, current: { [weak self] in self?.changedSessions }, clear: { [weak self] in self?.changedSessions = [] })
    }

    /// The first selection after a load: the scripted mode or session, else the newest session.
    private func settleSessions() {
        guard !didSettleLaunch else { return }
        settlingLaunch = true
        defer { settlingLaunch = false }
        didSettleLaunch = true
        let settled: () -> Void = { [weak self] in
            self?.onSettled?()
            self?.onSettled = nil
        }
        // No `default`: a new mode is a compile error here, and never a cold start that shows Sessions.
        switch initialMode {
        case .worktrees:
            if let first = sessions.first {
                selectedID = first.id
            }
            setMode(.worktrees)
        case .prs:
            MainActor.assumeIsolated { prs.onLoaded = settled }
            setMode(.prs)
        case .agents:
            MainActor.assumeIsolated {
                // A wanted child settles on its transcript's first page; the list alone settles here.
                if agents.selectedID == nil {
                    agents.onLoaded = { [weak self] in
                        guard self?.agents.selectedID == nil else { return }
                        settled()
                    }
                }
            }
            setMode(.agents)
        case .usage, .ask:
            // Both read their doors when they open; a snapshot of Usage waits for them (`HubSnapshotLoads` "usage").
            setMode(initialMode)
            settled()
        case .work:
            // The Work mode loads when it opens; a snapshot waits for its first answer.
            MainActor.assumeIsolated { work.onLoaded = settled }
            setMode(.work)
        case .inbox:
            MainActor.assumeIsolated { inbox.onLoaded = settled }
            setMode(.inbox)
        case .timeline:
            MainActor.assumeIsolated { timeline.onLoaded = settled }
            setMode(.timeline)
        case .sessions:
            settleSelection(settled)
        }
    }

    private func settleSelection(_ settled: () -> Void) {
        if wantedSession == AgentProcs.selectionID {
            // `--session ::procs` opens the Agent processes pane, which has no transcript to settle on.
            select(AgentProcs.selectionID)
            settled()
        } else if let wanted = wantedSession, wantedSessionRow == nil {
            MainActor.assumeIsolated { openOlderSession(wanted, settle: true) }
        } else if let first = wantedSessionRow ?? sessions.first {
            select(first.id)
        } else {
            onSettled?()
        }
    }

    /// The PR list of every session project, once: the PRs mode and the palette's "pr" both read it.
    @MainActor
    func loadPRsIfNeeded() {
        // Project discovery does not depend on the session roots: with none, no list load would start it.
        prs.loadProjectsIfNeeded()
        if prs.loading { return }
        guard prs.prs.isEmpty else {
            answerWithoutLoad()
            return
        }
        // One path per project; worktrees and clones of one origin collapse server-side.
        let roots = Array(Set(sessions.map(\.cwd).filter { !$0.isEmpty && FileManager.default.fileExists(atPath: $0) }.map(projectRoot(of:)))).sorted()
        // An empty list for the same projects is an answer (no open PR), not a reason for another
        // `tools hub pr list` on every ⌘K; nothing to ask before the sessions arrive.
        guard !roots.isEmpty, roots != prRootsRequested else {
            answerWithoutLoad()
            return
        }
        prRootsRequested = roots
        prs.load(paths: roots)
    }

    /// No PR load starts: whoever waits for the list's answer (the window's settle, a deferred `--menu`
    /// action) hears now, instead of waiting for a load that never comes (no project roots, say).
    @MainActor
    private func answerWithoutLoad() {
        guard let done = prs.onLoaded else { return }
        prs.onLoaded = nil
        done()
    }

    /// The projects the PR list was last asked for by `loadPRsIfNeeded`.
    private var prRootsRequested: [String]?

    /// What the command palette can name: projects, sessions, PRs and worktrees the hub already knows.
    @MainActor
    var paletteContext: HubPaletteContext {
        HubPaletteContext(
            projects: HubPaletteEngine.projects(sessions: sessions, worktrees: worktrees),
            sessions: sessions,
            prs: prs.prs,
            prsLoaded: prRootsRequested != nil && !prs.loading,
            worktrees: worktrees,
            currentPath: paletteCurrentPath,
            glassAvailable: HubGlassSwitch.available,
            look: HubLookChoice.currentInHub,
            workItem: paletteWorkItem
        )
    }

    /// The one item selected in the Work screen, with the actions it offers.
    @MainActor
    private var paletteWorkItem: HubPaletteWorkItem? {
        let screen = work.screen
        guard mode == .work, screen.pane == .items, !screen.isMultiSelection, let ref = screen.itemRef else { return nil }
        let item = screen.itemDetail?.item.id == ref ? screen.itemDetail?.item : nil
        let claimed = item?.worker?.isEmpty == false || item?.state == "active"
        let keys = [WorkItemKey.state, .assign, .claim, .due, .tags, .move].filter { key in
            guard key == .claim || key == .move else { return true }
            return item.map { key.isOffered(state: $0.state, claimed: claimed) } ?? false
        }
        return HubPaletteWorkItem(ref: ref, title: item?.title ?? ref, keys: keys,
                                  claimsAtOnce: screen.webSettings.claimsAtOnce)
    }

    /// A history hit: the session in the list, or, when it is older than the list's window, a row made
    /// from the hit and added to the list.
    @MainActor
    func openHistory(_ hit: HubHistoryHit) {
        HubPerf.log("history.open \(hit.sessionId.prefix(8))")
        if let known = sessions.first(where: { $0.sessionId == hit.sessionId }) {
            select(known.id)
            return
        }
        let row = hit.sessionRow
        sessions.append(row)
        select(row.id)
    }

    /// The folder the File menu's Cursor / cmux / New session and the palette's commands act on: the
    /// worktree or PR on screen in those modes, else the selected session's project. Only the session
    /// was read, so in Worktrees mode they opened the wrong folder or refused. The File menu reads this, never
    /// `paletteContext`, whose project list walks every session's folders (a 535 ms stall sampled in menu validation).
    @MainActor
    var paletteCurrentPath: String? {
        switch mode {
        case .worktrees:
            if let path = selectedWorktree, path != WorktreeCleanup.selectionID { return path }
        case .prs:
            if let path = prs.selected?.localWorktree ?? prs.selected?.repoRoot { return path }
        case .sessions, .inbox, .timeline, .agents, .usage, .work, .ask:
            break
        }
        return selected.map { $0.cwd.isEmpty ? nil : projectRoot(of: $0.cwd) } ?? nil
    }

    /// Where ⌘⇧F searches: the selected session's project (or worktree, or PR checkout) and the
    /// folders added in Files.
    @MainActor
    var findRoots: [String] {
        if let findRoot {
            return [findRoot]
        }

        // The worktree or PR checkout on screen, else the session's project: the palette's own folder.
        var roots: [String] = paletteCurrentPath.map { [$0] } ?? []
        roots += extraFolders.filter { !roots.contains($0) }
        return roots
    }

    /// Runs one palette command with the hub's own methods (the same ones its buttons use).
    @MainActor
    func runPalette(_ action: HubPaletteAction, toggleGlass: () -> Void) {
        switch action {
        case .openPR(let ref):
            setMode(.prs)
            prs.request(ref)
        case .selectSession(let id):
            setMode(.sessions)
            select(id)
        case .selectWorktree(let path):
            setMode(.worktrees)
            selectedWorktree = path
        case .setMode(let next):
            setMode(next)
        case .togglePane(let tab):
            togglePane(tab)
        case .openCursor(let path):
            PathOpener.cursor(path)
        case .openTerminal(let path):
            PathOpener.cmux(path)
        case .newSession(let path):
            // openInTerminal blocks on the terminal host's CLI (up to its timeout): never on the main actor.
            let name = (path as NSString).lastPathComponent
            let starting = "Starting a new Claude session in \(name)…"
            let startingID = post(starting, .success)
            Task.detached(priority: .userInitiated) {
                let failure = AgentLauncher.openInTerminal(name: name, cwd: path, command: ["tools", "claude", "run"])
                // Replace this operation's progress, preserving results posted while it ran.
                await MainActor.run {
                    if let failure {
                        self.post(failure, .error, replacing: startingID)
                    } else {
                        self.post("Started a new Claude session in \(name).", .success, replacing: startingID)
                    }
                }
            }
        case .findInFiles(let query, let root):
            findRoot = root
            findQuery = query
        case .historySearch(let query):
            // The session list's filter also searches every project's history (HubHistory.swift).
            setMode(.sessions)
            filter = query
        case .reveal(let path):
            if !panes.contains(.changes) {
                togglePane(.changes)
            }
            review?.reveal(path: path)
        case .workKey(let key):
            work.screen.press(key)
        case .reviewWithAgent:
            if let pr = prs.selected {
                if (pr.localWorktree ?? pr.repoRoot) == nil {
                    // No checkout to review in, so the detail shows no "Review with agent" to open.
                    post("\(pr.label) has no local checkout to review in.", .warning)
                } else {
                    setMode(.prs)
                    prs.reviewRequested = true
                }
            } else {
                post("Select a PR first, then run review again.", .warning)
            }
        case .toggleGlass:
            toggleGlass()
        case .setLook(let choice):
            choice.apply(preferences: HubDefaults.preferences, appearance: HubDefaults.appearance)
        }
    }

    /// `--filter`, `--palette`, `--find`: the list filter and the two overlays, first launch or later.
    func applyOverlays(_ request: HubRequest) {
        if !request.problems.isEmpty {
            HubPerf.log("hub.request problems: \(request.problems.joined(separator: "; "))")
            post(request.problems.joined(separator: "; "), .warning)
        }
        if let mode = request.widgetDestination, ["new", "resume"].contains(mode) {
            MainActor.assumeIsolated {
                HubWidgetDestinationStore.shared.request = HubWidgetDestinationRequest(
                    mode: mode, session: request.session, provider: request.widgetProvider,
                    context: request.widgetContext, cwd: request.widgetCwd)
            }
        }
        if request.opensUsage {
            MainActor.assumeIsolated { usage.open(request) }
        }
        if request.mode == .work {
            MainActor.assumeIsolated {
                if request.workItem == nil, let project = request.workProject { work.openLinkedProject(project) }
                else { restoreWorkItem(request.workItem) }
            }
        }
        if let text = request.filter {
            filter = text
        }
        if let text = request.find {
            findQuery = text
        }
        if let text = request.palette {
            paletteRequest = text
        }
        if let text = request.transcriptQuery {
            transcriptQuery = text
        }
        if request.sessionSearch != nil || request.digest || request.rules {
            MainActor.assumeIsolated {
                if let text = request.sessionSearch { HubDailyModel.shared.searchQuery = text }
                if request.digest { HubDailyModel.shared.digestOpen = true }
                if request.rules { HubDailyModel.shared.rulesOpen = true }
            }
        }
        if request.prompts || request.handoff {
            MainActor.assumeIsolated {
                if request.prompts { PromptLibraryStore.shared.pickerOpen = true }
                // Resolved now to a real session: the --session prefix, else the selected one; with neither,
                // nothing is queued (a wildcard would open on whatever session showed up next).
                if request.handoff {
                    if let target = request.session ?? selectedID {
                        HubHandoffRequests.shared.pending = target
                    } else if sessions.isEmpty {
                        // A fresh launch applies its flags before the first list loads.
                        HubHandoffRequests.shared.pending = HubHandoffRequests.firstSelection
                    } else {
                        post("No session to hand off: select one, or pass --session.", .warning)
                    }
                }
            }
        }
        // The inbox model is main-actor bound; overlays are applied on the main thread.
        if let id = request.inboxResume {
            MainActor.assumeIsolated {
                inbox.reveal = .resume(id)
                inbox.load()
            }
        } else if let id = request.inboxInfo {
            MainActor.assumeIsolated {
                inbox.reveal = .info(id)
                inbox.load()
            }
        } else if let id = request.inboxItem {
            MainActor.assumeIsolated {
                inbox.reveal = .item(id)
                inbox.load()
            }
        }
        if let id = request.timelineOpen {
            MainActor.assumeIsolated { openTimelineRequest(id, action: request.timelineAction) }
        }
    }

    @MainActor
    private func restoreWorkItem(_ ref: String?, project: String? = nil) {
        if let ref { work.screen.openItem(ref) }
        else {
            if let project, project != work.screen.project { work.openProject(project) }
            else { work.screen.closeItem() }
            work.screen.pane = .items
        }
    }

    /// A later `GenesisTools --hub …` handed to this hub: the same flags as a first launch. A place an agent or a
    /// link asked for is recorded with who and why; while agents only add to History (Settings → Hub → History),
    /// it goes into the list and the view stays. Returns false when the hub did not move, so the window stays back.
    @discardableResult
    func apply(_ request: HubRequest) -> Bool {
        guard let asked = HubNavRequest(request) else {
            navigate(request)
            return true
        }
        // Only an agent's push waits in History: a link is a click of the person reading the reply.
        if asked.actor == .agent, MainActor.assumeIsolated({ HubDefaults.preferences.agentNavigation }) == .listOnly {
            MainActor.assumeIsolated {
                let entry = history.record(asked.target, title: asked.title, actor: asked.actor, agentSession: asked.from,
                                           note: asked.note, id: asked.id)
                persistNav(entry)
                post("\(asked.actor == .agent ? "An agent" : "A link") added \(entry.title) to History (\(HubKeymap.label("hub.go.history")))", .success)
            }
            return false
        }
        pendingNav = asked
        navigate(request)
        // The same place again (another commit of the PR on screen) changes no selection: record it anyway.
        DispatchQueue.main.async { [weak self] in self?.scheduleNavRecord() }
        return true
    }

    /// Shows the place a request names.
    func navigate(_ request: HubRequest) {
        if request.session != nil || request.mode != nil || request.agent != nil || request.worktree != nil
            || request.pr != nil || request.commit != nil {
            commitLinkRequest = UUID()
            cancelSessionNavigation()
        }
        applyOverlays(request)
        if let tab = request.tab {
            self.tab = tab
        }
        if let agent = request.agent {
            setMode(.agents)
            MainActor.assumeIsolated { agents.request(parent: request.session, child: agent) }
        } else if request.mode == .agents, let session = request.session {
            setMode(.agents)
            MainActor.assumeIsolated { agents.request(parent: session, child: AgentTree.mainChild) }
        } else if request.session == AgentProcs.selectionID {
            setMode(.sessions)
            select(AgentProcs.selectionID)
        } else if let wanted = request.session, let match = sessions.first(where: { $0.id == wanted || $0.sessionId.hasPrefix(wanted) }) {
            setMode(.sessions)
            select(match.id)
        } else if let wanted = request.session {
            // A session newer than the list (started after this window opened): the list is asked
            // again and selects it when it lands. Matched once and dropped, it did nothing at all.
            setMode(.sessions)
            pendingSession = wanted
            loadSessions()
        } else if let mode = request.mode {
            setMode(mode)
        } else if request.inboxItem != nil {
            setMode(.inbox)
        } else if request.opensUsage {
            setMode(.usage)
        }
        if let worktree = request.worktree {
            setMode(.worktrees)
            let wanted = WorktreeCleanup.selection(for: worktree, in: worktrees)
            selectedWorktree = wanted
            MainActor.assumeIsolated { addWorktreesIfMissing(wanted) }
        }
        if let ref = request.pr {
            MainActor.assumeIsolated { prs.request(ref, reveal: request.prReveal, commit: request.commit) }
            if request.mode == nil {
                setMode(.prs)
            }
        } else if let commit = request.commit {
            MainActor.assumeIsolated { openCommitLink(commit, repo: request.repo) }
        }
    }

    func select(_ id: String) {
        // Again for the same session only after a failed load: the transcript list stays empty while the
        // transcript pane is open, so it can no longer tell whether this session was set up.
        guard id != selectedSetUp || transcriptError != nil else { return }
        didSettleLaunch = true
        transcriptGeneration += 1
        loadingTranscript = false
        selectedSetUp = id
        selectedID = id
        transcript = []
        transcriptLimit = Self.pageSize
        transcriptTotals = nil
        transcriptEnded = nil
        transcriptError = nil
        expandedTools = []
        guard let session = selected else { return }
        decisions = []
        loadDecisions(for: session.sessionId)
        let moved = session.cwd.isEmpty ? nil : MovedCheckout.resolve(session.cwd)
        let cwd = moved ?? session.cwd
        if !cwd.isEmpty, FileManager.default.fileExists(atPath: cwd) {
            // The session too: two agents in one checkout share the folder, and "Send to agent" targets `review.session`.
            // `home`, not `repo`: the Worktree choice moves `repo` to another checkout, and comparing that with
            // the session's folder made every refresh build a new review on the main checkout again.
            if review?.home.path != cwd || review?.session != session.sessionId {
                let next = ReviewModel(repo: URL(fileURLWithPath: cwd), options: DiffViewOptions.remembered(), session: session.sessionId)
                next.embedded = true
                let worktreeKey = "hub.reviewWorktree.\(session.sessionId)"
                if let picked = HubDefaults.store.string(forKey: worktreeKey), FileManager.default.fileExists(atPath: picked) {
                    next.switchWorktree(to: picked)
                }
                // The path is kept even when it is the session's own folder: that pick is a choice too, and the
                // window must not move off it to the checkout the session worked in.
                next.onWorktreeChange = { url in
                    HubDefaults.store.set(url.path, forKey: worktreeKey)
                }
                if moved != nil {
                    let from = (session.cwd as NSString).abbreviatingWithTildeInPath
                    next.notice = "\(from) holds no repository, so this shows \((cwd as NSString).abbreviatingWithTildeInPath), the checkout of the same name"
                }
                sessionReview = next
                review = next
            } else {
                sessionReview = review
            }
        } else {
            sessionReview = nil
            review = nil
        }
        restoreFolders(for: session.sessionId)
        // The transcript pane loads its own window (HubSessionDetailHost), and its first page settles a
        // scripted run. This older list only feeds the header's totals chip, which shows while that pane
        // is closed: fetching it beside the pane's first page was a second `tools ai sessions tail` per
        // click (0.5 to 3.5 s of CPU on a large session, `hub.transcript.fetch`).
        if !panes.contains(.transcript) {
            loadTranscript(older: false)
        }
    }

    // MARK: Added folders (Files → Add folder)

    private func foldersKey(_ session: String) -> String { "hub.extraFolders.\(session)" }
    private func rootsKey(_ session: String) -> String { "hub.changesRoots.\(session)" }

    private func restoreFolders(for session: String) {
        let saved = (HubDefaults.store.stringArray(forKey: foldersKey(session)) ?? []).filter { FileManager.default.fileExists(atPath: $0) }
        extraFolders = saved
        changesRoots = Set(HubDefaults.store.stringArray(forKey: rootsKey(session)) ?? [])
        folderRepos = Dictionary(uniqueKeysWithValues: saved.compactMap { folder in Self.gitRoot(of: folder).map { (folder, $0) } })
        syncChangesRoots()
    }

    private func saveFolders() {
        guard let session = selected?.sessionId else { return }
        HubDefaults.store.set(extraFolders, forKey: foldersKey(session))
        HubDefaults.store.set(Array(changesRoots), forKey: rootsKey(session))
    }

    /// The git repository that holds a folder; nil when the folder is not inside one.
    private static func gitRoot(of folder: String) -> String? {
        let root = projectRoot(of: folder)
        return FileManager.default.fileExists(atPath: (root as NSString).appendingPathComponent(".git")) ? root : nil
    }

    /// Whether an added folder can show changes (it is inside a git repository).
    func isGitFolder(_ folder: String) -> Bool {
        folder == review?.repo.path || folderRepos[folder] != nil
    }

    func addFolder(_ path: String) {
        guard !extraFolders.contains(path), path != review?.repo.path else { return }
        extraFolders.append(path)
        folderRepos[path] = Self.gitRoot(of: path)
        HubPerf.log("folders.add \(path) git=\(folderRepos[path] != nil)")
        saveFolders()
        syncChangesRoots()
    }

    func removeFolder(_ path: String) {
        extraFolders.removeAll { $0 == path }
        folderRepos[path] = nil
        changesRoots.remove(path)
        saveFolders()
        syncChangesRoots()
    }

    /// Hands the session's roots to its one review: its own folder first, then every added folder.
    /// With no added folder the review has one root and reads as it always did. An added folder in a
    /// repository already listed stays as a row that loads nothing, so no file shows twice.
    private func syncChangesRoots() {
        guard let review else { return }
        var roots = [ReviewRoot(folder: review.repo.path, repo: review.repo, shown: extraFolders.isEmpty || showsChanges(of: review.repo.path))]
        // Keyed by git root on both sides: a session in /x/repo/packages/api and an added /x/repo are one
        // repository, and seeding with the session folder itself let both load it.
        var repos: Set<String> = [Self.gitRoot(of: review.repo.path) ?? review.repo.path]
        for folder in extraFolders {
            let repo = folderRepos[folder]
            var root = ReviewRoot(folder: folder, repo: repo.map { URL(fileURLWithPath: $0) }, shown: showsChanges(of: folder), removable: true)
            if let repo, !repos.insert(repo).inserted {
                root = ReviewRoot(folder: folder, repo: nil, shown: false, removable: true)
                root.error = "Its repository \((repo as NSString).lastPathComponent) is listed already."
            }
            roots.append(root)
        }
        review.rootActions = ReviewRootActions(
            setShown: { [weak self] folder, shown in self?.setChangesRoot(folder, shown: shown) },
            remove: { [weak self] folder in self?.removeFolder(folder) }
        )
        review.setRoots(roots)
    }

    /// Stored when every root is unticked: an empty set means "not chosen yet" (the session's folder).
    private static let noRoots = "-"

    /// Whether Changes shows this root. Nothing chosen yet = only the session's own folder.
    func showsChanges(of root: String) -> Bool {
        changesRoots.isEmpty ? root == review?.repo.path : changesRoots.contains(root)
    }

    /// Show or hide one root's changes; the first choice starts from the implicit default, so ticking
    /// an added folder keeps the session's folder shown.
    func setChangesRoot(_ root: String, shown: Bool) {
        var current = changesRoots
        if current.isEmpty, let main = review?.repo.path {
            current = [main]
        }
        current.remove(Self.noRoots)
        if shown {
            current.insert(root)
        } else {
            current.remove(root)
        }
        changesRoots = current.isEmpty ? [Self.noRoots] : current
        saveFolders()
        syncChangesRoots()
    }

    func loadTranscript(older: Bool) {
        guard let session = selected else { return }
        transcriptGeneration += 1
        let generation = transcriptGeneration
        loadingTranscript = true
        if older {
            transcriptLimit += Self.pageSize
        }

        let limit = transcriptLimit
        Task { @MainActor in
            do {
                let envelope = try await readTranscript(session, limit)
                guard generation == transcriptGeneration, selectedID == session.id else { return }
                transcript = HubPerf.measure("transcript.timeline", "\(envelope.turns.count) turns") {
                    TranscriptTimeline.build(envelope.turns)
                }
                transcriptTruncated = envelope.truncated
                transcriptTotals = envelope.totals?.summary
                transcriptEnded = envelope.terminated
                transcriptError = nil
            } catch {
                guard generation == transcriptGeneration, selectedID == session.id else { return }
                transcriptError = "\(error)"
            }
            loadingTranscript = false
            onSettled?()
            onSettled = nil
        }
    }
}

// MARK: - Views

/// The palette re-reads the PR list when it lands: in a fresh window "gt pr" said to open the PRs mode first.
private struct HubPaletteHost: View {
    var model: HubModel
    @ObservedObject var prs: PRsModel
    @Binding var isPresented: Bool
    let seed: String
    let toggleGlass: () -> Void
    /// Counts what the Work screen published about the selected item: its detail can land after the palette opened.
    /// Only those publishes rebuild the context, never the screen's loading states.
    @State private var workReads = 0

    var body: some View {
        let _ = workReads
        HubPaletteView(isPresented: $isPresented, context: model.paletteContext, initialQuery: seed) { action in
            model.runPalette(action) { toggleGlass() }
        }
        .onAppear { model.loadPRsIfNeeded() }
        .onReceive(workItemChanges) { workReads += 1 }
    }

    /// What `paletteContext` reads of the Work screen, after the new value is in place.
    private var workItemChanges: AnyPublisher<Void, Never> {
        let screen = model.work.screen
        return Publishers.Merge3(screen.$itemRef.removeDuplicates().map { _ in () },
                                 screen.$itemDetail.removeDuplicates().map { _ in () },
                                 screen.$webSettings.removeDuplicates().map { _ in () })
            .receive(on: DispatchQueue.main)
            .eraseToAnyPublisher()
    }
}

struct HubRootView: View {
    var model: HubModel

    /// The open screen in words: mode, what is selected, and the session panes.
    private var perfArea: String {
        var parts = [model.mode.rawValue]
        // The two modes that show the session panes name them too.
        let showsPanes: Bool
        switch model.mode {
        case .agents:
            if let node = model.agents.selected?.node {
                parts.append("agent " + String(node.title.prefix(40)))
            } else if let parent = model.agents.selectedMain {
                parts.append("main " + String(parent.displayTitle.prefix(40)))
            }
            showsPanes = true
        case .sessions:
            if let session = model.selected {
                parts.append(String(session.displayTitle.prefix(40)))
            }
            showsPanes = true
        case .worktrees, .prs, .inbox, .timeline, .usage, .work, .ask:
            showsPanes = false
        }
        if showsPanes {
            parts.append(model.tabOrder.filter { model.panes.contains($0) }.map(\.rawValue).joined(separator: ","))
        }
        return parts.joined(separator: " › ")
    }
    @AppStorage("hub.prs.showDiff") private var prsShowDiff = true
    @State private var width: CGFloat = 0
    @State private var paletteOpen = false
    @State private var paletteSeed = ""

    private static let sidebarMinWidth: CGFloat = 200

    /// What the right-hand side needs before anything clips: the open panes' minimums side by side.
    private var mainMinWidth: CGFloat {
        switch model.mode {
        case .prs:
            // PRs with the diff open: the overview (360) and the diff (420) side by side. At 520 the diff
            // pushed its own header and file rail past the window edge (snapshot 2026-09-24 15:25).
            return prsShowDiff ? 360 + 1 + 420 : 520
        case .agents:
            // An agent's transcript is the full session screen, as a session's transcript alone is.
            return model.agents.selected != nil || model.agents.selectedMain != nil ? 761 : 520
        case .worktrees, .inbox, .timeline, .usage, .work, .ask:
            return 520
        case .sessions:
            break
        }
        guard model.selected != nil else { return 520 }
        let visible = model.tabOrder.filter { model.panes.contains($0) }
        guard visible.count > 1 else {
            // Alone, the transcript is the full session screen: a 460 pt column plus its own 300 pt
            // sidebar (Stolen/Sessions/SessionDetailScreen.swift). Any other pane alone: its minimum.
            return visible.first == .transcript ? 761 : (visible.first?.minPaneWidth ?? 480)
        }
        return visible.reduce(0) { $0 + $1.minPaneWidth } + CGFloat(visible.count - 1)
    }

    var body: some View {
        let _ = RenderProbe.hit("hub.root.body")
        let hidesWindowTitle = HubLayout.option("transcript") == "a"
        // The session list gets what the panes leave; with no room left it folds to a rail you can
        // still see (and open as a drawer), instead of pushing the panes out of the window.
        let sidebarRoom = width - mainMinWidth - 1
        let windowMinWidth = ResizableSidePanel<EmptyView>.railWidth + 1 + mainMinWidth
        HStack(spacing: 0) {
            ResizableSidePanel(key: "hub.sidebar", edge: .leading, title: model.mode.title, defaultWidth: 320,
                               minWidth: Self.sidebarMinWidth, maxWidth: max(Self.sidebarMinWidth, sidebarRoom),
                               autoCollapse: width > 0 && sidebarRoom < Self.sidebarMinWidth,
                               railAccessory: AnyView(HubModeRail(model: model, inbox: model.inbox))) {
                SessionListView(model: model)
            }
            // No `default`: the compiler names this switch for a new mode, which never shows the Sessions screen unnoticed.
            switch model.mode {
            case .prs:
                // Every main view outside Sessions mode reflows with the sidebar's edge on every step. Held
                // until release, it left a dark gap or cut the content off for the whole drag (Martin,
                // 2026-10-29: "fix this all resizing issue pls"); the per-step cost is in the commit.
                PRsMain(model: model, prs: model.prs)
                    .flexiblePane(neighbourOf: "hub.sidebar")
            case .inbox:
                // InboxMain with its ⌘F find (Hub/HubInboxFind.swift).
                InboxFindHost(model: model, inbox: model.inbox)
                    .flexiblePane(neighbourOf: "hub.sidebar")
            case .timeline:
                switch HubLayout.option("lists") {
                case "a": ListsSketchA.ActivityRuns(model: model, timeline: model.timeline).flexiblePane(neighbourOf: "hub.sidebar")
                case "b": ListsSketchB.ActivityByProject(model: model, timeline: model.timeline).flexiblePane(neighbourOf: "hub.sidebar")
                default:
                TimelineMain(model: model, timeline: model.timeline)
                    .flexiblePane(neighbourOf: "hub.sidebar")
                }
            case .usage:
                UsageMain(model: model, usage: model.usage)
                    .flexiblePane(neighbourOf: "hub.sidebar")
            case .work:
                HubWorkContent(model: model, screen: model.work.screen)
                    .flexiblePane(neighbourOf: "hub.sidebar")
            case .ask:
                AskMain(ask: model.ask) { ref in model.apply(HubRequest(["--work", ref])) }
                    .flexiblePane(neighbourOf: "hub.sidebar")
            case .agents:
                // Held like Sessions: the transcript keeps its layout while the sidebar drags.
                AgentsMain(model: model, agents: model.agents)
            case .worktrees:
                if let path = model.selectedWorktree, let worktree = model.worktrees.first(where: { $0.path == path }) {
                    switch HubLayout.option("lists") {
                    case "a": ListsSketchA.WorktreeDetail(model: model, worktree: worktree).flexiblePane(neighbourOf: "hub.sidebar")
                    case "b": ListsSketchB.WorktreeDetail(model: model, worktree: worktree).flexiblePane(neighbourOf: "hub.sidebar")
                    default:
                    WorktreeDetailView(model: model, worktree: worktree)
                        .flexiblePane(neighbourOf: "hub.sidebar")
                    }
                } else if model.selectedWorktree == WorktreeCleanup.selectionID, !model.loadingWorktrees {
                    WorktreeCleanupView(model: model)
                        .flexiblePane(neighbourOf: "hub.sidebar")
                } else if model.loadingWorktrees {
                    PaneSkeleton("Finding worktrees")
                } else {
                    Text("Pick a worktree")
                        .foregroundColor(ReviewPalette.dim)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            case .sessions:
                if model.selectedID == AgentProcs.selectionID {
                    AgentProcsView(model: model)
                } else if let session = model.selected {
                    SessionDetailView(model: model, session: session)
                } else if model.loadingSessions {
                    TranscriptSkeleton()
                        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                } else if let failure = model.sessionsFailure, model.sessions.isEmpty {
                    FailureInline(failure, form: .pane, identifier: "sessions.failure") { model.loadSessions() }
                } else {
                    Text(model.error ?? "No sessions in the last \(HubModel.recentHours) hours")
                        .foregroundColor(ReviewPalette.dim)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .hubSurface(.content)
        // The window style, glass and General → Theme, for every surface above (Hub/HubStyle.swift).
        .modifier(HubStyleHost())
        .preferredColorScheme(.dark)
        // Every stall and dropped-frame line in app-perf.log names this (GenesisKit Perf/PerfContext.swift).
        .task(id: perfArea) { PerfContext.area = perfArea }
        .measuredWidth("hub.root", $width)
        .onGeometryChange(for: Int.self, of: { $0.frame(in: .global).minX < -0.5 ? 1 : 0 }) { HubBench.note("hub.root.clipped", $0) }
        .background(HubWindowReader { [windowTitle = model.mode.title] window in
            let visibility: NSWindow.TitleVisibility = hidesWindowTitle ? .hidden : .visible
            if window.titleVisibility != visibility { window.titleVisibility = visibility }
            if window.title != windowTitle { window.title = windowTitle }
            // The root hosting view no longer derives the window's minimum from SwiftUI (that cost a
            // full layout per pass); the minimum is this, stated once per change.
            if window.contentMinSize.width != windowMinWidth {
                window.contentMinSize = NSSize(width: windowMinWidth, height: 520)
            }
        })
        // The menu opens the palette. The key toggles it, which is what the hidden button did.
        .keymapAction(HubKeymap.commandPalette, in: HubKeymap.shared) {
            paletteSeed = ""
            paletteOpen.toggle()
        }
        .overlay {
            if model.findQuery != nil {
                HubFindPanel(hub: model, roots: model.findRoots)
            }
            if paletteOpen {
                HubPaletteHost(model: model, prs: model.prs, isPresented: $paletteOpen, seed: paletteSeed) { HubGlassSwitch.toggle() }
            }
        }
        .onChange(of: model.paletteRequest, initial: true) { _, request in
            guard let request else { return }
            paletteSeed = request
            paletteOpen = true
            model.paletteRequest = nil
        }
        // ⌥⌘F transcript search over every session, ⌥⌘D Today digest with forecast and rules (Hub/HubDaily.swift).
        .hubDaily(model: model)
        // ⌘⇧P prompt library: saved prompts with {{variables}}, sent to the selected session (Hub/HubPrompts.swift).
        .hubPrompts(model: model)
        // `tools hub --handoff`: the composer over every pane (Hub/HubHandoffComposer.swift).
        .hubHandoff(model: model)
        .widgetDestination(model: model)
        .noticeStack(model.notices)
        // Pane results share the window's stack area instead of covering each other.
        .noticeStackViewport()
    }
}

extension HubModel {
    /// The review on screen, which the View menu's diff commands, the bench and a `--snapshot` act on: the PR's in
    /// PRs mode, the review slot that Sessions, Worktrees and the Agents lead share, and none in Inbox, Activity and
    /// Usage. Those modes keep the slot filled out of sight, so a diff command there would change a hidden review;
    /// with no review the menu disables those commands.
    @MainActor
    var mainReview: ReviewModel? {
        switch mode {
        case .prs: return prs.review
        case .sessions, .worktrees, .agents: return review
        case .inbox, .timeline, .usage, .work, .ask: return nil
        }
    }

    /// The review the View menu's diff commands act on: `mainReview` where the diff is on screen. Sessions and the
    /// Agents lead show it in the Changes pane, so with that pane closed the slot is filled out of sight and the
    /// commands are disabled instead of changing a hidden review.
    @MainActor
    var visibleReview: ReviewModel? {
        switch mode {
        case .sessions, .agents: return panes.contains(.changes) ? mainReview : nil
        case .prs, .worktrees, .inbox, .timeline, .usage, .work, .ask: return mainReview
        }
    }

    /// The screen shows a web diff a `--snapshot` must wait for: PRs mode, a worktree's review, or the Changes pane
    /// of an open session (Sessions, or a lead session in Agents). Inbox, Activity, the Agents list alone, worktree
    /// cleanup and a session without Changes have none, and their snapshots used to wait out the whole 30 s for a
    /// review that never loads (35 to 44 s per run, inventory H24, 2026-10-10).
    @MainActor
    var snapshotShowsDiff: Bool {
        switch mode {
        case .prs: return true
        case .inbox, .timeline, .usage, .work, .ask: return false
        case .worktrees: return selectedWorktree != WorktreeCleanup.selectionID && review != nil
        case .agents: return (agents.selectedMain != nil || agents.selected?.parent != nil) && panes.contains(.changes) && review != nil
        case .sessions: return selected != nil && selectedID != AgentProcs.selectionID && panes.contains(.changes) && review != nil
        }
    }

    /// The main view on screen has a `TitlebarHeader`, so its first row belongs in the title bar; an
    /// empty state ("Pick a PR or MR") has none. Follows the branches of `HubRootView.body`.
    @MainActor
    var showsTitlebarHeader: Bool {
        switch owner(of: mode) {
        case .model(let model): return model.showsTitlebarHeader
        case .worktrees:
            return worktrees.contains { $0.path == selectedWorktree }
                || (selectedWorktree == WorktreeCleanup.selectionID && !loadingWorktrees)
        case .sessions: return selectedID == AgentProcs.selectionID || selected != nil
        }
    }
}

/// Hands the view's window to `apply` on every update (glass, minimum size). Reading state only.
struct HubWindowReader: NSViewRepresentable {
    let apply: (NSWindow) -> Void

    func makeNSView(context: Context) -> NSView { NSView() }

    func updateNSView(_ view: NSView, context: Context) {
        let apply = apply
        DispatchQueue.main.async {
            if let window = view.window { apply(window) }
        }
    }
}

/// How the session list is grouped. Project groups can be pinned, folded and reordered.
enum SessionGrouping: String, CaseIterable {
    case time, project, harness, projectHarness

    var title: String {
        switch self {
        case .time: return "By activity"
        case .project: return "By project"
        case .harness: return "By harness"
        case .projectHarness: return "By project and harness"
        }
    }
}

/// The mode switch. The Inbox segment carries the number of answers waiting. A sidebar too narrow
/// for five titles shows icons (a filled tray while answers wait). Buttons drawn as one segmented
/// control, not a `Picker`: a segmented Picker takes one tooltip for the whole row, so every
/// segment said the same thing; here each segment names its own mode.
private struct HubModePicker: View {
    var model: HubModel
    @ObservedObject var inbox: HubInboxModel

    /// Narrower than `titlesWidth`, the row shows icons with tooltips: a title is never cut ("Worktr…").
    @State private var icons = false

    /// Room each title takes beside its text: the segment's own inset, so a title never touches its neighbour.
    private static let titleInset: CGFloat = 6
    private static let spacing: CGFloat = 1
    private static let outerPadding: CGFloat = 2

    /// A title's width at the semibold weight a selected one takes, so selecting a mode never cuts its title.
    static func titleWidth(_ text: String) -> CGFloat {
        let font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        return ceil((text as NSString).size(withAttributes: [.font: font]).width)
    }

    static func title(_ mode: HubMode, waiting: Int) -> String {
        mode == .inbox && waiting > 0 ? "\(mode.title) \(waiting)" : mode.title
    }

    /// The width the row needs to show every title whole. Each segment is at least as wide as its own title (the
    /// Inbox one with its count) and shares the rest; equal segments needed 450 pt for "Worktrees", so a 370 pt
    /// sidebar showed only icons. It was a fixed 340 pt written when six modes fitted, and with seven "Worktrees"
    /// was cut at 350 pt (hub UX council, 2026-11-09).
    static func titlesWidth(waiting: Int) -> CGFloat {
        let count = CGFloat(HubMode.allCases.count)
        let titles = HubMode.allCases.map { titleWidth(title($0, waiting: waiting)) + titleInset }.reduce(0, +)
        return (titles + (count - 1) * spacing + 2 * outerPadding).rounded(.up)
    }

    /// The row's height: a 20 pt segment and the padding around it.
    private static let height: CGFloat = 20 + 2 * outerPadding

    var body: some View {
        // The width is read from a clear view that takes exactly what the sidebar offers. The segments have minimum
        // widths, so the row itself is never narrower than its titles: measured on the row, it never asked for icons,
        // and a 312 pt sidebar cut "Usage" off at its edge.
        Color.clear
            .frame(maxWidth: .infinity)
            .frame(height: Self.height)
            .measuredWidth("hub.modes", narrowerThan: Self.titlesWidth(waiting: inbox.waitingCount), $icons)
            .overlay {
                HStack(spacing: Self.spacing) {
                    ForEach(HubMode.allCases, id: \.self) { mode in
                        segment(mode, icons: icons)
                    }
                }
                .padding(Self.outerPadding)
                .background(RoundedRectangle(cornerRadius: 7).fill(Color.white.opacity(0.06)))
                .overlay(RoundedRectangle(cornerRadius: 7).stroke(ReviewPalette.hairline))
            }
            .accessibilityElement(children: .contain)
            .accessibilityLabel(Text("Mode"))
    }

    private func segment(_ mode: HubMode, icons: Bool) -> some View {
        let selected = model.mode == mode
        let waiting = inbox.waitingCount
        let count = mode == .inbox && waiting > 0 ? " \(waiting)" : ""
        let least = icons ? 0 : Self.titleWidth(Self.title(mode, waiting: waiting)) + Self.titleInset
        return Button {
            model.setMode(mode)
        } label: {
            Group {
                if icons {
                    // A filled tray says something waits; the count is in the Inbox header.
                    Image(systemName: mode == .inbox && !count.isEmpty ? "tray.full.fill" : mode.symbol)
                        .font(.system(size: 11))
                } else {
                    Text(verbatim: mode.title + count)
                        .font(.system(size: 11, weight: selected ? .semibold : .regular))
                        .lineLimit(1)
                }
            }
            .foregroundColor(selected ? .white : Color.white.opacity(0.7))
            .frame(minWidth: least, maxWidth: .infinity)
            .frame(height: 20)
            .background(RoundedRectangle(cornerRadius: 5).fill(selected ? Color.white.opacity(0.16) : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.genHoverPlain())
        .instantTooltip(mode.tooltip(waiting: waiting))
        .accessibilityLabel(Text(mode.title))
        .accessibilityAddTraits(selected ? [.isSelected] : [])
    }
}

/// The mode switch in the folded sidebar's rail: the six modes as one column of icons. At 900 pt the
/// sidebar folds and the switch used to fold with it, so reaching Worktrees took two clicks (H13).
private struct HubModeRail: View {
    var model: HubModel
    @ObservedObject var inbox: HubInboxModel

    var body: some View {
        let _ = RenderProbe.hit("hub.modeRail.body")
        let waiting = inbox.waitingCount
        VStack(spacing: 4) {
            ForEach(HubMode.allCases, id: \.self) { mode in
                let selected = model.mode == mode
                Button {
                    model.setMode(mode)
                } label: {
                    Image(systemName: mode == .inbox && waiting > 0 ? "tray.full.fill" : mode.symbol)
                        .font(.system(size: 11))
                        .foregroundColor(selected ? .white : Color.white.opacity(0.6))
                        .frame(width: 22, height: 22)
                        .background(RoundedRectangle(cornerRadius: 5).fill(selected ? Color.white.opacity(0.16) : Color.clear))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.genHoverPlain())
                .instantTooltip(mode.tooltip(waiting: waiting))
                .accessibilityLabel(Text(mode.title))
                .accessibilityAddTraits(selected ? [.isSelected] : [])
            }
        }
    }
}

private struct SessionListView: View {
    @Bindable var model: HubModel
    @StateObject private var history = HubHistoryModel()
    @AppStorage("hub.sessions.grouping") private var grouping = SessionGrouping.time.rawValue
    /// A chip every row of a group shows is left out of the rows after the first (`SessionRowHidden`).
    @AppStorage(HubSessionRows.hideSharedKey, store: HubDefaults.store) private var hideShared = true
    @StateObject private var prefs = GroupPrefs(key: "sessions.groups")
    /// Stuck verdicts of the live sessions (Hub/HubStuck.swift); rows take the value, not the store.
    @ObservedObject private var stuck = HubStuckStore.shared
    /// Whether the agent of an open, followed transcript works or waits (Hub/HubSessionDetail.swift); the same.
    @ObservedObject private var live = HubLiveActivityStore.shared
    /// The keyboard focus of the list on screen: a click on a row or Tab gives it, then Up and Down move the
    /// selection (`SidebarArrowKeys`). One state for every mode, since one list shows at a time.
    @FocusState private var listFocused: Bool
    /// The Inbox's order, the one its list shows (Hub/HubInbox.swift `InboxListView`), for the arrow keys.
    @AppStorage("hub.inbox.sort") private var inboxSort = InboxSort.recent.rawValue

    /// The Activity filters' "All projects" row in the arrow keys' order; no project has this name.
    private static let allProjects = "\u{0}all"

    private var mode: SessionGrouping { SessionGrouping(rawValue: grouping) ?? .time }

    /// The sessions the arrow keys step through, as the list shows them: the agent processes entry, then every
    /// row of an open group.
    private static func sessionKeyOrder(_ sections: [(title: String, rows: [HubSession], managed: Bool)], collapsed: Set<String>) -> [String] {
        [AgentProcs.selectionID] + sections
            .filter { !($0.managed && collapsed.contains($0.title)) }
            .flatMap { $0.rows.map(\.id) }
    }

    /// The Inbox rows the arrow keys step through (`HubInboxModel.keyOrder`), from the fold state the list draws.
    private static func inboxKeyOrder(_ inbox: HubInboxModel, sort: String, filter: String) -> [String] {
        HubInboxModel.keyOrder(inbox.sorted(InboxSort(rawValue: sort) ?? .recent, filter: filter), showsQuiet: inbox.showsQuiet)
    }

    private var filterPlaceholder: String {
        switch model.mode {
        case .sessions: return "Filter sessions, projects, accounts…"
        case .inbox: return "Filter waiting sessions and questions…"
        case .timeline: return "Filter activity, authors, SHAs…"
        case .agents: return "Filter agents, sessions, models, accounts…"
        case .usage: return "Filter accounts…"
        case .work: return "Filter projects…"
        case .ask: return "Filter notes and sources…"
        case .worktrees: return "Filter repos, branches…"
        // The field searches PRs (`PRQuery`): title, repo, branch, author, number.
        case .prs: return "Filter PRs: title, #123, @author…"
        }
    }

    private func projectName(_ session: HubSession) -> String {
        if let project = session.project, !project.isEmpty { return project }
        return session.cwd.isEmpty ? "No folder" : (session.cwd as NSString).lastPathComponent
    }

    private var sections: [(title: String, rows: [HubSession], managed: Bool)] {
        let rows = model.filtered
        switch mode {
        case .time:
            return HubModel.timeGroups(rows, now: Date())
        case .project, .harness, .projectHarness:
            let key: (HubSession) -> String = { session in
                switch mode {
                case .project: return projectName(session)
                case .harness: return AIProviders.meta(for: session.provider).displayName
                default: return "\(projectName(session)) · \(AIProviders.meta(for: session.provider).displayName)"
                }
            }
            let grouped = Dictionary(grouping: rows, by: key)
            return prefs.sorted(Array(grouped.keys)).map { ($0, grouped[$0] ?? [], true) }
        }
    }

    var body: some View {
        let _ = RenderProbe.hit("sessions.list.body")
        let sections = sections
        VStack(spacing: 0) {
            // Hub UX wave 2 (`--sketch transcript=b`): the modes in the title bar row; it takes no height here.
            if HubLayout.option("transcript") == "b" {
                TranscriptSketchModeBar(model: model, inbox: model.inbox)
            }
            // Back and forward sit in the band under the title bar, right above the mode switch:
            // the switch row has no room left in a narrow sidebar.
            // The palette and Settings sit here too (the glass switch when asked for): the modes need the whole row below.
            HStack(spacing: 0) {
                HubNavButtons(model: model)
                Spacer(minLength: 0)
                // The palette had only a key (⌘K) and a menu item; this is the one-click way in, with a word: a bare ⌘
                // glyph read as no button at all (hub UX C2).
                HubPaletteButton { model.paletteRequest = "" }
                // Settings, plus the widget's and Clicky's where the build has them (Hub/HubSettingsGear.swift).
                HubSettingsGear()
                // Off by default: Glass lives in View → Glass (⌘⇧G), the palette and Settings (Hub/HubPanels.swift).
                GlassToggleSlot()
            }
            .padding(.horizontal, 12)
            .frame(height: 28)
            .padding(.vertical, 6)
            // Hub UX wave 2 (`--sketch transcript=a|b`, Parts/Hub/Sketches/TranscriptSketchHub*.swift).
            switch HubLayout.option("transcript") {
            case "a": TranscriptSketchModeList(model: model, inbox: model.inbox)
            case "b": EmptyView() // the modes moved up into the title bar row (first view of this stack)
            default:
                HubModePicker(model: model, inbox: model.inbox)
                    .padding(.horizontal, 10)
            }
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundColor(ReviewPalette.dim)
                TextField(filterPlaceholder, text: $model.filter)
                    .textFieldStyle(.plain)
                // A slot that stays while idle: the spinner used to narrow the field on every refresh.
                ZStack {
                    if model.loadingSessions {
                        RefreshingMark(showingCache: model.showingCachedSessions, what: "session list")
                    }
                }
                .frame(width: 16, height: 16)
                if model.mode == .sessions {
                    MenuButton(items: {
                        SessionGrouping.allCases.map { option in
                            .action(option.title, checked: option == mode) {
                                HubMainBusy.measure("sessions.grouping")
                                grouping = option.rawValue
                            }
                        }
                    }) {
                        Image(systemName: "rectangle.3.group")
                    }
                    .fixedSize()
                    .instantTooltip("Group sessions: \(mode.title.lowercased())")
                } else if model.mode == .work {
                    IconButton(systemName: "gearshape", tooltip: "Choose which project Work opens") {
                        FeatureSettingsLaunch.open(pageID: "\(HubSettingsPages.panesPageID)#work")
                    }
                }
            }
            .padding(.horizontal, 10)
            .frame(height: 30)
            .background(RoundedRectangle(cornerRadius: 8).stroke(ReviewPalette.hairline))
            .padding(.horizontal, 10)
            .padding(.top, 8)
            .padding(.bottom, 8)

            // A refresh that failed under a list still on screen: the rows are the last good read.
            if model.mode == .sessions, let failure = model.sessionsFailure, !model.sessions.isEmpty {
                FailureInline(failure, form: .compact, identifier: "sessions.refresh-failure") { model.loadSessions() }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 6)
            }

            // No `default`: the compiler names this switch for a new mode, which never lists sessions unnoticed.
            switch model.mode {
            case .worktrees:
                switch HubLayout.option("lists") {
                case "a": ListsSketchA.WorktreeList(model: model)
                case "b": ListsSketchB.WorktreeList(model: model)
                default:
                WorktreeListView(model: model)
                }
            case .prs:
                PRListView(model: model, prs: model.prs)
            case .inbox:
                // The rows are Hub/HubInbox.swift's; the keys step through the same order. Read at the press: this
                // view does not observe the Inbox.
                let sort = inboxSort
                ScrollViewReader { proxy in
                    Group {
                        switch HubLayout.option("lists") {
                        case "a": ListsSketchA.InboxQueue(model: model, inbox: model.inbox)
                        case "b": ListsSketchB.InboxTriage(model: model, inbox: model.inbox)
                        default:
                    InboxListView(model: model, inbox: model.inbox)
                        }
                    }
                        .modifier(SidebarArrowKeys(
                            ids: {
                                switch HubLayout.option("lists") {
                                case "b":
                                    return ListsSketchB.InboxTriage.keyRows(ListsSketchB.entries(model.inbox, filter: model.filter)).map(\.id)
                                case "a":
                                    // Option A lists questions, not sessions: its rows, in its order.
                                    let queue = ListsSketchA.queue(model.inbox, filter: model.filter)
                                    let current = ListsSketchA.current(queue, keyCardID: model.inbox.keyCardID)?.id
                                    return ListsSketchA.keyOrder(queue, showsQuiet: model.inbox.showsQuiet, current: current)
                                default:
                                    return Self.inboxKeyOrder(model.inbox, sort: sort, filter: model.filter)
                                }
                            },
                            selection: {
                                switch HubLayout.option("lists") {
                                case "b": return ListsSketchB.InboxPick.shared.railSelection
                                case "a":
                                    let queue = ListsSketchA.queue(model.inbox, filter: model.filter)
                                    return ListsSketchA.current(queue, keyCardID: model.inbox.keyCardID)?.id
                                default: return model.inbox.selectedID
                                }
                            },
                            select: { id in
                                switch HubLayout.option("lists") {
                                case "b":
                                    let rows = ListsSketchB.InboxTriage.keyRows(ListsSketchB.entries(model.inbox, filter: model.filter))
                                    if let row = rows.first(where: { $0.id == id }) { ListsSketchB.InboxPick.shared.select(row) }
                                case "a":
                                    if let entry = ListsSketchA.queue(model.inbox, filter: model.filter).first(where: { $0.id == id }) {
                                        ListsSketchA.pick(entry, inbox: model.inbox)
                                    }
                                default:
                                    model.inbox.selectedID = id
                                }
                            },
                            proxy: proxy, focused: $listFocused, focusOnClick: true))
                }
            case .timeline:
                // Up and Down pick the project above or below in the Projects filter (All, then each project).
                ScrollViewReader { proxy in
                    TimelineListView(model: model, timeline: model.timeline)
                        .modifier(SidebarArrowKeys(
                            ids: { [Self.allProjects] + model.timeline.projects.map(\.name) },
                            selection: { model.timeline.project ?? Self.allProjects },
                            select: { model.timeline.project = $0 == Self.allProjects ? nil : $0 },
                            proxy: proxy, focused: $listFocused, focusOnClick: true))
                }
            case .usage:
                // Hub UX wave 2 design sketches (Sketches/UsageSettingsSketch*.swift); nil draws the current list.
                switch HubLayout.option("usageSettings") {
                case "a": UsageSettingsSketchSidebarA(usage: model.usage)
                case "b": UsageSettingsSketchSidebarB(usage: model.usage, filter: model.filter)
                default: UsageListView(usage: model.usage, filter: model.filter)
                }
            case .work:
                WorkProjectsList(screen: model.work.screen, filter: model.filter, openProject: model.work.openProject,
                                 clearFilter: { model.filter = "" })
            case .ask:
                BrainSidebarView(model: model.ask.page, filter: model.filter)
            case .agents:
                AgentsListView(model: model, agents: model.agents)
            case .sessions:
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 2, pinnedViews: [.sectionHeaders]) {
                            // Hub/HubAgentProcs.swift: every agent session's process tree, orphans first.
                            AgentProcsEntry(model: model)
                                .id(AgentProcs.selectionID)
                            if model.sessions.isEmpty, model.loadingSessions {
                                SkeletonRows(count: 10, leading: .avatar)
                                    .skeletonShimmer()
                                    .accessibilityElement(children: .ignore)
                                    .accessibilityLabel("Loading sessions")
                            }
                            ForEach(sections, id: \.title) { section in
                                Section {
                                    if !(section.managed && prefs.collapsed.contains(section.title)) {
                                        let hidden = hideShared
                                            ? SessionRowHidden.shared(section.rows, projectInTitle: mode == .project || mode == .projectHarness)
                                            : (first: SessionRowHidden(), rest: SessionRowHidden())
                                        let firstID = section.rows.first?.id
                                        ForEach(section.rows) { session in
                                            let activity = SessionRowActivity(work: live.work[session.sessionId], isLive: session.isLive)
                                            let selected = session.id == model.selectedID
                                            SessionRowView(
                                                session: session, selected: selected, stuck: stuck.verdicts[session.sessionId], activity: activity,
                                                hidden: session.id == firstID ? hidden.first : hidden.rest
                                            ) {
                                                listFocused = true
                                                model.select(session.id)
                                            }
                                                .equatable()
                                                // The dot's state in words for VoiceOver; the label is the row's text.
                                                .accessibilityValue(Text(activity?.word ?? ""))
                                                .accessibilityAddTraits(selected ? .isSelected : [])
                                                .id(session.id)
                                                .swrFlash(model.changedSessions.contains(session.id), cornerRadius: 6)
                                                .transition(SWR.rowTransition)
                                        }
                                    }
                                } header: {
                                    if section.managed {
                                        GroupHeader(
                                            title: section.title,
                                            count: section.rows.count,
                                            prefs: prefs,
                                            allNames: sections.map(\.title),
                                            path: mode == .harness ? nil : section.rows.first.map { projectRoot(of: $0.cwd) }.flatMap { $0.isEmpty ? nil : $0 }
                                        )
                                    } else {
                                        PlainGroupHeader(title: section.title, count: section.rows.count)
                                    }
                                }
                            }
                            // The filter hid every session: say so, with the way back. Older matches may still show below.
                            if sections.isEmpty, !model.sessions.isEmpty, !model.filter.trimmed.isEmpty {
                                EmptyState(
                                    symbol: "line.3.horizontal.decrease.circle",
                                    text: "No session matches “\(model.filter.trimmed)”",
                                    actionTitle: "Clear filter"
                                ) { model.filter = "" }
                                .padding(.top, 8)
                            }
                            HubHistorySection(model: model, history: history, shown: Set(sections.flatMap(\.rows).map(\.sessionId)))
                        }
                        .padding(.bottom, 12)
                        .genScrollBars()
                    }
                    .modifier(SidebarArrowKeys(
                        ids: { [collapsed = prefs.collapsed] in Self.sessionKeyOrder(sections, collapsed: collapsed) },
                        selection: { model.selectedID },
                        select: { model.select($0) },
                        proxy: proxy, focused: $listFocused))
                }
                // Polls `tools hub stuck` (every 2 min) for the live sessions while this list shows; a new live set restarts it.
                .task(id: HubStuck.watched(model.sessions)) { await stuck.watch(HubStuck.watched(model.sessions)) }
            }
        }
        .hubSurface(.chrome)
        .task(id: model.mode == .sessions ? model.filter : "") {
            // Debounced: one history search per pause in typing, not per keystroke.
            let text = model.mode == .sessions ? model.filter : ""
            if !text.isEmpty {
                try? await Task.sleep(for: .milliseconds(450))
            }
            guard !Task.isCancelled else { return }
            history.search(text)
        }
    }
}

/// Up and Down move a sidebar list's selection while the list has the keyboard focus; a click on a row or Tab
/// gives it. A text field with the focus keeps its own arrows, since the keys reach this view only through its
/// focus. One step per press, no key repeat: each selection loads its pane, and a held key would start a load per
/// repeat. The rows stay where they are unless the new one is out of sight (no anchor, no animation).
struct SidebarArrowKeys: ViewModifier {
    /// The selectable rows in the order the list shows them, folded groups left out. Read at the press.
    let ids: () -> [String]
    /// Read at the press too: a list built in another file changes its selection without this view knowing.
    let selection: () -> String?
    let select: (String) -> Void
    var proxy: ScrollViewProxy?
    let focused: FocusState<Bool>.Binding
    /// A click anywhere in the list gives it the focus as well, for a list whose rows are built in another file and
    /// cannot set it themselves. The rows' own clicks still run.
    var focusOnClick = false

    func body(content: Content) -> some View {
        content
            .focusable()
            // The selected row is the focused look, as in the Agents list.
            .focusEffectDisabled()
            .focused(focused)
            .simultaneousGesture(TapGesture().onEnded { focused.wrappedValue = true }, including: focusOnClick ? .all : .subviews)
            .onKeyPress(.upArrow, phases: .down) { _ in move(-1) }
            .onKeyPress(.downArrow, phases: .down) { _ in move(1) }
    }

    private func move(_ step: Int) -> KeyPress.Result {
        let ids = ids()
        guard let first = ids.first, let last = ids.last else { return .ignored }
        let next: String
        if let current = selection(), let index = ids.firstIndex(of: current) {
            guard ids.indices.contains(index + step) else { return .handled }
            next = ids[index + step]
        } else {
            next = step > 0 ? first : last
        }
        select(next)
        proxy?.scrollTo(next)
        return .handled
    }
}

/// What a session row's dot means, in a word too: the dot alone said it in colour only (working and live are both
/// green, waiting is orange).
enum SessionRowActivity: Equatable {
    case working, waiting, live

    /// The open transcript's live follow outranks the list's own live rule (a warm cache, a recent write).
    init?(work: HubLiveActivityStore.Work?, isLive: Bool) {
        switch work {
        case .working: self = .working
        case .waiting: self = .waiting
        case nil:
            guard isLive else { return nil }
            self = .live
        }
    }

    var word: String {
        switch self {
        case .working: return "working"
        case .waiting: return "waiting"
        case .live: return "live"
        }
    }

    /// The same colours the open transcript's last row and header use.
    var color: Color {
        self == .waiting ? ReviewPalette.modified : ReviewPalette.added
    }

    /// Working and waiting print their word on the row: only the open, followed session has them, so few rows carry
    /// it. Live is every warm session; its dot stays the sign and VoiceOver reads the word.
    var showsWord: Bool { self != .live }
}

/// One session of the list, from values. Live (its row button, the provider tooltip) under the pointer or when
/// selected (`liveRow`); the same labels with no control at rest, so the 69-row list adds two responders, not 140,
/// to the accessibility walks a sidebar drag pays for (`PRRow` in Hub/HubPRs.swift, 2026-10-29).
/// The chips a session row leaves out because every row of its group shows the same one: three identical marks per
/// row said nothing (hub UX C8, Settings → Hub → Panes → Sessions list). The group's first row keeps them, so the list
/// still says the shared project or account once; a group titled by its project drops the project from every row.
struct SessionRowHidden: Equatable {
    var project = false
    var account = false
    var host = false

    /// What the first row and the rows after it leave out. A group of one shares nothing with another row.
    static func shared(_ rows: [HubSession], projectInTitle: Bool) -> (first: SessionRowHidden, rest: SessionRowHidden) {
        func same<T: Equatable>(_ value: (HubSession) -> T?) -> Bool {
            guard rows.count > 1, let first = rows.first.flatMap(value) else { return false }
            return rows.allSatisfy { value($0) == first }
        }
        let rest = SessionRowHidden(
            project: projectInTitle || same { $0.project },
            account: same { $0.account },
            host: same { $0.host?.badge }
        )
        return (SessionRowHidden(project: projectInTitle), rest)
    }
}

private struct SessionRowView: View, Equatable {
    let session: HubSession
    let selected: Bool
    var stuck: StuckVerdict?
    /// The dot: working or waiting from the open transcript's follow, else live from the list; nil for a quiet row.
    var activity: SessionRowActivity?
    var hidden = SessionRowHidden()
    let select: () -> Void

    static func == (a: SessionRowView, b: SessionRowView) -> Bool {
        a.session == b.session && a.selected == b.selected && a.stuck == b.stuck && a.activity == b.activity
            && a.hidden == b.hidden
    }

    var body: some View {
        let _ = RenderProbe.hit("sessions.row.body")
        let _ = RenderProbe.explaining ? Self._printChanges() : ()
        HStack(alignment: .top, spacing: 9) {
            ZStack(alignment: .bottomTrailing) {
                ProviderBadge(provider: session.provider)
                if let dotColor = activity?.color {
                    Circle()
                        .fill(dotColor)
                        .frame(width: 7, height: 7)
                        .overlay(Circle().stroke(ReviewPalette.sidebar, lineWidth: 1.5))
                        .offset(x: 3, y: 3)
                }
            }
            .padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                // The stuck badge sits by the title: on the meta line it squeezed the project and account to "Gene…".
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    // The selected row keeps the title's ending ("… wave 1b" against "… wave 1"), which tells similar
                    // sessions apart; its whole title is in the tooltip (hub UX C5).
                    Text(session.displayTitle)
                        .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                        .lineLimit(2)
                        .truncationMode(selected ? .middle : .tail)
                        .instantTooltip(selected ? session.displayTitle : "")
                    if let stuck {
                        Spacer(minLength: 0)
                        StuckBadge(verdict: stuck)
                    }
                }
                HStack(spacing: 6) {
                    if let project = session.project, !hidden.project {
                        Text(project).layoutPriority(-2)
                    }
                    if let account = session.account, !hidden.account {
                        Text(account)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Capsule().stroke(Color.white.opacity(0.15)))
                            .layoutPriority(-1)
                    }
                    if let host = session.host, !hidden.host {
                        Badge(host.badge, tooltip: host.id.map { "Ran in \(host.appName), thread \($0)" } ?? "Ran in \(host.appName)")
                    }
                    Spacer(minLength: 0)
                    if let activity, activity.showsWord {
                        // Whole, like the age; VoiceOver reads it from the row's value instead.
                        Text(activity.word)
                            .foregroundColor(activity.color)
                            .fixedSize()
                            .accessibilityHidden(true)
                    }
                    // Whole: the project and account truncate first, the age read "21 sec. a…" before.
                    LiveAgo(date: session.lastActivity, style: .brief).fixedSize()
                }
                .font(.system(size: 10.5))
                .foregroundColor(ReviewPalette.dim)
                .lineLimit(1)
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(selected ? Color.white.opacity(0.08) : Color.clear)
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(selected ? Color.accentColor.opacity(0.55) : Color.clear))
        )
        .padding(.horizontal, 6)
        .contentShape(Rectangle())
        .rowButton(select)
        .liveRow(selected: selected)
    }
}

/// The one session screen of Sessions and Agents mode: the transcript, Changes, Files and Decisions panes
/// on the selected session. The Agents mode passes `agent`: the transcript pane then shows that agent's
/// own file and the header its facts, while the other panes stay the lead session's.
struct SessionDetailView: View {
    var model: HubModel
    @ObservedObject private var repos = RepoFactsStore.shared
    @ObservedObject private var stuck = HubStuckStore.shared
    let session: HubSession
    var agent: AgentPaneContext?
    /// How many of the open panes fit side by side; nil until measured (then all are shown).
    @State private var fitting: Int?
    /// A pane that did not fit, shown as a drawer over the others from its rail.
    @State private var drawer: HubTab?
    @GenReduceMotion private var reduceMotion

    /// Opens or closes the drawer on the edge panels' curve; at once under Reduce Motion.
    private func setDrawer(_ tab: HubTab?) {
        GenMotion.perform(expanding: tab != nil, reduceMotion: reduceMotion) { drawer = tab }
    }

    /// The open panes, in order, that fit into `width` at their minimums; the rest become rails.
    /// The first pane always shows, however narrow the window.
    static func fittingCount(_ panes: [HubTab], width: CGFloat) -> Int {
        guard width > 0 else { return panes.count }
        var used: CGFloat = 0
        var count = 0
        for (index, tab) in panes.enumerated() {
            let railsLeft = CGFloat(panes.count - index - 1) * (PaneRail.width + 1)
            let divider: CGFloat = index == 0 ? 0 : 1
            guard count == 0 || used + divider + tab.minPaneWidth + railsLeft <= width else { break }
            used += divider + tab.minPaneWidth
            count += 1
        }
        return count
    }

    var body: some View {
        let _ = RenderProbe.hit("session.detail.body")
        let visible = model.tabOrder.filter { model.panes.contains($0) }
        let shown = Array(visible.prefix(fitting ?? visible.count))
        let railed = Array(visible.dropFirst(shown.count))
        VStack(spacing: 0) {
            header
            HStack(spacing: 0) {
                // One split view whatever the count: a pane that stays keeps its identity when another
                // opens or closes. A single pane used to be a different branch, so opening Files beside
                // the transcript made a new transcript, which loaded its page again and scrolled to the
                // latest turn (Martin, 2026-10-02: "when i open Files, the transcript always jumps").
                HSplitView {
                    ForEach(shown, id: \.self) { tab in
                        pane(tab)
                            .freezesWidthWhileResizing(heavy: tab == .transcript)
                            .frame(minWidth: tab.minPaneWidth, idealWidth: tab.idealPaneWidth, maxWidth: tab.maxPaneWidth, maxHeight: .infinity)
                    }
                }
                // The side panels' grip, target and cursor on the split's bare 1 pt dividers too.
                .overlay(PaneDividerGrips())
                // The split view too: its frame changing per window-resize step made the root
                // hosting view rebuild the key view loop each step (72 ms with two panes).
                .freezesWidthWhileResizing()
                // Panes with no room left fold to rails at the edge instead of being pushed out of
                // the window (at 900 pt the Files pane lay past the right edge, audit 2026-09-24).
                ForEach(railed, id: \.self) { tab in
                    Rectangle().fill(ReviewPalette.hairline).frame(width: 1)
                    PaneRail(tab: tab, open: drawer == tab) {
                        setDrawer(drawer == tab ? nil : tab)
                    }
                }
            }
            .overlay(alignment: .trailing) {
                if let tab = drawer, railed.contains(tab) {
                    pane(tab)
                        .frame(width: tab.idealPaneWidth)
                        .frame(maxHeight: .infinity)
                        .hubSurface(.content)
                        .overlay(alignment: .leading) { Rectangle().fill(ReviewPalette.hairline).frame(width: 1) }
                        .shadow(color: .black.opacity(0.45), radius: 18, x: -6)
                        .padding(.trailing, CGFloat(railed.count) * (PaneRail.width + 1))
                        // Slides in from its rail; under Reduce Motion it appears in place.
                        .transition(reduceMotion ? .opacity : .move(edge: .trailing).combined(with: .opacity))
                        .onExitCommand { setDrawer(nil) }
                }
            }
        }
        .environment(\.transcriptSubjectAbove, HubLayout.option("transcript") == "a" && agent?.node == nil)
        // Only the count is state: a resize step that keeps the same panes changes nothing here.
        .onGeometryChange(for: Int.self, of: { Self.fittingCount(visible, width: $0.size.width) }) { count in
            if fitting != count {
                HubPerf.log("session.panes fit \(count) of \(visible.count)")
                fitting = count
            }
        }
        .onChange(of: railed) { _, now in
            if let open = drawer, !now.contains(open) { drawer = nil }
        }
    }

    @ViewBuilder
    private func pane(_ tab: HubTab) -> some View {
        switch tab {
        case .transcript:
            if let agent, agent.node != nil {
                if let row = agent.transcriptRow {
                    HubTranscriptPane(session: row, onShowChange: { path, line in
                        model.showChange(path: path, line: line)
                    }, showsSidebar: model.panes.count == 1, agentChild: true)
                        .equatable()
                        .id(agent.key)
                } else {
                    Text("This agent has no transcript file")
                        .foregroundColor(ReviewPalette.dim)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            } else {
                // The previous session's transcript stays until the new one has laid out its rows (GenRenderSwap).
                GenRenderSwap(value: session, id: \.id) { shown, ready in
                    HubTranscriptPane(session: shown, onShowChange: { path, line in
                        model.showChange(path: path, line: line)
                    }, onOpenSubagent: { agent in
                        model.openSubagent(sessionId: shown.sessionId, agentId: agent.id)
                    }, showsSidebar: model.panes.count == 1, transcriptQuery: model.transcriptQuery)
                        .equatable()
                        .environment(\.genRenderReady, ready)
                }
            }
        case .changes:
            HubChangesPane(model: model)
        case .files:
            HubFilesPane(model: model)
        case .decisions:
            DecisionsView(model: model, inbox: model.inbox)
        }
    }

    /// Drag one button onto another and the two swap places (animated); the order is saved in
    /// `model.tabOrder` and the panes follow it.
    private var paneToggles: some View {
        HStack(spacing: 2) {
            ForEach(model.tabOrder, id: \.self) { tab in
                PaneToggle(tab: tab, model: model, badge: badge(for: tab))
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: 8).stroke(ReviewPalette.hairline))
        .hubLiquidGlass(glass, in: RoundedRectangle(cornerRadius: 8))
    }

    @Environment(\.hubGlass) private var glass

    /// A small count on the button: changed files, open decisions. `.pending` keeps the badge's place
    /// while there is no count yet, so the buttons do not move when the diff has loaded. The changed files show
    /// once, on Changes: Files lists the same changed files, and two badges with the same number read as two
    /// different counts (hub UX council, 2026-11-09).
    private func badge(for tab: HubTab) -> PaneBadge {
        switch tab {
        case .changes:
            let count = model.review?.files.count ?? 0
            return count > 0 ? .count(count) : .pending
        case .decisions: return .count(model.decisions.filter(\.isOpen).count)
        case .files, .transcript: return .none
        }
    }

    /// The first row sits in the window's title bar, right of the traffic lights and the title, so the
    /// panes start right under the title bar (Martin, 2026-09-28). Its empty part zooms and drags the
    /// window (`TitlebarHeader`, `.titlebarZone()` on the root, WindowTitlebar.swift).
    @ViewBuilder
    private var header: some View {
        if let agent, let node = agent.node {
            agentHeader(agent, node: node)
        } else if HubLayout.option("transcript") == "a" {
            // Hub UX wave 2: one subject header across every pane (Parts/Hub/Sketches/TranscriptSketchHubA.swift).
            TranscriptSketchSubjectHeader(model: model, session: session) { paneToggles }
        } else {
            sessionHeader
        }
    }

    /// An open agent: the way back to the lead, the agent's state, then the same pane buttons.
    private func agentHeader(_ agent: AgentPaneContext, node: AgentNode) -> some View {
        TitlebarHeader {
            HStack(spacing: 8) {
                AgentChildTitle(agents: agent.agents, parent: agent.parent, node: node)
                Spacer()

                paneToggles
                AgentCopyIdButton(model: model, node: node)
            }
        } details: {
            AgentChildDetails(agents: agent.agents, parent: agent.parent, node: node)
        }
    }

    private var sessionHeader: some View {
        TitlebarHeader(details: model.panes.contains(.transcript) ? nil : accountRow) {
            HStack(spacing: 10) {
                if !model.panes.contains(.transcript) {
                    Group {
                        ProviderBadge(provider: session.provider)
                        Text(session.displayTitle)
                            .font(.system(size: 15, weight: .semibold))
                            .lineLimit(1)
                        Circle()
                            .fill(session.isLive ? ReviewPalette.added : Color.white.opacity(0.25))
                            .frame(width: 7, height: 7)
                        Group {
                            if session.isLive {
                                Text("live")
                            } else {
                                LiveAgo(date: session.lastActivity, style: .brief) { "idle · \($0)" }
                            }
                        }
                            .font(.system(size: 11.5))
                            .foregroundColor(ReviewPalette.dim)
                    }
                    .titlebarLabel()
                    if let verdict = stuck.verdicts[session.sessionId] {
                        StuckBadge(verdict: verdict)
                    }
                }
                Spacer()
                if model.panes.contains(.transcript) {
                    // The account row below hides with the transcript open; the forecast stays in sight.
                    // In a narrow window it gives way first, before the pane buttons' titles.
                    HubForecastChip(account: session.account, provider: Harness(rawValue: session.provider)?.plugin)
                        .layoutPriority(-1)
                }

                paneToggles
                IconButton(systemName: "doc.richtext", tooltip: "Copy as Markdown (json2md): session, changes, decisions, recent turns") {
                    // The export answers in words only (HubMarkdownExport, Hub/HubWorktrees.swift): its tone is guessed.
                    Task { @MainActor in model.headerNotice = HubNotice(guessing: await model.exportSession(session)) }
                }
            }
        }
    }

    /// Under the title bar row while the transcript is closed (the transcript shows the same facts).
    private var accountRow: some View {
        HStack(spacing: 8) {
            chip("person.crop.circle", session.account ?? "no pin")
            HubForecastChip(account: session.account, provider: Harness(rawValue: session.provider)?.plugin)
            if let sessionModel = session.model {
                chip("cpu", sessionModel)
            }
            if !session.cwd.isEmpty {
                PathLabel(path: session.cwd)
                if let branch = HubSessionDetailHost.branch(of: session) {
                    let facts = repos.facts(for: session.cwd, pr: true)
                    ExternalLink(text: branch, url: HubSessionDetailHost.branchURL(branch, facts: facts), font: .system(size: 11))
                    // The folder's PR belongs to the branch checked out there now.
                    if facts?.branch == branch {
                        CompareLink(facts: facts)
                        PullRequestLink(facts: facts)
                    }
                }
            }
            if let totals = model.transcriptTotals {
                chip("sum", totals)
            }
            Button {
                PathOpener.copy(session.sessionId)
                model.post("Session id copied", .success)
            } label: {
                chip("number", String(session.sessionId.prefix(8)))
            }
            .buttonStyle(.genHoverPlain())
            .instantTooltip("Copy the full session id")
            Spacer()
        }
    }

    private func chip(_ icon: String, _ text: String) -> some View {
        HStack(spacing: 5) {
            Image(systemName: icon)
            Text(text).lineLimit(1).truncationMode(.middle)
        }
        .font(.system(size: 11))
        .foregroundColor(Color.white.opacity(0.7))
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(RoundedRectangle(cornerRadius: 6).fill(Color.white.opacity(0.05)))
    }
}

// MARK: - Decisions

// The session's Decisions pane lives in Hub/HubDecisionsPane.swift and draws the Inbox's card.

// MARK: - Pane toggle

/// A pane button's count: none for a pane that never has one, a placeholder while there is no count.
enum PaneBadge: Equatable {
    case none
    case pending
    case count(Int)
}

/// One pane button: click shows or hides the pane (option-click: only this one); drag it onto
/// another button and the two swap places. The target glows while something hovers over it.
private struct PaneToggle: View {
    let tab: HubTab
    var model: HubModel
    let badge: PaneBadge
    @State private var targeted = false
    @GenReduceMotion private var reduceMotion

    var body: some View {
        dragAndDrop(button)
    }

    private var badgeText: String {
        if case .count(let count) = badge {
            return "\(count)"
        }

        return "·"
    }

    private var button: some View {
        let open = model.panes.contains(tab)
        // lint-rules-ignore: short list (4 rows, one per HubTab case: the pane bar never grows)
        return Button {
            // The click's own event, not the keyboard's current state: a synthetic option-click
            // (tools control act --modifiers alt) carries the flag only on the event.
            model.togglePane(tab, only: (NSApp.currentEvent?.modifierFlags ?? NSEvent.modifierFlags).contains(.option))
        } label: {
            HStack(spacing: 5) {
                Image(systemName: tab.symbol).font(.system(size: 11))
                // The semibold width is always reserved: an open pane's bolder title used to move every
                // button to its left.
                ZStack(alignment: .leading) {
                    Text(tab.title).font(.system(size: 12, weight: .semibold)).hidden()
                    Text(tab.title).font(.system(size: 12, weight: open ? .semibold : .regular))
                }
                if badge != .none {
                    // Three digits wide from the start, "·" until the count is known: the diff's file
                    // count arriving no longer pushes the other buttons aside.
                    Text(verbatim: badgeText)
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .frame(minWidth: 19)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Capsule().fill(Color.white.opacity(open ? 0.16 : 0.08)))
                        .opacity(badge == .pending ? 0.5 : 1)
                }
            }
            .foregroundColor(open ? Color.white : ReviewPalette.dim)
            .padding(.horizontal, 9)
            .frame(height: 24)
            .background(RoundedRectangle(cornerRadius: 6).fill(open ? Color.white.opacity(0.14) : Color.clear))
            .overlay(
                RoundedRectangle(cornerRadius: 6)
                    .strokeBorder(ReviewPalette.renamed, lineWidth: 1.5)
                    .opacity(targeted ? 1 : 0)
            )
            // Under Reduce Motion the drop target keeps its size and its outline appears at once.
            .scaleEffect(targeted && !reduceMotion ? 1.06 : 1)
            .animation(reduceMotion ? nil : .snappy(duration: 0.18), value: targeted)
        }
        .buttonStyle(.genHoverPlain())
        .instantTooltip((open
            ? "Hide the \(tab.title) pane · option-click: only this one · drag onto another to swap"
            : "Show the \(tab.title) pane · option-click: only this one · drag onto another to swap")
            + (badgeMeaning.map { "\n\($0)" } ?? ""))
        .accessibilityValue(Text(badgeMeaning ?? ""))
    }

    /// What the badge counts, in words: the tooltip and VoiceOver say it, the badge alone is a bare number.
    private var badgeMeaning: String? {
        guard case .count(let count) = badge else { return nil }
        switch tab {
        case .changes: return Plural.count(count, "changed file")
        case .decisions: return Plural.count(count, "open decision")
        case .files, .transcript: return nil
        }
    }

    private func dragAndDrop(_ view: some View) -> some View {
        view.draggable(tab.rawValue) {
            Label(tab.title, systemImage: tab.symbol)
                .font(.system(size: 12, weight: .semibold))
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(Capsule().fill(ReviewPalette.renamed.opacity(0.85)))
                .foregroundColor(.white)
        }
        .dropDestination(for: String.self) { items, _ in
            guard let dragged = items.first, let from = HubTab(rawValue: dragged) else { return false }
            // A drop release may settle with a spring; under Reduce Motion the two swap at once.
            if reduceMotion {
                var instant = Transaction()
                instant.disablesAnimations = true
                withTransaction(instant) { model.swapTabs(from, tab) }
            } else {
                withAnimation(.spring(response: 0.32, dampingFraction: 0.78)) {
                    model.swapTabs(from, tab)
                }
            }
            return true
        } isTargeted: { inside in
            targeted = inside
        }
    }
}
