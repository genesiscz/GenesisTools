import AppKit
import Combine
import GenesisKitFixtures
import GenesisKitTestSupport
import SwiftUI
import Vision
import XCTest
@testable import GenesisKitBase
@testable import GenesisKit

/// The Tasks module's tick, create and edit paths, and the inbox pieces of the 2026-10-10 polish.
@MainActor
final class WidgetTasksPolishTests: XCTestCase {
    private func task(_ id: String = "t_1_fixture", state: String = "open", revision: Int = 1,
                      title: String = "Water the plants") -> WidgetTask {
        WidgetTask(id: id, number: 1, title: title, summary: title, truncated: false, revision: revision, state: state,
                   updatedTs: "2026-01-01T10:00:00.000Z", blocking: false, owner: nil, sessionId: "fixture",
                   provider: "codex", sessionTitle: "Fixture session",
                   sourceContext: WidgetSourceContext(sessionId: "fixture", agent: "codex", project: "Fixture"))
    }

    private func snapshot(_ tasks: [WidgetTask]) throws -> Data {
        try JSONEncoder().encode(WidgetTaskSnapshot(tasks: tasks, total: tasks.count,
            activeCount: tasks.filter { ["open", "acknowledged"].contains($0.state) }.count, truncated: false,
            sourcePath: "/fixture/tasks/decisions.jsonl", sourceStamp: "fixture", projects: ["Fixture"],
            sessions: [.init(id: "codex:fixture", title: "Fixture session")]))
    }

    private func saved(_ task: WidgetTask, action: String) throws -> Data {
        try JSONEncoder().encode(WidgetTaskSaved(task: task, receipt: .init(
            id: task.id, action: action, state: task.state, revision: task.revision, at: task.updatedTs, saved: true)))
    }

    private func updated(_ before: WidgetTask, to state: String, action: String, at: String) throws -> Data {
        var after = before
        after.state = state
        after.updatedTs = at
        return try JSONEncoder().encode(WidgetTaskUpdate(task: after, receipt: .init(
            id: before.id, action: action, from: before.state, state: state, revision: before.revision, at: at,
            saved: true)))
    }

    private func settled(_ store: WidgetTasksStore, timeout: TimeInterval = 3) async {
        let deadline = Date().addingTimeInterval(timeout)
        while (store.isMutating || store.isLoading || store.isCreating) && Date() < deadline {
            try? await Task.sleep(for: .milliseconds(10))
        }
        XCTAssertFalse(store.isMutating || store.isLoading || store.isCreating, "store did not settle in time")
    }

    /// Work-items P8: the snapshot's counts per project show under the header, follow the project filter, and a
    /// project with nothing to count is left out.
    func testTheWorkCountsShowUnderTheHeaderAndFollowTheProjectFilter() async throws {
        let first = task()
        var snap = WidgetTaskSnapshot(tasks: [first], total: 1, activeCount: 1, truncated: false,
            sourcePath: "/fixture/work/work.db-wal", sourceStamp: "store:1", projects: ["Fixture", "Other"],
            sessions: [.init(id: "codex:fixture", title: "Fixture session")])
        snap.work = [
            .init(project: "Fixture", spotted: 7, reopened: 1, held: 0),
            .init(project: "Other", spotted: 2, reopened: 0, held: 3),
            .init(project: "Quiet", spotted: 0, reopened: 0, held: 0),
        ]
        let data = try JSONEncoder().encode(snap)
        let store = WidgetTasksStore(request: { _ in data })
        store.refresh(force: true)
        await settled(store)
        XCTAssertEqual(store.workCounts.map(\.project), ["Fixture", "Other"])
        XCTAssertEqual(store.workCounts.first?.summary, "7 spotted · 1 reopened")
        XCTAssertEqual(store.workCounts.last?.summary, "2 spotted · 3 held links")

        let all = try renderTasks(WidgetTasksModuleView(store: store, presentation: .preview).frame(width: 432),
                                  name: "widget-tasks-work-counts")
        XCTAssertTrue(all.contains("7 spotted"), all)
        XCTAssertTrue(all.contains("2 spotted"), all)
        XCTAssertFalse(all.contains("Quiet"), all)

        store.project = "Other"
        await settled(store)
        XCTAssertEqual(store.workCounts.map(\.project), ["Other"])

        // A snapshot from before the store (no `work` key) decodes and shows no line.
        let old = Data(#"{"tasks":[],"total":0,"activeCount":0,"truncated":false,"sourcePath":"/x","sourceStamp":"s","projects":[],"sessions":[]}"#.utf8)
        XCTAssertNil(try JSONDecoder().decode(WidgetTaskSnapshot.self, from: old).work)
    }

    func testWorkOnlyProjectsAndTheWholeMatchingCountSurviveThePreviewLimit() async throws {
        var snap = WidgetTaskSnapshot(tasks: (0..<4).map { task("t_\($0)_fixture") }, total: 250,
                                      activeCount: 250, truncated: true, sourcePath: "/fixture/tasks.jsonl",
                                      sourceStamp: "fixture", projects: [], sessions: [])
        snap.work = [.init(project: "Studio & Tools", spotted: 1, reopened: 0, held: 1)]
        let data = try JSONEncoder().encode(snap)
        let store = WidgetTasksStore(request: { _ in data })
        defer { store.stop() }
        store.refresh()
        await settled(store)
        XCTAssertEqual(store.remainingPreviewCount, 246)
        XCTAssertEqual(store.projects, ["Studio & Tools"])
        let url = WidgetWorkLink.project("Studio & Tools")
        XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
                       [URLQueryItem(name: "work-project", value: "Studio & Tools")])
    }

    /// A failed change of a task in a session's inbox card is the shared failure row (Details, Report a bug), as the
    /// hub's task card draws it, never red text.
    func testATaskErrorInASessionCardIsAFailureRow() async throws {
        let open = task()
        let store = WidgetTasksStore(request: { args in
            if args.first == "update" { throw ToolsBridgeError.refused("The ledger is busy.") }
            return try self.snapshot([open])
        })
        defer { store.stop() }
        store.perform(.complete, on: open)
        await settled(store)
        XCTAssertNotNil(store.error(for: open))
        let key = "local:codex:fixture:"
        let card = WidgetCard(task: open, id: "todo:" + open.id, kind: "todo", sessionKey: key, sourceId: open.id,
                              at: Date().timeIntervalSince1970 * 1000, title: open.title, body: "", status: "open",
                              choices: [], attachments: [], refs: [], read: false)
        let session = WidgetSession(key: key, target: .init(hostId: "local", provider: "codex", sessionId: "fixture",
                                                            sourceHome: "", cwd: "/fixture"),
                                    title: "Fixture session", project: "Fixture", activityAt: 5000, status: "idle",
                                    pinned: false, visible: true, hiddenByFilter: false)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "widget.fixture." + UUID().uuidString))
        let model = WidgetModel(binaryPath: "/usr/bin/true",
            stateRoot: FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString).path,
            defaults: defaults, appearance: NativeSettingsAppearance(defaults: defaults,
                notificationNamespace: UUID().uuidString, observeExternalChanges: false))
        defer { model.stop() }
        var state = WidgetState(version: 1, revision: 1, preferences: .hubDefaults, assets: [:], drafts: [:], outgoing: [])
        state.selectedKey = key
        var snapshot = WidgetSnapshot(notifications: .empty, version: 1, state: state, sessions: [session],
                                      cards: [card], manifests: [:], errors: [])
        snapshot.selectedKey = key
        model.receive([try XCTUnwrap(String(bytes: try JSONEncoder().encode(snapshot), encoding: .utf8))])
        model.taskActions = store
        let shown = try XCTUnwrap(model.cards.first)
        model.openCard(shown)
        let lines = try WidgetInboxRender.draw(LiveWidgetView(model: model, edge: .right, embedded: true),
                                               size: CGSize(width: 420, height: 640)).joined(separator: " ")
        XCTAssertTrue(lines.contains("Dismiss"), "the card draws the task's actions: \(lines)")
        XCTAssertTrue(lines.contains("Details"), lines)
    }

    private func renderTasks<V: View>(_ view: V, name: String) throws -> String {
        let renderer = ImageRenderer(content: view.padding(10).background(Color.black).environment(\.colorScheme, .dark))
        renderer.scale = 2
        let image = try XCTUnwrap(renderer.cgImage)
        if let folder = ProcessInfo.processInfo.environment["TASKS_SNAPSHOT_DIR"] {
            let url = URL(fileURLWithPath: folder).appendingPathComponent("\(name).png")
            let destination = try XCTUnwrap(CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil))
            CGImageDestinationAddImage(destination, image, nil)
            XCTAssertTrue(CGImageDestinationFinalize(destination))
        }
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.usesLanguageCorrection = false
        try recognizeText(in: image, with: request)
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }

    func testClaimedHandoffsRenderFoldedExpandedAndHiddenInTasks() async throws {
        let wire = Data(#"""
        {"tasks":[],"total":0,"activeCount":0,"truncated":false,"sourcePath":"/fixture/work/work.db-wal",
         "sourceStamp":"store:1","projects":["App"],"sessions":[{"id":"codex:s-a","title":"Release session"}],
         "claimedHandoffs":[{"id":"h_release1","project":"App","title":"Prepare the release",
         "claimants":[{"sessionId":"s-a","harness":"codex","title":"Release session"}],
         "members":[{"id":"w_notes001","slot":"t1","title":"Write release notes","state":"done"},
                    {"id":"w_build001","slot":"t2","title":"Check the build","state":"active"}]}]}
        """#.utf8)
        let store = WidgetTasksStore(request: { _ in wire })
        defer { store.stop() }
        store.refresh()
        await settled(store)

        let folded = try renderTasks(WidgetTasksModuleView(store: store, presentation: .preview).frame(width: 432),
                                     name: "widget-handoffs-folded")
        for word in ["Claimed handoffs", "Prepare the release", "App", "2 tasks", "Release session"] {
            XCTAssertTrue(folded.contains(word), folded)
        }
        XCTAssertFalse(folded.contains("Write release notes"), folded)

        let expanded = try renderTasks(WidgetTasksModuleView(store: store, presentation: .preview, handoffDisplay: .expanded)
            .frame(width: 432), name: "widget-handoffs-expanded")
        for word in ["Write release notes", "Done", "Check the build", "Active"] {
            XCTAssertTrue(expanded.contains(word), expanded)
        }

        let hidden = try renderTasks(WidgetTasksModuleView(store: store, presentation: .preview, handoffDisplay: .hidden)
            .frame(width: 432), name: "widget-handoffs-hidden")
        XCTAssertTrue(hidden.contains("Tasks"), hidden)
        XCTAssertFalse(hidden.contains("Prepare the release"), hidden)
    }

    func testTheHandoffShowsEveryClaimantAtTheWidgetsNarrowWidth() throws {
        let handoff = WidgetClaimedHandoff(id: "h_fixture", project: "Build and release automation",
                                           title: "Prepare the release", claimants: [
                                               .init(title: "Archive verification session"), .init(title: "Signing review"),
                                           ], members: [])
        let text = try renderTasks(WidgetClaimedHandoffSection(handoffs: [handoff], initiallyExpanded: false)
            .frame(width: 288), name: "widget-handoff-narrow")
        for word in ["verification", "Signing", "review", "0 tasks"] {
            XCTAssertTrue(text.contains(word), text)
        }
    }

    /// Send a window-local click to the real member row. Vision locates its text so the same test can
    /// press the old static row and the new button, without moving the pointer or opening the hub.
    func testTaskRowAsksForWorkWithItsItemID() async throws {
        let handoff = try JSONDecoder().decode(WidgetClaimedHandoff.self, from: Data(#"""
            {"id":"h_release1","project":"App","title":"Prepare the release","claimants":[],
             "members":[{"id":"w_build001","slot":"t2","title":"Inspect the archive","state":"active",
                         "acceptance":"The archive contains the receipt."}]}
            """#.utf8))
        var snap = WidgetTaskSnapshot(tasks: [], total: 0, activeCount: 0, truncated: false,
                                      sourcePath: "/fixture/work.db", sourceStamp: "fixture", projects: ["App"], sessions: [])
        snap.claimedHandoffs = [handoff]
        snap.work = [.init(project: "Design & build", spotted: 7, reopened: 0, held: 0)]
        let data = try JSONEncoder().encode(snap)
        let store = WidgetTasksStore(request: { _ in data })
        defer { store.stop() }
        store.refresh()
        await settled(store)
        var urls: [URL] = []
        let opened = expectation(description: "The task button requested a URL")
        let projectOpened = expectation(description: "The project count opened its own project")
        let card = WidgetTasksModuleView(store: store, presentation: .preview, handoffDisplay: .expanded)
            .frame(width: 432, height: 300, alignment: .top)
            .environment(\.openURL, OpenURLAction { url in
                urls.append(url)
                if URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.name == "work-project" {
                    projectOpened.fulfill()
                } else { opened.fulfill() }
                return .handled
            })
            .background(Color.black).environment(\.colorScheme, .dark)
        let drawn = try renderTasks(card, name: "widget-work-linked")
        XCTAssertTrue(drawn.contains("Inspect the archive"), drawn)
        let host = NSHostingView(rootView: card)
        let window = NSPanel(contentRect: NSRect(x: -10000, y: -10000, width: 432, height: 300),
                             styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = host
        window.order(.below, relativeTo: 0)
        defer { window.close() }
        window.displayIfNeeded()
        host.layoutSubtreeIfNeeded()
        let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: bitmap)
        let ocr = VNRecognizeTextRequest()
        ocr.recognitionLevel = .accurate
        ocr.usesLanguageCorrection = false
        try recognizeText(in: XCTUnwrap(bitmap.cgImage), with: ocr)
        func click(_ label: String) throws {
            let line = try XCTUnwrap(ocr.results?.first { $0.topCandidates(1).first?.string.contains(label) == true })
            let location = NSPoint(x: line.boundingBox.midX * host.bounds.width, y: line.boundingBox.midY * host.bounds.height)
            func mouse(_ type: NSEvent.EventType) throws -> NSEvent {
                try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                    eventNumber: 0, clickCount: 1, pressure: 1))
            }
            window.sendEvent(try mouse(.leftMouseDown))
            window.sendEvent(try mouse(.leftMouseUp))
        }
        try click("Inspect the archive")
        await fulfillment(of: [opened], timeout: 2)
        let url = try XCTUnwrap(urls.first)
        XCTAssertEqual(urls.count, 1)
        XCTAssertEqual(url.scheme, "genesis-tools")
        XCTAssertEqual(url.host, "hub")
        XCTAssertEqual(URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
                       [URLQueryItem(name: "work", value: "w_build001")])
        try click("7 spotted")
        await fulfillment(of: [projectOpened], timeout: 2)
        XCTAssertEqual(urls.last, WidgetWorkLink.project("Design & build"))
    }

    func testATickShowsAtOnceRunsBesideAnotherAndStaysVisibleWithUndo() async throws {
        let first = task()
        let second = task("t_2_fixture", title: "Feed the cat")
        var ledger = [first, second]
        var released: [String: CheckedContinuation<Void, Never>] = [:]
        var calls: [[String]] = []
        let store = WidgetTasksStore(request: { @MainActor args in
            calls.append(args)
            if args.first == "update", let id = args.dropFirst().first {
                await withCheckedContinuation { released[id] = $0 }
                let before = ledger.first { $0.id == id }!
                let target = args[args.firstIndex(of: "--action")! + 1] == "complete" ? "implemented" : "open"
                let at = "2026-01-01T10:00:0\(target == "open" ? 2 : 1).000Z"
                ledger = ledger.map { $0.id == id ? { var t = $0; t.state = target; t.updatedTs = at; return t }($0) : $0 }
                return try self.updated(before, to: target, action: args[args.firstIndex(of: "--action")! + 1], at: at)
            }
            // As the CLI: `--scope all` (the recent rows' reread) returns every state.
            return try self.snapshot(args.contains("all") ? ledger : ledger.filter { ["open", "acknowledged"].contains($0.state) })
        })
        defer { store.stop() }
        store.visibilityChanged(.expanded)
        await settled(store)
        XCTAssertEqual(store.tasks.map(\.id), [first.id, second.id])

        store.perform(.complete, on: first)
        store.perform(.complete, on: second)
        XCTAssertEqual(store.shownState(first), "implemented", "the tick shows before the ledger answers")
        XCTAssertEqual(store.mutatingIDs, [first.id, second.id], "two tasks are saved side by side")
        for _ in 0 ..< 400 where released.count < 2 { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(released.count, 2, "both updates reached the ledger")
        released.values.forEach { $0.resume() }
        released = [:]
        await settled(store)

        XCTAssertTrue(store.tasks.isEmpty, "completed tasks leave the Active list")
        XCTAssertEqual(Set(store.recent.map(\.id)), [first.id, second.id], "and stay on screen to undo")
        XCTAssertEqual(store.undo?.action, .reopen)
        let undo = try XCTUnwrap(store.undo)
        store.perform(undo.action, on: undo.task)
        for _ in 0 ..< 400 where released.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertFalse(released.isEmpty, "the undo reached the ledger")
        released.values.forEach { $0.resume() }
        await settled(store)
        XCTAssertFalse(store.recent.contains { $0.id == undo.task.id }, "an undone task returns to the list")
        XCTAssertTrue(store.tasks.contains { $0.id == undo.task.id })
        XCTAssertEqual(calls.filter { $0.first == "update" }.count, 3)
    }

    func testARecentRowFollowsLaterLedgerChangesAndLeavesWhenItIsGone() async throws {
        let done = "2026-01-01T10:00:01.000Z"
        var ledger = [task()]
        let store = WidgetTasksStore(request: { @MainActor args in
            if args.first == "update", let id = args.dropFirst().first {
                let before = ledger.first { $0.id == id }!
                ledger = ledger.map { $0.id == id ? { var t = $0; t.state = "implemented"; t.updatedTs = done; return t }($0) : $0 }
                return try self.updated(before, to: "implemented", action: "complete", at: done)
            }
            return try self.snapshot(args.contains("all") ? ledger : ledger.filter { ["open", "acknowledged"].contains($0.state) })
        })
        defer { store.stop() }
        func until(_ condition: () -> Bool) async throws {
            for _ in 0 ..< 300 where !condition() { try await Task.sleep(for: .milliseconds(10)) }
            XCTAssertTrue(condition(), "condition never became true")
        }
        store.visibilityChanged(.expanded)
        await settled(store)
        store.perform(.complete, on: ledger[0])
        await settled(store)
        XCTAssertEqual(store.recent.map(\.state), ["implemented"], "a ticked task stays on screen to undo")
        XCTAssertNotNil(store.undo)

        // Another surface dismisses it: the row shows that version, and the undo of the old one goes.
        ledger[0].state = "dismissed"
        ledger[0].updatedTs = "2026-01-01T10:05:00.000Z"
        store.sourceChanged()
        try await until { store.recent.first?.state == "dismissed" }
        XCTAssertNil(store.undo, "an undo against the old version would be refused by the ledger")

        // Then it is deleted from the ledger: the row leaves.
        ledger = []
        store.sourceChanged()
        try await until { store.recent.isEmpty }
    }

    func testAnInProgressTaskTickedDoneGoesBackToInProgressByUndoAndByItsBox() async throws {
        let first = task(state: "acknowledged")
        let second = task("t_2_fixture", state: "acknowledged", title: "Feed the cat")
        var ledger = [first, second]
        var updates: [(action: String, state: String, updatedAt: String)] = []
        var clock = 0
        let targets = ["complete": "implemented", "reopen": "open", "acknowledge": "acknowledged"]
        let store = WidgetTasksStore(request: { @MainActor args in
            if args.first == "update", let id = args.dropFirst().first {
                let value = { (flag: String) in args[args.firstIndex(of: flag)! + 1] }
                let action = value("--action")
                updates.append((action, value("--state"), value("--updated-at")))
                let before = ledger.first { $0.id == id }!
                let target = targets[action]!
                clock += 1
                let at = "2026-01-01T10:00:0\(clock).000Z"
                ledger = ledger.map { $0.id == id ? { var t = $0; t.state = target; t.updatedTs = at; return t }($0) : $0 }
                return try self.updated(before, to: target, action: action, at: at)
            }
            // As the CLI: `--scope all` (the recent rows' reread) returns every state.
            return try self.snapshot(args.contains("all") ? ledger : ledger.filter { ["open", "acknowledged"].contains($0.state) })
        })
        defer { store.stop() }
        store.visibilityChanged(.expanded)
        await settled(store)

        store.perform(.complete, on: first)
        await settled(store)
        let undo = try XCTUnwrap(store.undo, "a task done from in progress offers Undo")
        XCTAssertEqual(undo.action, .reopen)
        XCTAssertEqual(undo.then, .acknowledge)
        store.perform(undo.action, on: undo.task, then: undo.then)
        for _ in 0 ..< 400 where ledger.first?.state != "acknowledged" { try await Task.sleep(for: .milliseconds(5)) }
        await settled(store)
        XCTAssertEqual(updates.map(\.action), ["complete", "reopen", "acknowledge"])
        guard updates.count == 3 else {
            XCTFail("the undo sent \(updates.count - 1) updates, not 2")
            return
        }
        XCTAssertEqual(updates[2].state, "open")
        XCTAssertEqual(updates[2].updatedAt, "2026-01-01T10:00:02.000Z",
                       "the second step goes against the version the first one returned")
        XCTAssertEqual(store.tasks.first { $0.id == first.id }?.state, "acknowledged", "back in progress, not open")

        // The "Just changed" row's box does the same.
        store.perform(.complete, on: second)
        await settled(store)
        let row = try XCTUnwrap(store.recent.first { $0.id == second.id })
        store.toggle(row)
        for _ in 0 ..< 400 where ledger.last?.state != "acknowledged" { try await Task.sleep(for: .milliseconds(5)) }
        await settled(store)
        XCTAssertEqual(updates.suffix(3).map(\.action), ["complete", "reopen", "acknowledge"])
        XCTAssertEqual(store.tasks.first { $0.id == second.id }?.state, "acknowledged")
    }

    func testARowAnotherSurfaceChangedIsNotUndoneAsThisStoresTick() async throws {
        var ledger = [task(state: "acknowledged")]
        var actions: [String] = []
        let targets = ["complete": "implemented", "reopen": "open", "acknowledge": "acknowledged"]
        let store = WidgetTasksStore(request: { @MainActor args in
            if args.first == "update", let id = args.dropFirst().first {
                let action = args[args.firstIndex(of: "--action")! + 1]
                actions.append(action)
                let before = ledger.first { $0.id == id }!
                let target = targets[action]!
                let at = "2026-01-01T10:00:0\(actions.count).000Z"
                ledger = ledger.map { $0.id == id ? { var t = $0; t.state = target; t.updatedTs = at; return t }($0) : $0 }
                return try self.updated(before, to: target, action: action, at: at)
            }
            return try self.snapshot(args.contains("all") ? ledger : ledger.filter { ["open", "acknowledged"].contains($0.state) })
        })
        defer { store.stop() }
        store.visibilityChanged(.expanded)
        await settled(store)
        store.perform(.complete, on: ledger[0])
        await settled(store)
        XCTAssertEqual(store.recent.map(\.state), ["implemented"])

        // Another surface dismisses it after this store's tick; the row shows that version.
        ledger[0].state = "dismissed"
        ledger[0].updatedTs = "2026-01-01T10:05:00.000Z"
        store.sourceChanged()
        for _ in 0 ..< 300 where store.recent.first?.state != "dismissed" { try await Task.sleep(for: .milliseconds(10)) }
        let row = try XCTUnwrap(store.recent.first { $0.state == "dismissed" })

        // Its box reopens the dismissed task like any finished row; it does not undo the tick back to in progress.
        store.toggle(row)
        for _ in 0 ..< 400 where ledger[0].state == "dismissed" { try await Task.sleep(for: .milliseconds(5)) }
        await settled(store)
        for _ in 0 ..< 60 where actions.count < 3 { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(actions, ["complete", "reopen"])
        XCTAssertEqual(ledger[0].state, "open")
    }

    func testAChangeAnsweringAfterTheViewChangedAddsNoRowToTheViewShownNow() async throws {
        let first = task()
        let second = task("t_2_fixture", title: "Feed the cat")
        var ledger = [first, second]
        var released: [String: CheckedContinuation<Void, Never>] = [:]
        let store = WidgetTasksStore(request: { @MainActor args in
            if args.first == "update", let id = args.dropFirst().first {
                await withCheckedContinuation { released[id] = $0 }
                let before = ledger.first { $0.id == id }!
                let at = "2026-01-01T10:00:01.000Z"
                ledger = ledger.map { $0.id == id ? { var t = $0; t.state = "implemented"; t.updatedTs = at; return t }($0) : $0 }
                return try self.updated(before, to: "implemented", action: "complete", at: at)
            }
            return try self.snapshot(args.contains("all") ? ledger : ledger.filter { ["open", "acknowledged"].contains($0.state) })
        })
        defer { store.stop() }
        store.visibilityChanged(.expanded)
        await settled(store)

        // Ticked in the Fixture project, answered after the user switched to another project.
        store.perform(.complete, on: first)
        for _ in 0 ..< 400 where released[first.id] == nil { try await Task.sleep(for: .milliseconds(5)) }
        _ = try XCTUnwrap(released[first.id], "the tick reached the ledger")
        store.project = "Elsewhere"
        released.removeValue(forKey: first.id)?.resume()
        await settled(store)
        XCTAssertFalse(store.recent.contains { $0.id == first.id }, "no row from another project's view")

        // Ticked, answered while the module is hidden.
        store.project = ""
        await settled(store)
        store.perform(.complete, on: second)
        for _ in 0 ..< 400 where released[second.id] == nil { try await Task.sleep(for: .milliseconds(5)) }
        _ = try XCTUnwrap(released[second.id], "the tick reached the ledger")
        store.visibilityChanged(nil)
        released.removeValue(forKey: second.id)?.resume()
        await settled(store)
        XCTAssertTrue(store.recent.isEmpty, "a hidden module gets no rows back")
    }

    func testAnUnreadableCreateResponseWarnsThatTheTaskMayAlreadyBeSaved() async {
        let store = WidgetTasksStore(request: { _ in Data("{}".utf8) })
        defer { store.stop() }
        store.draft.title = "Keep this draft"
        store.create()
        await settled(store)
        XCTAssertEqual(store.error, "The task response could not be read. Refresh to confirm whether it was saved before trying again.")
        XCTAssertEqual(store.draft.title, "Keep this draft")
        XCTAssertNil(store.receipt)
    }

    func testCreateSendsTheDraftClearsItsTextAndWidensFiltersThatWouldHideTheTask() async throws {
        var created = task("t_3_fixture", title: "Review the draft")
        created.summary = "Read it twice."
        var calls: [[String]] = []
        let store = WidgetTasksStore(request: { @MainActor args in
            calls.append(args)
            if args.first == "create" { return try self.saved(created, action: "create") }
            return try self.snapshot(args.contains("completed") ? [] : [created])
        })
        defer { store.stop() }
        store.visibilityChanged(.expanded)
        store.scope = "completed"
        await settled(store)
        store.draft.title = "  Review the draft "
        store.draft.details = "Read it twice."
        store.draft.session = "codex:fixture"
        store.draft.sessionTitle = "Fixture session"
        store.draft.project = "Fixture"
        store.create()
        await settled(store)
        XCTAssertEqual(calls.first { $0.first == "create" }, ["create", "--json", "--title", "Review the draft",
            "--details", "Read it twice.", "--session", "codex:fixture", "--session-title", "Fixture session",
            "--project", "Fixture"])
        XCTAssertEqual(store.draft.title, "")
        XCTAssertEqual(store.draft.details, "")
        XCTAssertEqual(store.draft.session, "codex:fixture", "the session stays for the next task")
        XCTAssertEqual(store.scope, "active", "a new task never lands in a view that hides it")
        XCTAssertEqual(store.tasks.map(\.id), [created.id])
        XCTAssertEqual(store.receipt, "Added: Review the draft")

        store.draft.title = "   "
        store.create()
        XCTAssertFalse(store.isCreating, "a blank title is never sent")
    }

    func testEditCarriesTheShownVersionAndOnlyOpenTasksAreEditable() async throws {
        let original = task()
        var edited = original
        edited.title = "Water every plant"
        edited.revision = 2
        var calls: [[String]] = []
        let store = WidgetTasksStore(request: { @MainActor args in
            calls.append(args)
            if args.first == "edit" { return try self.saved(edited, action: "edit") }
            return try self.snapshot([edited])
        })
        defer { store.stop() }
        store.edit(original, title: "Water every plant", details: "")
        await settled(store)
        XCTAssertEqual(calls.first { $0.first == "edit" }, ["edit", original.id, "--json", "--title", "Water every plant",
            "--revision", "1", "--state", "open", "--updated-at", original.updatedTs, "--session", "fixture",
            "--provider", "codex"])
        XCTAssertEqual(store.receipt, "Saved: Water every plant")
        XCTAssertFalse(task(state: "acknowledged").editable)
        var excerpt = task()
        excerpt.truncated = true
        XCTAssertFalse(excerpt.editable, "an excerpt saved as the task's text would cut the rest of it")
        XCTAssertEqual(task(state: "implemented").toggleAction, .reopen)
        XCTAssertEqual(task(state: "acknowledged").toggleAction, .complete)
        XCTAssertEqual(WidgetTaskAction.returning(to: "acknowledged"), [.reopen, .acknowledge],
                       "no move goes from done straight to in progress")
        XCTAssertEqual(WidgetTaskAction.returning(to: "open"), [.reopen])
    }

    func testOfflineTaskOffersResumeWithoutClaimingDelivery() async throws {
        let row = task()
        let home = "/fixture/second home"
        let store = WidgetTasksStore(request: { args in
            if args.first != "update" { return try self.snapshot([row]) }
            XCTAssertEqual(Array(args.suffix(2)), ["--source-home", home])
            return try JSONEncoder().encode(WidgetTaskUpdate(task: row, receipt: .init(
                id: row.id, action: "send", from: row.state, state: row.state, revision: row.revision,
                at: row.updatedTs, saved: false, needsResume: true)))
        })
        defer { store.stop() }
        store.perform(.send, on: row, sourceHome: home)
        await settled(store)
        XCTAssertEqual(store.resumeRequest?.id, row.id)
        XCTAssertEqual(store.resumeRequest?.sourceHome, home)
        for harness in Harness.allCases {
            let command = try XCTUnwrap(CmuxCommandRunner.resumeCommand(
                provider: harness.rawValue, sessionId: row.sessionId, sourceHome: home))
            XCTAssertEqual(Array(command.prefix(2)), ["env", "\(harness.homeOverrideVariable)=\(home)"])
        }
        XCTAssertNil(store.receipt)
    }

    func testTaskAssignmentActionsFollowOwnerAndReceipt() {
        var row = task()
        row.owner = "human"
        XCTAssertEqual(row.addressee, "For you")
        XCTAssertTrue(row.actions.contains(.send))
        XCTAssertFalse(row.actions.contains(.take))
        row.owner = "agent"
        row.state = "acknowledged"
        XCTAssertEqual(row.addressee, "For agent")
        XCTAssertTrue(row.actions.contains(.take))
        XCTAssertFalse(row.actions.contains(.send))
        row.state = "implemented"
        XCTAssertEqual(row.actions, [.reopen])
    }

    func testSessionChoicesPutLiveLeadSessionsFirstAndSkipSubagents() async throws {
        let target = WidgetTarget(hostId: "local", provider: "claude", sessionId: "live", sourceHome: "", cwd: "/fixture")
        let live = WidgetSession(key: "live", target: target, title: "Live lead", project: "Fixture", activityAt: 20,
                                 status: "working", pinned: true, visible: true, hiddenByFilter: false)
        var worker = live
        worker.key = "worker"
        worker.target.sessionId = "worker"
        worker.agentId = "agent-1"
        let store = WidgetTasksStore(request: { _ in try self.snapshot([self.task()]) }, sessions: { [worker, live] })
        defer { store.stop() }
        store.visibilityChanged(.expanded)
        await settled(store)
        XCTAssertEqual(store.sessionChoices().map(\.id), ["claude:live", "codex:fixture"])
        XCTAssertEqual(store.sessionChoices().first?.cwd, "/fixture")
    }

    func testAnEditTheLedgerRefusesLeavesTheEditorOpenAndASavedOneClosesIt() async throws {
        let original = task()
        var edited = original
        edited.title = "Water every plant"
        edited.revision = 2
        var refuse = true
        let store = WidgetTasksStore(request: { @MainActor args in
            if args.first == "edit" {
                if refuse { throw ToolsBridgeError.refused("The task changed since it was shown.") }
                return try self.saved(edited, action: "edit")
            }
            return try self.snapshot([refuse ? original : edited])
        })
        defer { store.stop() }
        var closed = 0
        store.edit(original, title: "Water every plant", details: "") { _ in closed += 1 }
        await settled(store)
        XCTAssertEqual(closed, 0, "a refused edit closed the editor, and the user's text went with it")
        XCTAssertNotNil(store.error)

        refuse = false
        var savedRevisions: [Int] = []
        store.edit(original, title: "Water every plant", details: "") { saved in
            closed += 1
            savedRevisions.append(saved.revision)
        }
        await settled(store)
        XCTAssertEqual(closed, 1, "a saved edit closes the editor")
        XCTAssertEqual(savedRevisions, [2], "and hands over the task as the ledger saved it")
        XCTAssertEqual(store.receipt, "Saved: Water every plant")
    }

    func testEditingSurvivesFilteringAndRequiresReviewOfAChangedRevision() async throws {
        let original = task()
        var latest = original
        var writes: [[String]] = []
        let store = WidgetTasksStore(request: { args in
            if args.first == "edit" {
                writes.append(args)
                latest.revision += 1
                latest.title = "Keep this draft"
                return try self.saved(latest, action: "edit")
            }
            return try self.snapshot(args.contains("completed") ? [] : [latest])
        })
        defer { store.stop() }
        store.beginEditing(original)
        let editor = try XCTUnwrap(store.editSessions[original.id])
        editor.title = "Keep this draft"
        store.scope = "completed"
        await settled(store)
        latest.revision += 1
        latest.title = "Edited elsewhere"
        store.scope = "active"
        await settled(store)
        store.beginEditing(latest)
        XCTAssertTrue(editor === store.editSessions[original.id])
        XCTAssertTrue(editor.needsReview(latest))
        editor.useReviewedVersion(latest)
        store.draft.owner = "agent"
        editor.save(in: store)
        await settled(store)
        let write = try XCTUnwrap(writes.first)
        XCTAssertEqual(write[try XCTUnwrap(write.firstIndex(of: "--revision")) + 1], "2")
        XCTAssertFalse(write.contains("--for"))
        XCTAssertEqual(write[try XCTUnwrap(write.firstIndex(of: "--title")) + 1], "Keep this draft")
        XCTAssertNil(store.editSessions[original.id])
    }

    func testAConfirmedCreateDoesNotMoveAFilterChosenWhileSaving() async throws {
        let held = HeldEdit()
        let created = task(title: "New task")
        let store = WidgetTasksStore(request: { args in
            if args.first == "create" {
                await withCheckedContinuation { held.release = $0 }
                return try self.saved(created, action: "create")
            }
            return try self.snapshot([])
        })
        defer { store.stop() }
        store.draft.title = created.title
        store.create()
        await untilHeld(held)
        store.scope = "completed"
        store.draft.project = "Next project"
        held.release?.resume()
        await settled(store)
        XCTAssertEqual(store.scope, "completed")
        XCTAssertEqual(store.draft.project, "Next project")
        XCTAssertTrue(store.draft.title.isEmpty)
    }

    func testAReceiptForADifferentTaskCannotCloseTheEditor() async throws {
        let original = task()
        var edited = original
        edited.revision += 1
        let mismatched = WidgetTaskSaved(task: edited, receipt: .init(id: "t_other", action: "edit",
            state: edited.state, revision: edited.revision, at: edited.updatedTs, saved: true))
        let store = WidgetTasksStore(request: { args in
            if args.first == "edit" { return try JSONEncoder().encode(mismatched) }
            return try self.snapshot([original])
        })
        defer { store.stop() }
        store.beginEditing(original)
        let editor = try XCTUnwrap(store.editSessions[original.id])
        editor.title = "My unsaved change"
        editor.save(in: store)
        await settled(store)
        XCTAssertTrue(editor.isOpen)
        XCTAssertEqual(editor.title, "My unsaved change")
        XCTAssertEqual(store.failures.first?.id, .change(original.id))
    }

    func testARefusedActionShowsItsOwnFailureWithoutAnnouncingAnEmptyList() async throws {
        let original = task()
        let store = WidgetTasksStore(request: { args in
            if args.first == "update" { throw ToolsBridgeError.refused("fixture stderr line") }
            return try self.snapshot([original])
        })
        defer { store.stop() }
        store.refresh()
        await settled(store)
        store.toggle(original)
        await settled(store)
        XCTAssertEqual(store.failures.first?.id, .change(original.id))
        // The hub's Inbox shows the same report: the widget's headline, the tool's words behind Details.
        XCTAssertEqual(store.latestFailureReport, store.failures.first?.report)
        XCTAssertTrue(store.latestFailureReport?.headline.contains("Could not mark") ?? false)
        XCTAssertNil(store.createFailureReport)
        let text = try renderTasks(WidgetTasksModuleView(store: store, presentation: .preview).frame(width: 324), name: "widget-task-refused")
        XCTAssertTrue(text.contains("Water the plants"), text)
        XCTAssertTrue(text.contains("Could not mark"), text)
        XCTAssertFalse(text.contains("did not load"), text)
        XCTAssertFalse(text.contains("fixture stderr"), text)
        XCTAssertFalse(text.contains("Nothing waiting"), text)
    }

    func testTaskFeedbackKeepsFourRecentFailuresAndSummarizesTheRest() async throws {
        let tasks = (1...6).map { task("t_\($0)_fixture") }
        let store = WidgetTasksStore(request: { args in
            if args.first == "update" { throw ToolsBridgeError.refused("fixture stderr line") }
            return try self.snapshot(tasks)
        })
        defer { store.stop() }
        store.refresh()
        await settled(store)
        for task in tasks {
            store.toggle(task)
            await settled(store)
        }
        XCTAssertEqual(store.failures.map(\.id), tasks.suffix(4).map { .change($0.id) })
        XCTAssertEqual(store.earlierFailureCount, 2)
        store.clearFeedback()
        XCTAssertTrue(store.failures.isEmpty)
        XCTAssertEqual(store.earlierFailureCount, 0)
    }

    /// A store whose edit request waits until the test lets it answer, so the editor can be used meanwhile.
    private final class HeldEdit {
        var release: CheckedContinuation<Void, Never>?
    }

    private func storeHoldingEdits(_ held: HeldEdit, saved edited: WidgetTask) -> WidgetTasksStore {
        WidgetTasksStore(request: { @MainActor args in
            if args.first == "edit" {
                await withCheckedContinuation { held.release = $0 }
                return try self.saved(edited, action: "edit")
            }
            return try self.snapshot([edited])
        })
    }

    private func untilHeld(_ held: HeldEdit) async {
        for _ in 0..<400 where held.release == nil {
            try? await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertNotNil(held.release, "the edit request never reached the ledger")
    }

    func testTextTypedWhileASaveIsInFlightSurvivesItsConfirmation() async throws {
        let original = task()
        var edited = original
        edited.title = "Water every plant"
        edited.revision = 2
        let held = HeldEdit()
        let store = storeHoldingEdits(held, saved: edited)
        defer { store.stop() }
        let session = WidgetTaskEditSession()
        session.begin(original)
        session.title = "Water every plant"
        session.save(in: store)
        await untilHeld(held)
        session.title = "Water every plant daily"
        held.release?.resume()
        await settled(store)

        XCTAssertTrue(session.isOpen, "the confirmation closed an editor that holds text nobody saved")
        XCTAssertEqual(session.title, "Water every plant daily")
        XCTAssertEqual(session.opened?.revision, 2, "the next Save carries the version just saved, not a stale one")
    }

    func testASaveNothingWasTypedDuringClosesTheEditor() async throws {
        let original = task()
        var edited = original
        edited.title = "Water every plant"
        edited.revision = 2
        let held = HeldEdit()
        let store = storeHoldingEdits(held, saved: edited)
        defer { store.stop() }
        let session = WidgetTaskEditSession()
        session.begin(original)
        session.title = "Water every plant"
        session.save(in: store)
        await untilHeld(held)
        held.release?.resume()
        await settled(store)

        XCTAssertFalse(session.isOpen)
    }

    func testAConfirmationNeverClosesAnEditorOpenedAfterTheSaveItAnswers() async throws {
        let original = task()
        var edited = original
        edited.title = "Water every plant"
        edited.revision = 2
        let held = HeldEdit()
        let store = storeHoldingEdits(held, saved: edited)
        defer { store.stop() }
        let session = WidgetTaskEditSession()
        session.begin(original)
        session.title = "Water every plant"
        session.save(in: store)
        await untilHeld(held)
        session.cancel()
        session.begin(original)
        session.title = "Water every plant"
        held.release?.resume()
        await settled(store)

        XCTAssertTrue(session.isOpen, "a Cancel and a reopen during the save made the old save close the new editor")
        XCTAssertEqual(session.opened, original, "and it must not swap the new editor's version either")
        XCTAssertEqual(session.title, "Water every plant")
    }

    func testChoosingAnotherSessionDropsTheProjectThePreviousSessionBrought() {
        let store = WidgetTasksStore(request: { _ in try self.snapshot([]) })
        defer { store.stop() }
        let live = WidgetTaskSessionChoice(id: "claude:live", title: "Live lead", project: "Alpha", cwd: "/fixture/alpha")
        let ledgerOnly = WidgetTaskSessionChoice(id: "codex:old", title: "Old thread", project: "", cwd: "")

        store.chooseSession(live)
        store.chooseSession(ledgerOnly)
        XCTAssertEqual(store.draft.session, "codex:old")
        XCTAssertEqual(store.draft.project, "", "the task would be filed under the previous session's project")
        XCTAssertEqual(store.draft.cwd, "")

        // A project picked by hand is the user's, and a session without one leaves it.
        store.draft.project = "Beta"
        store.chooseSession(ledgerOnly)
        XCTAssertEqual(store.draft.project, "Beta")
        store.chooseSession(live)
        XCTAssertEqual(store.draft.project, "Alpha", "a session's own project replaces it")
        XCTAssertEqual(store.draft.cwd, "/fixture/alpha")
    }
}

final class WidgetInboxPolishTests: XCTestCase {
    func testBlockMarkdownKeepsHeadingsListsCodeQuotesAndTables() {
        let blocks = KitMarkdown.parse("""
        # Summary
        The fix **works**.

        - first
          - nested
        1. step one
        - [x] done

        ```swift
        let a = 1
        # not a heading
        ```
        > quoted
        | a | b |
        |---|---|
        ---
        """)
        XCTAssertEqual(blocks, [
            .heading(level: 1, text: "Summary"),
            .paragraph("The fix **works**."),
            .item(marker: "•", depth: 0, text: "first"),
            .item(marker: "•", depth: 1, text: "nested"),
            .item(marker: "1.", depth: 0, text: "step one"),
            .item(marker: "☑", depth: 0, text: "done"),
            .code(language: "swift", text: "let a = 1\n# not a heading"),
            .quote("quoted"),
            .table("| a | b |\n|---|---|"),
            .rule,
        ])
        XCTAssertEqual(KitMarkdown.parse("```\nunclosed"), [.code(language: "", text: "unclosed")])
        XCTAssertEqual(KitMarkdown.blocks("#notaheading"), [.paragraph("#notaheading")])
    }

    func testALineOfDashesOrEqualsUnderAParagraphMakesItAHeading() {
        XCTAssertEqual(KitMarkdown.parse("Title\n---\nBody"), [.heading(level: 2, text: "Title"), .paragraph("Body")])
        XCTAssertEqual(KitMarkdown.parse("Big\ntitle\n==="), [.heading(level: 1, text: "Big title")])
        XCTAssertEqual(KitMarkdown.parse("Before\n***\nAfter"), [.paragraph("Before"), .rule, .paragraph("After")],
                       "a star rule ends the paragraph instead of joining it")
        XCTAssertEqual(KitMarkdown.parse("Before\n- - -"), [.paragraph("Before"), .rule], "spaced dashes are a rule")
        XCTAssertEqual(KitMarkdown.parse("---"), [.rule])
    }

    func testChoiceTextDropsTheLetterTheBadgeAlreadyShows() {
        let choice = { (id: String, title: String) in WidgetChoice(id: id, title: title, recommended: false) }
        XCTAssertEqual(WidgetOptionText.choiceText(choice("a", "a) Record the names")), "Record the names")
        XCTAssertEqual(WidgetOptionText.choiceText(choice("b", "(B) Raise the cap")), "Raise the cap")
        XCTAssertEqual(WidgetOptionText.choiceText(choice("c", "c. Commit")), "Commit")
        XCTAssertEqual(WidgetOptionText.choiceText(choice("a", "Abstain")), "Abstain", "a word that starts with the letter stays")
        XCTAssertEqual(WidgetOptionText.choiceText(choice("b", "a) mismatched letter")), "a) mismatched letter")
    }

    func testCollapsedRowPreviewIsTheFirstLineOfProse() {
        XCTAssertEqual(LiveWidgetView.previewLine("# Title\n\nBody"), "Title")
        XCTAssertEqual(LiveWidgetView.previewLine("\n---\n- **Done** with `x`"), "Done with x")
        XCTAssertNil(LiveWidgetView.previewLine("\n\n"))
    }

    func testOverflowEdgesFollowTheContentFrame() {
        XCTAssertEqual(ScrollOverflow(content: CGRect(x: 0, y: 0, width: 10, height: 100), viewportHeight: 200),
                       ScrollOverflow(above: false, below: false))
        XCTAssertEqual(ScrollOverflow(content: CGRect(x: 0, y: 0, width: 10, height: 500), viewportHeight: 200),
                       ScrollOverflow(above: false, below: true))
        XCTAssertEqual(ScrollOverflow(content: CGRect(x: 0, y: -120, width: 10, height: 500), viewportHeight: 200),
                       ScrollOverflow(above: true, below: true))
        XCTAssertEqual(ScrollOverflow(content: CGRect(x: 0, y: -300, width: 10, height: 500), viewportHeight: 200),
                       ScrollOverflow(above: true, below: false))
        XCTAssertEqual(ScrollOverflow(content: CGRect(x: 0, y: 0, width: 10, height: 500), viewportHeight: 0),
                       ScrollOverflow(above: false, below: false), "an unmeasured viewport claims nothing")
        // A horizontal strip: `above` is the leading edge, `below` the trailing one.
        XCTAssertEqual(ScrollOverflow(content: CGRect(x: 0, y: 0, width: 900, height: 20), viewportWidth: 400),
                       ScrollOverflow(above: false, below: true))
        XCTAssertEqual(ScrollOverflow(content: CGRect(x: -500, y: 0, width: 900, height: 20), viewportWidth: 400),
                       ScrollOverflow(above: true, below: false))
    }

    @MainActor
    func testRailViewportFadesOnlyTheEdgesWithMoreContent() {
        let viewport = OverlayScrollViewport<AnyView>.Viewport(
            content: AnyView(VStack(spacing: 0) { ForEach(0..<40) { Text("Row \($0)").frame(height: 20) } }), width: 44)
        viewport.frame = CGRect(x: 0, y: 0, width: 44, height: 200)
        viewport.layoutSubtreeIfNeeded()
        viewport.updateFade()
        XCTAssertEqual(viewport.overflow, ScrollOverflow(above: false, below: true))
        viewport.contentView.scroll(to: CGPoint(x: 0, y: 300))
        viewport.reflectScrolledClipView(viewport.contentView)
        XCTAssertEqual(viewport.overflow, ScrollOverflow(above: true, below: true))
        viewport.contentView.scroll(to: CGPoint(x: 0, y: viewport.host.frame.height - 200))
        viewport.reflectScrolledClipView(viewport.contentView)
        XCTAssertEqual(viewport.overflow, ScrollOverflow(above: true, below: false))
    }

    @MainActor
    func testActiveSessionsCountLeadSessionsThatWorkOrWait() {
        let target = WidgetTarget(hostId: "local", provider: "codex", sessionId: "s", sourceHome: "", cwd: "/fixture")
        func session(_ key: String, _ status: String, agent: String? = nil, visible: Bool = true) -> WidgetSession {
            var value = WidgetSession(key: key, target: target, title: key, project: "Fixture", activityAt: 1,
                                      status: status, pinned: true, visible: visible, hiddenByFilter: false)
            value.agentId = agent
            return value
        }
        var roster = WidgetSessionRoster()
        roster.update([session("a", "working"), session("b", "waiting"), session("c", "recent"),
                       session("d", "working", agent: "worker"), session("e", "working", visible: false)]
            + (0..<950).map { session("old-\($0)", "finished") })
        XCTAssertEqual(roster.active, 2, "952 sessions, 2 of them active: the preview shows 2, not 952")
    }

    func testTheHoverListShowsEverySessionThatNeedsYouAndActiveOnesOnlyWhenAsked() {
        let target = WidgetTarget(hostId: "local", provider: "claude", sessionId: "s", sourceHome: "", cwd: "/fixture")
        func session(_ key: String, _ status: String, at: Double, project: String = "Fixture", visible: Bool = true)
            -> WidgetSession {
            WidgetSession(key: key, target: target, title: key, project: project, activityAt: at,
                          status: status, pinned: true, visible: visible, hiddenByFilter: false)
        }
        let sessions = [session("asks", "recent", at: 1, project: "Beta"), session("waits", "waiting", at: 2),
                        session("hidden-asks", "recent", at: 3, visible: false), session("works", "working", at: 9),
                        session("quiet", "finished", at: 8)]
        let inbox = ["asks": WidgetInboxSession(key: "asks", unread: 0, needsAnswer: 2),
                     "hidden-asks": WidgetInboxSession(key: "hidden-asks", unread: 0, needsAnswer: 1)]
        let needs = WidgetModel.previewRows(sessions: sessions, inbox: inbox, filter: "needs-you", sort: "attention")
        XCTAssertEqual(needs.map(\.key), ["hidden-asks", "waits", "asks"],
                       "every session that needs you, also one the rail does not show, newest first")
        let active = WidgetModel.previewRows(sessions: sessions, inbox: inbox, filter: "active", sort: "attention")
        XCTAssertEqual(active.map(\.key), ["hidden-asks", "waits", "asks", "works"], "working ones join after them")
        XCTAssertEqual(WidgetModel.previewRows(sessions: sessions, inbox: inbox, filter: "active", sort: "recent")
            .map(\.key), ["works", "hidden-asks", "waits", "asks"])
        XCTAssertEqual(WidgetModel.previewRows(sessions: sessions, inbox: inbox, filter: "needs-you", sort: "project")
            .first?.key, "asks", "Beta before Fixture")
    }

    func testAnAlertPlaysItsKindsSoundAndFlashesForTheConfiguredTime() throws {
        let decision = WidgetInboxItem(id: "decision:d_1_s", sourceId: "d_1_s", kind: "decision", key: "k", at: 1,
            needsAnswer: true)
        let answer = WidgetInboxItem(id: "answer:a", sourceId: "a", kind: "answer", key: "k", at: 2, needsAnswer: false)
        func prefs(_ json: String) throws -> WidgetPreferences { try WidgetTestPreferences.decode(json) }
        let split = try prefs(#"{"alertSound":"Ping","alertAnswerSound":"Pop","alertFlashSeconds":10}"#)
        XCTAssertEqual(WidgetAlerts.sound(for: [answer], preferences: split), "Pop")
        XCTAssertEqual(WidgetAlerts.sound(for: [answer, decision], preferences: split), "Ping",
                       "a burst with a question in it plays the decisions' sound")
        XCTAssertEqual(WidgetAlerts.sound(for: [answer], preferences: try prefs(#"{"alertSound":"Ping","alertAnswerSound":"same"}"#)),
                       "Ping", "\"same\" follows the decisions' sound")
        XCTAssertEqual(WidgetAlerts.sound(for: [answer], preferences: .hubDefaults), "Glass",
                       "no stored preferences: the hub's default sound")
        XCTAssertEqual(WidgetAlerts.flashSeconds(split), 10)
        XCTAssertEqual(WidgetAlerts.flashSeconds(.hubDefaults), 5, "flashing is on by default")
        XCTAssertEqual(WidgetAlerts.flashSeconds(try prefs(#"{"alertFlashSeconds":0}"#)), 0)
    }

    /// The agent named on an answered decision is the link to its session: only with a session to open, and only the
    /// agent's own words are underlined.
    @MainActor
    func testTheAnsweringAgentsNameIsTheLinkToItsSession() {
        let relay = WidgetAnsweredBy(harness: "codex", session: "0a1b2c3d4e5f", model: "gpt-6.1-sol", sessionKey: "k")
        XCTAssertTrue(WidgetAnsweredByLine(via: "agent", agent: relay, open: {}).isLink)
        XCTAssertFalse(WidgetAnsweredByLine(via: "agent", agent: relay).isLink, "no session to open: the plain words")
        XCTAssertFalse(WidgetAnsweredByLine(via: "agent", agent: nil, open: {}).isLink, "no agent named: nothing to link")
        let line = WidgetAnsweredByLine.linked(WidgetAlerts.answeredViaText("agent", by: relay), agent: WidgetAlerts.agentText(relay))
        let underlined = line.runs[AttributeScopes.SwiftUIAttributes.UnderlineStyleAttribute.self]
            .compactMap { style, range in style.map { _ in String(line[range].characters) } }
        XCTAssertEqual(underlined, ["Codex, session 0a1b2c3d · gpt-6.1-sol"])
    }

    /// The popup says "Decision 4", not "New decision · DECISION 4"; VoiceOver hears what arrived and from where; the
    /// popup's time and a note's time are settings (ux catalogue R4, R6, R10, R3).
    func testAlertWordsAndTheTimesTheySettle() throws {
        func prefs(_ json: String) throws -> WidgetPreferences { try WidgetTestPreferences.decode(json) }
        let decision = WidgetInboxItem(id: "decision:d_4_s", sourceId: "d_4_s", kind: "decision", key: "k", at: 1,
            needsAnswer: true, title: "Keep the cache?", number: 4)
        XCTAssertEqual(WidgetAlerts.kicker(decision), "Decision 4")
        XCTAssertEqual(WidgetAlerts.announcement(decision, session: "Fixture session"),
                       "Decision 4, Keep the cache?, from Fixture session")
        let answer = WidgetInboxItem(id: "answer:a", sourceId: "a", kind: "answer", key: "k", at: 2, needsAnswer: false)
        XCTAssertEqual(WidgetAlerts.announcement(answer, session: nil), "New answer")
        XCTAssertEqual(WidgetAlerts.popupSeconds(.hubDefaults), 7, "the popup stays 7 s by default")
        XCTAssertEqual(WidgetAlerts.popupSeconds(try prefs(#"{"alertPopupSeconds":15}"#)), 15)
        XCTAssertEqual(WidgetAlerts.popupSeconds(try prefs(#"{"alertPopupSeconds":0}"#)), 0, "0 keeps it until closed")
        XCTAssertEqual(WidgetAlerts.popupSeconds(try prefs(#"{"alertPopupSeconds":1}"#)), 3)
        XCTAssertEqual(WidgetAlerts.popupMany(.hubDefaults), .list, "later alerts are listed under the first by default")
        XCTAssertEqual(WidgetAlerts.popupMany(try prefs(#"{"alertPopupMany":"queue"}"#)), .queue)
        XCTAssertEqual(WidgetAlerts.volume(.hubDefaults), 1, "full volume by default")
        let answered = WidgetInboxItem(id: "decision:d_4_s", sourceId: "d_4_s", kind: "decision", key: "k", at: 3,
            needsAnswer: false, title: "Keep the cache?", number: 4, options: ["a) keep", "drop"], option: "ab",
            answeredVia: "automatic_heuristic")
        XCTAssertEqual(WidgetAlerts.kicker(answered), "Decision 4 answered")
        XCTAssertEqual(WidgetAlerts.answeredOptions(answered).map(\.text), ["keep", "drop"], "the agent's own letter is not kept")
        XCTAssertEqual(WidgetAlerts.answeredViaText("automatic_heuristic"), "Answer read from your chat")
        // The row names the agent that stored the answer: its harness, the session's first 8 characters, the model.
        let relay = WidgetAnsweredBy(harness: "codex", session: "0a1b2c3d4e5f", model: "gpt-6.1-sol")
        XCTAssertEqual(WidgetAlerts.answeredViaText("agent"), "Answer recorded by the agent", "a row with no agent keeps the old words")
        XCTAssertEqual(WidgetAlerts.answeredViaText("agent", by: relay), "Answer recorded by Codex, session 0a1b2c3d · gpt-6.1-sol")
        XCTAssertEqual(WidgetAlerts.answeredViaText("automatic_heuristic", by: WidgetAnsweredBy(harness: "claude", model: "claude-opus-5-5")),
                       "Answer read from your chat by Claude Code · opus")
        XCTAssertEqual(WidgetAlerts.answeredViaText("inbox", by: relay), "Your answer, relayed by Codex, session 0a1b2c3d · gpt-6.1-sol")
        XCTAssertEqual(WidgetAlerts.answeredViaText("inbox"), "Your answer")
        XCTAssertEqual(WidgetAlerts.autoDecisionSeconds(.hubDefaults), 5)
        XCTAssertEqual(WidgetAlerts.autoDecisionSound(.hubDefaults), "Tink")
        XCTAssertEqual(WidgetAlerts.autoDecisionSound(try prefs(#"{"autoDecisionSound":"same","alertSound":"Ping"}"#)), "Ping")
        XCTAssertEqual(WidgetAlerts.volume(try prefs(#"{"alertVolume":40}"#)), 0.4, accuracy: 0.001)
        XCTAssertEqual(WidgetModel.noteSeconds(.hubDefaults, hasAction: false), 6, "a note fades after 6 s by default")
        XCTAssertEqual(WidgetModel.noteSeconds(.hubDefaults, hasAction: true), 10, "a note with Undo or Send again stays 10 s")
        XCTAssertEqual(WidgetModel.noteSeconds(try prefs(#"{"noteSeconds":20}"#), hasAction: true), 20)
        XCTAssertNil(WidgetModel.noteSeconds(try prefs(#"{"noteSeconds":0}"#), hasAction: false), "0 keeps it")
        XCTAssertEqual(try prefs(#"{"alertSound":"Glass"}"#).openShortcutChord, .defaultOpen,
                       "the shortcut is on, ⌃⌥⌘W, by default")
        XCTAssertNil(try prefs(#"{"openShortcutEnabled":false}"#).openShortcutChord)
        XCTAssertEqual(try prefs(#"{"openShortcut":{"keyCode":2,"modifiers":6400}}"#).openShortcutChord,
                       WidgetShortcutChord(keyCode: 2, modifiers: 6400))
        XCTAssertEqual(try prefs(#"{"openShortcut":{"keyCode":13,"modifiers":512}}"#).openShortcutChord, .defaultOpen,
                       "a chord with only Shift would take a plain key from every app")
    }

    /// The rail badge counts what waits for an answer, the hub's Inbox count; unread answers do not (R1). A lost
    /// connection says one sentence and keeps the stderr for Details; a cleared or new error drops it (R11).
    @MainActor
    func testTheBadgeCountsWaitingItemsAndAnErrorKeepsItsDetailApart() {
        let defaults = UserDefaults(suiteName: "widget.badge.\(UUID().uuidString)")!
        let model = WidgetModel(binaryPath: "/fixture/no-process", defaults: defaults)
        model.updateInbox(WidgetInboxSummary(unread: 120, needsAnswer: 3, complete: true, truncated: false, sessions: []))
        XCTAssertEqual(model.waitingCount, 3)
        XCTAssertEqual(model.inboxCount, 123, "Mark all read still sees every unread item")
        model.fail(WidgetModel.connectionLostMessage, detail: "  error: watch exited 1\n")
        XCTAssertEqual(model.error, WidgetModel.connectionLostMessage)
        XCTAssertEqual(model.errorDetail, "error: watch exited 1")
        model.error = "Another failure."
        XCTAssertNil(model.errorDetail, "a new error does not show the old one's details")
        model.fail("Third.", detail: "raw")
        model.error = nil
        XCTAssertNil(model.errorDetail)
        model.postNote("Saved.", action: WidgetNoticeAction(title: "Undo") {})
        XCTAssertEqual(model.notice, "Saved.")
        XCTAssertEqual(model.noticeAction?.title, "Undo")
        model.postNote("Next note.")
        XCTAssertNil(model.noticeAction, "a new note drops the old note's button")
    }

    func testListKeysStopAtTheEnds() {
        XCTAssertEqual(WidgetModel.listTarget(current: nil, step: 1, count: 3), 0)
        XCTAssertEqual(WidgetModel.listTarget(current: nil, step: -1, count: 3), 2)
        XCTAssertEqual(WidgetModel.listTarget(current: 2, step: 1, count: 3), 2)
        XCTAssertEqual(WidgetModel.listTarget(current: 0, step: -1, count: 3), 0)
        XCTAssertEqual(WidgetModel.listTarget(current: 1, step: 1, count: 3), 2)
        XCTAssertNil(WidgetModel.listTarget(current: nil, step: 1, count: 0))
    }

    @MainActor
    func testFlashingOneSessionLeavesEveryOtherSessionsTriggerAlone() {
        let defaults = UserDefaults(suiteName: "widget.attention.\(UUID().uuidString)")!
        let model = WidgetModel(binaryPath: "/fixture/no-process", defaults: defaults)
        model.flashAttention("a", seconds: 5)
        let other = model.attentionTrigger("b")
        model.flashAttention("a", seconds: 5)
        XCTAssertEqual(model.attentionTrigger("a"), 2)
        XCTAssertEqual(model.attentionTrigger("b"), other, "an unchanged trigger never replays another session's flash")
        model.flashAttention("b", seconds: 0)
        XCTAssertEqual(model.attentionTrigger("b"), other, "0 seconds is off")
    }

    func testTheHeaderReadsTheLastCallsContextAndRowsTheirNewestEntry() {
        func turn(_ role: String, _ usage: TranscriptUsage?) -> TranscriptTurn {
            TranscriptTurn(id: UUID().uuidString, role: role, at: nil, text: "", tools: [], usage: usage)
        }
        XCTAssertEqual(WidgetModel.contextTokens([
            turn("assistant", TranscriptUsage(inputTokens: 10, cacheReadTokens: 90)),
            turn("assistant", TranscriptUsage(inputTokens: 5, cacheReadTokens: 120_000)), turn("user", nil),
        ]), 120_005, "the newest call that reports usage, input plus cache reads")
        XCTAssertNil(WidgetModel.contextTokens([turn("user", nil)]))

        let asked = WidgetInboxItem(id: "form:f", sourceId: "f", kind: "form", key: "k", at: 3_000, needsAnswer: true)
        let answered = WidgetInboxItem(id: "answer:a", sourceId: "a", kind: "answer", key: "k", at: 9_000,
            needsAnswer: false)
        let both = WidgetInboxSession(key: "k", unread: 1, needsAnswer: 1, unreadItem: answered, pendingItem: asked)
        XCTAssertEqual(WidgetSessionTimes.latest(both)?.verb, "asked", "a waiting question wins over a newer answer")
        let read = WidgetInboxSession(key: "k", unread: 1, needsAnswer: 0, unreadItem: answered)
        XCTAssertEqual(WidgetSessionTimes.latest(read)?.verb, "answered")
        XCTAssertNil(WidgetSessionTimes.latest(nil))
    }

    func testTheSessionInboxFilterSplitsInboxEntriesFromDecisions() {
        let cards = ["answer", "result", "form", "decision", "todo"].map { kind in
            WidgetCard(id: kind, kind: WidgetCardKind(rawValue: kind), sessionKey: "k", sourceId: kind, at: 1, title: kind, body: "",
                       status: "open", choices: [], attachments: [], refs: [], read: true)
        }
        XCTAssertEqual(LiveWidgetView.filtered(cards, by: "inbox").map(\.kind), ["answer", "result", "form"])
        XCTAssertEqual(LiveWidgetView.filtered(cards, by: "decisions").map(\.kind), ["decision", "todo"])
        XCTAssertEqual(LiveWidgetView.filtered(cards, by: "all").count, 5)
    }

    /// Each ledger state reads as one phrase in every tab (P20), a decision event as words without its row id (P21),
    /// and the Undo note names what changed (P3).
    @MainActor
    func testStatesEventsAndUndoNotesAreWordsNotRawValues() {
        XCTAssertEqual(LiveWidgetView.statusPhrase("answered", kind: "decision"), "Waiting to send")
        XCTAssertEqual(LiveWidgetView.statusPhrase("answered", kind: "form"), "Answered")
        XCTAssertEqual(LiveWidgetView.statusPhrase("implemented", kind: "todo"), "Completed")
        XCTAssertEqual(LiveWidgetView.statusPhrase("waiting-route", kind: "other"), "Waiting route",
                       "an unknown state is sentence case, never Waiting-Route")
        let form = WidgetCard(id: "form:f1", kind: "form", sessionKey: "k", sourceId: "f1", at: 1, title: "Q", body: "",
                              status: "answered", choices: [], attachments: [], refs: [], read: true)
        XCTAssertEqual(LiveWidgetView.kindLabel(form), "Question · Answered")
        let message = WidgetCard(id: "answer:m1", kind: "answer", sessionKey: "k", sourceId: "m1", at: 1, title: "T",
                                 body: "", status: "message", choices: [], attachments: [], refs: [], read: true)
        XCTAssertEqual(LiveWidgetView.kindLabel(message), "Message", "an agent message answers nothing")
        let answer = WidgetCard(id: "answer:a1", kind: "answer", sessionKey: "k", sourceId: "a1", at: 1, title: "T",
                                body: "", status: "answered", choices: [], attachments: [], refs: [], read: false)
        XCTAssertEqual(LiveWidgetView.kindLabel(answer), "New answer")
        let messageItem = WidgetInboxItem(id: "answer:m1", sourceId: "m1", kind: "answer", key: "k", at: 1,
                                          needsAnswer: false, tag: "message")
        XCTAssertEqual(WidgetAlerts.kicker(messageItem), "New message")
        XCTAssertEqual(WidgetInboxOverview.kindLabel(messageItem), "New message")

        let delivered = WidgetActivityEvent(id: "e1", sourceId: "d_4_s", at: 1, title: "Decision delivery",
                                            body: "sent · cmux")
        XCTAssertEqual(LiveWidgetView.activityLine(delivered, number: 4, provider: "claude"),
                       .init(title: "Answer delivered", detail: "Decision 4 · Sent · through cmux"))
        XCTAssertEqual(LiveWidgetView.activityLine(delivered, number: nil, provider: "claude").detail,
                       "Claude Code · Sent · through cmux", "without the card, the provider's name, never d_4_s")
        let failed = WidgetActivityEvent(id: "e2", sourceId: "d_4_s", at: 1, title: "Decision send_failed",
                                         body: "answered · something-new")
        XCTAssertEqual(LiveWidgetView.activityLine(failed, number: 4, provider: "codex"),
                       .init(title: "Answer not delivered", detail: "Decision 4 · Waiting to send"),
                       "a value the widget has no words for is left out")

        let decision = WidgetCard(id: "decision:d_4_s", kind: "decision", sessionKey: "k", sourceId: "d_4_s", at: 1,
                                  title: "T", body: "", status: "open", revision: 1, number: 4, choices: [],
                                  attachments: [], refs: [], read: true)
        XCTAssertEqual(WidgetLedgerUndo.note(decision, state: "dismissed"), "Decision 4 dismissed.")
        let task = WidgetCard(id: "decision:t_2_s", kind: "todo", sessionKey: "k", sourceId: "t_2_s", at: 1,
                              title: "T", body: "", status: "open", revision: 1, number: 2, choices: [],
                              attachments: [], refs: [], read: true)
        XCTAssertEqual(WidgetLedgerUndo.note(task, state: "implemented"), "Task 2 completed.")
    }

    @MainActor
    func testASnapshotDecodedForAStoppedWatchIsDroppedAfterARestart() async throws {
        let decoder = WidgetSnapshotDecoder()
        decoder.reset()
        var delivered: [Int] = []
        decoder.decode(["{\"fixture\":\"old stream\"}"]) { _ in delivered.append(1) }
        // The watch restarts before the old stream's result reaches the main actor.
        decoder.reset()
        decoder.decode(["{\"fixture\":\"new stream\"}"]) { _ in delivered.append(2) }
        for _ in 0 ..< 400 where delivered.isEmpty { try await Task.sleep(for: .milliseconds(5)) }
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(delivered, [2], "only the restarted stream's result is applied")
    }
}

/// The surface under an open media preview (Media/MediaPreview.swift `.mediaPreviewHost()`).
@MainActor
final class MediaPreviewHostTests: XCTestCase {
    private final class Seen {
        var enabled: [Bool] = []
        var preview: MediaPreviewState?
    }

    private struct Probe: View {
        let seen: Seen
        @Environment(\.isEnabled) private var enabled
        @Environment(\.mediaPreview) private var preview

        var body: some View {
            seen.enabled.append(enabled)
            seen.preview = preview
            return Button("Behind the preview") {}
        }
    }

    override func tearDown() async throws {
        MediaPreviewState.active?.dismiss()
        try await super.tearDown()
    }

    func testTheSurfaceUnderAnOpenPreviewIsOutOfTheKeyboardOrderUntilItCloses() throws {
        let seen = Seen()
        let host = NSHostingView(rootView: Probe(seen: seen).frame(width: 240, height: 160).mediaPreviewHost())
        let window = NSWindow(contentRect: CGRect(x: -10000, y: -10000, width: 240, height: 160),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = host
        defer { window.close() }
        window.order(.below, relativeTo: 0)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(seen.enabled.last, true)

        let preview = try XCTUnwrap(seen.preview)
        // What a thumbnail hears when the preview closes, and whether the surface took input again by then.
        var returns: [(id: String, enabled: Bool?)] = []
        let listening = preview.focusReturns.sink { returns.append(($0, seen.enabled.last)) }
        defer { listening.cancel() }
        let items = ["opener", "next"].map { MediaPreviewItem(id: $0, path: "/fixture/media-preview-\($0).png") }
        preview.present(items, selectedID: "opener")
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertEqual(seen.enabled.last, false, "a control behind the open preview stayed in the keyboard order")

        preview.step(1)
        preview.dismiss()
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertEqual(seen.enabled.last, true, "the surface stayed disabled after the preview closed")
        XCTAssertEqual(returns.map(\.id), ["opener"], "the keyboard goes back to the thumbnail that opened the preview")
        XCTAssertEqual(returns.first?.enabled, true, "the focus came back while the opener could not take it")
    }

    func testAPreviewClosedByAnotherSurfaceGivesNoFocusBack() {
        let inbox = MediaPreviewState()
        let shelf = MediaPreviewState()
        var returned: [String] = []
        let listening = inbox.focusReturns.sink { returned.append($0) }
        defer { listening.cancel() }
        inbox.present([MediaPreviewItem(id: "a", path: "/fixture/a.png")])
        shelf.present([MediaPreviewItem(id: "b", path: "/fixture/b.png")])
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertEqual(returned, [], "the inbox thumbnail took the keyboard from the shelf preview that just opened")
        shelf.dismiss()
    }
}

/// What the composer and the number keys answer: an open, unanswered decision, never a folded one or one behind an
/// open media preview.
@MainActor
final class WidgetAnswerTargetTests: XCTestCase {
    private let key = "local:codex:fixture:"

    private func decision() -> WidgetCard {
        WidgetCard(id: "decision:d_1_fixture", kind: "decision", sessionKey: key, sourceId: "d_1_fixture", at: 1,
                   title: "Keep the compact layout?", body: "", status: "open", revision: 1, number: 1,
                   choices: [WidgetChoice(id: "keep", title: "Keep", recommended: true),
                             WidgetChoice(id: "drop", title: "Drop", recommended: false)],
                   attachments: [], refs: [], read: false)
    }

    private func snapshot(_ card: WidgetCard) throws -> String {
        let session: [String: Any] = [
            "key": key, "target": ["hostId": "local", "provider": "codex", "sessionId": "fixture", "sourceHome": "",
                                   "cwd": "/fixture"],
            "title": "Fixture", "project": "Fixture", "activityAt": 0, "status": "waiting", "pinned": true,
            "visible": true, "hiddenByFilter": false]
        let cards = try JSONSerialization.jsonObject(with: JSONEncoder().encode([card]))
        let data = try JSONSerialization.data(withJSONObject: ["version": 1, "state": ["version": 1, "revision": 0,
            "selectedKey": key, "preferences": WidgetTestPreferences.dictionary(["excludedKeys": [], "projects": [], "sessions": [], "showChanges": false,
                "placement": "both", "side": "right", "quietSeconds": 15, "voiceProvider": "openai", "voiceLanguage": "en"]),
            "assets": [:], "drafts": [:], "outgoing": []], "sessions": [session], "cards": cards,
            "manifests": [:], "errors": [], "selectedKey": key,
            "notifications": ["unread": 0, "needsAnswer": 1, "complete": true, "truncated": false, "sessions": []]])
        return String(decoding: data, as: UTF8.self)
    }

    func testAFoldedDecisionIsNotAnsweredByTheComposer() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("widget-answer-\(UUID().uuidString)")
        let journal = root.appendingPathComponent("native-submissions")
        try FileManager.default.createDirectory(at: journal, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "widget.answer." + UUID().uuidString))
        let model = WidgetModel(binaryPath: "/fixture/no-process", stateRoot: root.path, defaults: defaults,
                                appearance: NativeSettingsAppearance(defaults: defaults,
                                    notificationNamespace: "answer." + UUID().uuidString, observeExternalChanges: false))
        defer { model.stop() }
        let card = decision()
        model.receive([try snapshot(card)])
        if model.selectedKey != key { model.select(key) }
        model.openCard(card)
        XCTAssertEqual(model.answerCard?.id, card.id, "the open decision is what Return answers")

        // The user folds it and writes an ordinary follow-up.
        model.foldedCardIDs.insert(card.id)
        XCTAssertNil(model.answerCard)
        XCTAssertEqual(model.card?.id, card.id, "it stays selected, folded")
        model.setText("Carry on with the tests")
        model.send()
        let files = try FileManager.default.contentsOfDirectory(at: journal, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }
        XCTAssertEqual(files.count, 1)
        let request = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: try XCTUnwrap(files.first)))
            as? [String: Any])
        let payload = try XCTUnwrap(request["payload"] as? [String: Any])
        XCTAssertEqual(payload["kind"] as? String, "followup", "a follow-up, not an answer to the folded decision")
        XCTAssertEqual(payload["text"] as? String, "Carry on with the tests")

        model.openCard(card)
        XCTAssertEqual(model.answerCard?.id, card.id, "opening it again makes it the answer target")
    }

    func testANumberKeyAnswersOnlyAnOpenDecisionAndNeverOneBehindAPreview() {
        let card = decision()
        func key(_ characters: String, keyCode: UInt16, previewOpen: Bool = false,
                 answering: WidgetCard?) -> WidgetCoordinator.PanelKey {
            WidgetCoordinator.panelKey(keyCode: keyCode, characters: characters, context: .init(
                previewOpen: previewOpen, agents: true, editingText: false, answering: answering),
                keymap: Keymap(library: WidgetKeymap.library, store: nil, layout: TableKeyLayout.us))
        }
        XCTAssertEqual(key("1", keyCode: 0x12, answering: card), .choose("keep"))
        XCTAssertEqual(key("2", keyCode: 0x13, answering: card), .choose("drop"))
        XCTAssertEqual(key("1", keyCode: 0x12, answering: nil), .pass, "a folded decision is not answered")
        XCTAssertEqual(key("1", keyCode: 0x12, previewOpen: true, answering: card), .pass,
                       "a number pressed in the preview never answers the decision behind it")
        XCTAssertEqual(key("j", keyCode: 0x26, previewOpen: true, answering: card), .pass,
                       "nor does j change the session under it")
        XCTAssertEqual(key("j", keyCode: 0x26, answering: card), .previous)
        XCTAssertEqual(key("", keyCode: 53, answering: card), .collapse)
    }

    /// Dismiss shows at once and offers Undo; Undo sends nothing and keeps the decision open; the change reaches the
    /// decision log only when its note goes away, with the session and revision of the click (P3).
    func testDismissWaitsForItsUndoNoteAndUndoKeepsTheDecisionOpen() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("widget-undo-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root.appendingPathComponent("native-submissions"),
                                                withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "widget.undo." + UUID().uuidString))
        let model = WidgetModel(binaryPath: "/fixture/no-process", stateRoot: root.path, defaults: defaults,
                                appearance: NativeSettingsAppearance(defaults: defaults,
                                    notificationNamespace: "undo." + UUID().uuidString, observeExternalChanges: false))
        defer { model.stop() }
        final class Sent { var requests: [WidgetJSON] = [] }
        let sent = Sent()
        // Only the decision log's moves: opening the card also marks it read.
        model.actionRunner = { value in
            if case .object(let fields) = value, fields["action"] == .string("ledger") { sent.requests.append(value) }
            return .null
        }
        let card = decision()
        model.receive([try snapshot(card)])
        if model.selectedKey != key { model.select(key) }
        model.openCard(card)
        let undo = WidgetLedgerUndo()

        undo.hold(card, to: "dismissed", model: model, reduceMotion: true)
        XCTAssertEqual(undo.applied(card).status, "dismissed", "the card shows the change at once")
        XCTAssertFalse(undo.applied(card).needsAnswer)
        XCTAssertNil(model.answerCard, "folded, the number keys no longer answer it")
        XCTAssertEqual(model.notice, "Decision 1 dismissed.")
        XCTAssertEqual(model.noticeAction?.title, "Undo")
        model.noticeAction?.run()
        XCTAssertEqual(undo.applied(card).status, "open")
        XCTAssertEqual(model.answerCard?.id, card.id, "Undo opens the card again")
        XCTAssertEqual(model.notice, "Undone.")
        try await Task.sleep(for: .milliseconds(50))
        XCTAssertTrue(sent.requests.isEmpty, "an undone change never reaches the log")

        undo.hold(card, to: "dismissed", model: model, reduceMotion: true)
        XCTAssertTrue(sent.requests.isEmpty, "nothing is sent while the note can still undo it")
        model.notice = nil
        let deadline = Date().addingTimeInterval(2)
        while sent.requests.isEmpty, Date() < deadline { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(sent.requests, [.object([
            "action": "ledger", "id": "d_1_fixture", "sessionId": "fixture", "expectedRevision": .number(1),
            "state": "dismissed",
        ])])
    }
}

/// The camera button when macOS refuses the screenshot.
@MainActor
final class WidgetCaptureRefusalTests: XCTestCase {
    func testARefusedScreenshotThatOpensNoDialogSaysWhy() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("widget-capture-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root.appendingPathComponent("native-submissions"),
                                                withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "widget.capture." + UUID().uuidString))
        let model = WidgetModel(binaryPath: "/fixture/no-process", stateRoot: root.path, defaults: defaults,
                                appearance: NativeSettingsAppearance(defaults: defaults,
                                    notificationNamespace: "capture." + UUID().uuidString, observeExternalChanges: false))
        defer { model.stop() }
        // This process still reads the grant as on (macOS caches it per process), so no dialog opens; the new
        // screenshot process is refused.
        var gateCalls = 0
        model.screenCaptureGate = { _ in
            gateCalls += 1
            return true
        }
        model.actionRunner = { _ in
            throw ToolsBridgeError.refused("[\(WidgetCaptureError.screenRecordingDenied)] Screen Recording is off")
        }
        model.capture()
        for _ in 0 ..< 400 where model.error == nil { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(model.error, WidgetModel.screenRecordingRefused, "the camera button says why nothing happened")
        XCTAssertEqual(gateCalls, 2, "asked before the screenshot, and again after the refusal")
    }
}

/// The warm Agents pane after the panel collapsed (WidgetHostView `WarmPaneVisibility`).
@MainActor
final class WarmPaneVisibilityTests: XCTestCase {
    private final class Seen {
        var enabled: [Bool] = []
    }

    private struct Probe: View {
        let seen: Seen
        @Environment(\.isEnabled) private var enabled

        var body: some View {
            seen.enabled.append(enabled)
            return TextField("Reply to agent…", text: .constant(""))
        }
    }

    private func render(shown: Bool, _ seen: Seen) {
        let host = NSHostingView(rootView: Probe(seen: seen).modifier(WarmPaneVisibility(shown: shown, alignment: .top))
            .frame(width: 240, height: 160))
        let window = NSWindow(contentRect: CGRect(x: -10000, y: -10000, width: 240, height: 160),
                              styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.contentView = host
        defer { window.close() }
        window.order(.below, relativeTo: 0)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
    }

    func testAHiddenWarmPaneKeepsItsControlsOutOfTheKeyboardOrder() {
        let hidden = Seen()
        render(shown: false, hidden)
        XCTAssertEqual(hidden.enabled.last, false, "the hidden composer can take no keystrokes")
        let shown = Seen()
        render(shown: true, shown)
        XCTAssertEqual(shown.enabled.last, true)
    }
}

/// One session with one open decision, as the widget's snapshot carries it: the golden snapshot the hub's real builder
/// wrote (`snapshot-staged-decision.json` in GenesisKitFixtures/Widget), with the staging state each test sets.
@MainActor
private enum StagingFixture {
    static let key = "local:codex:fixture-staged:"

    /// `stagedOnly`: the decision is not among the session's listed items (past its eight), only in the staged list.
    /// `second`: a second open decision (d2) in the same session. `multiple`: the decision takes any set of its options.
    static func snapshot(draftOption: String?, decisionClick: String = "stage", stagedOnly: Bool = false,
                         stagedOnLeave: String = "ask", draft: String? = nil, second: Bool = false,
                         multiple: Bool = false) throws -> String {
        let golden = try KitFixture.data("snapshot-staged-decision.json", in: "Widget")
        var wire = try XCTUnwrap(JSONSerialization.jsonObject(with: golden) as? [String: Any])
        var notifications = try XCTUnwrap(wire["notifications"] as? [String: Any])
        var session = try XCTUnwrap((notifications["sessions"] as? [[String: Any]])?.first)
        var item = try XCTUnwrap(session["pendingItem"] as? [String: Any])
        var card = try XCTUnwrap((wire["cards"] as? [[String: Any]])?.first)
        XCTAssertEqual(session["key"] as? String, key)
        card["status"] = draftOption == nil ? "open" : "drafted"
        if let draftOption { item["draftOption"] = draftOption; card["draftOption"] = draftOption }
        if let draft { item["draft"] = draft; card["draft"] = draft; card["status"] = "drafted" }
        if multiple { item["multiple"] = true; card["multiple"] = true }
        var cards = [card]
        if second {
            var other = card
            other["id"] = "decision:d2"; other["sourceId"] = "d2"; other["number"] = 8; other["title"] = "Ship it?"
            other["status"] = "open"; other["draftOption"] = nil; other["draft"] = nil
            cards.append(other)
            notifications["pendingDecisionIDs"] = ["d1", "d2"]
        }
        session["latest"] = item
        session["pendingItem"] = item
        session["items"] = stagedOnly ? [] : [item]
        notifications["sessions"] = [session]
        // The hub lists every decision with an unsent pick or note in `staged` (`widgetSnapshot`), whatever its session
        // lists.
        notifications["staged"] = stagedOnly || draftOption != nil || draft != nil ? [item] : []
        var state = try XCTUnwrap(wire["state"] as? [String: Any])
        var preferences = try XCTUnwrap(state["preferences"] as? [String: Any])
        preferences["decisionClick"] = decisionClick
        preferences["stagedOnLeave"] = stagedOnLeave
        state["preferences"] = preferences
        wire["state"] = state
        wire["cards"] = cards
        wire["notifications"] = notifications
        return String(decoding: try JSONSerialization.data(withJSONObject: wire), as: UTF8.self)
    }

    /// `binary`: a tools executable that answers every call, for a test that needs the journal to drain.
    static func model(root: URL? = nil, defaults given: UserDefaults? = nil, binary: URL? = nil) -> WidgetModel {
        let defaults = given ?? UserDefaults(suiteName: "widget.staging." + UUID().uuidString)!
        return WidgetModel(binaryPath: binary?.path ?? root?.appendingPathComponent("missing-tools").path ?? "/fixture/tools",
            stateRoot: root?.path ?? FileManager.default.temporaryDirectory.path,
            defaults: defaults, appearance: NativeSettingsAppearance(defaults: defaults,
                notificationNamespace: "staging." + UUID().uuidString, observeExternalChanges: false))
    }
}

/// Staged decisions (Martin, 2026-10-23): a click stages the pick, closing with staged ones asks first, and the
/// answer to that question sends, keeps or discards them.
@MainActor
final class WidgetStagingTests: XCTestCase {
    private let key = StagingFixture.key

    private func snapshot(draftOption: String?, decisionClick: String = "stage", stagedOnly: Bool = false,
                          stagedOnLeave: String = "ask", draft: String? = nil) throws -> String {
        try StagingFixture.snapshot(draftOption: draftOption, decisionClick: decisionClick, stagedOnly: stagedOnly,
                                    stagedOnLeave: stagedOnLeave, draft: draft)
    }

    private func names(_ actions: [WidgetJSON]) -> [String] {
        actions.compactMap { value in
            guard case .object(let fields) = value, case .string(let name) = fields["action"] else { return nil }
            return name
        }
    }

    /// A pick staged here through the staging engine, as the widget's clicks stage it: shown at once, its write runs
    /// through `actionRunner` (the old `markPending` showed a pick with no write behind it).
    private func stageHere(_ model: WidgetModel, _ id: String, _ option: String, item: WidgetInboxItem? = nil,
                           note: String? = nil) {
        model.stage(id: id, sessionId: "fixture-staged", revision: item?.revision ?? 1, option: option, note: note,
                    item: item)
    }

    private func journalRoot() throws -> URL {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("widget-staging-" + UUID().uuidString)
        try FileManager.default.createDirectory(at: root.appendingPathComponent("native-submissions"),
                                                withIntermediateDirectories: true)
        return root
    }

    private func journalPayload(_ root: URL) throws -> [String: Any] {
        let directory = root.appendingPathComponent("native-submissions")
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "json" }
        XCTAssertEqual(files.count, 1, "the answer is durably queued before the composer clears")
        let file = try XCTUnwrap(files.first)
        let object = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any])
        return try XCTUnwrap(object["payload"] as? [String: Any])
    }

    func testReturnNeverSendsADialogEvenWhenDecisionClicksStage() {
        XCTAssertFalse(WidgetModel.returnStagesChoice(kind: "dialog", decisionClickStages: true))
        XCTAssertFalse(WidgetModel.returnStagesChoice(kind: "decision", decisionClickStages: false))
        XCTAssertTrue(WidgetModel.returnStagesChoice(kind: "decision", decisionClickStages: true))
    }

    func testDialogPickUsesFullKeyAndDoesNotStage() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        let sent = expectation(description: "dialog action")
        var request: WidgetJSON?
        model.actionRunner = { value in
            request = value
            sent.fulfill()
            return ["delivered": false, "uncertain": true, "detail": "The option key was sent; check the dialog before retrying."]
        }
        let fullKey = "claude:fixture-session:tool:call"
        let card = WidgetCard(id: "dialog:" + fullKey, kind: "dialog", sessionKey: key, sourceId: fullKey,
                              at: 1, title: "Question", body: "", status: "waiting", choices: [],
                              attachments: [], refs: [], read: false)
        XCTAssertTrue(card.needsAnswer)
        model.choose(card, option: "b")
        await fulfillment(of: [sent], timeout: 2)
        let finished = await model.waitForShutdownMutations()
        XCTAssertTrue(finished)
        XCTAssertEqual(request, ["action": "dialog-answer", "key": .string(fullKey), "option": "b"])
        XCTAssertNil(model.stagedOption(fullKey, stored: nil))
        XCTAssertTrue(model.notice?.contains("not confirmed") == true)
    }

    func testDialogNumberKeyUsesTheDialogRoute() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var wire = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(snapshot(draftOption: nil).utf8)) as? [String: Any])
        var cards = try XCTUnwrap(wire["cards"] as? [[String: Any]])
        let fullKey = "claude:fixture-session:tool:call"
        cards[0]["id"] = "dialog:" + fullKey
        cards[0]["kind"] = "dialog"
        cards[0]["sourceId"] = fullKey
        cards[0]["status"] = "waiting"
        wire["cards"] = cards
        let sent = expectation(description: "keyboard dialog action")
        var request: WidgetJSON?
        model.actionRunner = { value in
            if case .object(let fields) = value, fields["action"] == "dialog-answer" {
                request = value
                sent.fulfill()
            }
            return ["delivered": false, "uncertain": true, "detail": "Check the dialog."]
        }
        model.receive([String(decoding: try JSONSerialization.data(withJSONObject: wire), as: UTF8.self)])
        model.select(key)
        model.selectedCardID = "dialog:" + fullKey
        XCTAssertEqual(model.answerCard?.sourceId, fullKey)
        model.choose(option: "a")
        await fulfillment(of: [sent], timeout: 2)
        XCTAssertEqual(request, ["action": "dialog-answer", "key": .string(fullKey), "option": "a"])
    }

    func testAPickStagesAndClosingAsksThenSendsOneBatch() async throws {
        let defaults = UserDefaults(suiteName: "widget.staging." + UUID().uuidString)!
        let model = WidgetModel(binaryPath: "/fixture/tools", stateRoot: FileManager.default.temporaryDirectory.path,
            defaults: defaults, appearance: NativeSettingsAppearance(defaults: defaults,
                notificationNamespace: "staging." + UUID().uuidString, observeExternalChanges: false))
        defer { model.stop() }
        var actions: [WidgetJSON] = []
        model.actionRunner = { value in
            actions.append(value)
            return ["sent": 1, "failed": 0]
        }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)

        model.choose(card, option: "a")
        XCTAssertEqual(model.stagedOption("d1", stored: nil), "a", "the pick shows at once, before the hub answers")
        try await Task.sleep(for: .milliseconds(200))
        let ledger = try XCTUnwrap(actions.last)
        guard case .object(let fields) = ledger else { return XCTFail("not an object") }
        XCTAssertEqual(fields["action"], .string("ledger"))
        XCTAssertEqual(fields["state"], .string("drafted"))
        XCTAssertEqual(fields["draftOption"], .string("a"))
        XCTAssertFalse(names(actions).contains("submit"), "a staged pick sends nothing")

        model.receive([try snapshot(draftOption: "a")])
        XCTAssertEqual(model.stagedItems.map(\.sourceId), ["d1"])
        XCTAssertTrue(model.decisions.pending.isEmpty, "the snapshot now shows the pick")

        model.expanded = .right
        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt, "closing with a staged decision asks first")
        XCTAssertEqual(model.expanded, .right, "and keeps the panel open while it asks")

        model.resolveStagedLeave("send")
        XCTAssertEqual(model.expanded, .right, "the panel stays open until the hub answers")
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(model.expanded, .right, "the delivered note stays readable before the panel folds")
        try await Task.sleep(for: .milliseconds(2600))
        XCTAssertNil(model.expanded, "and closes once every answer was delivered")
        XCTAssertEqual(names(actions).last, "send-staged")
        XCTAssertEqual(WidgetModel.stagedSummary(model.stagedItems), "1 decision will be sent to 1 session")
    }

    /// Each decision's own answer keeps its own unsent words, and the reply box keeps its own: one draft per session
    /// used to open the next decision with the words typed for another (Martin, 2026-10-28).
    func testEachDecisionKeepsItsOwnAnswerText() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try StagingFixture.snapshot(draftOption: nil, second: true)])
        model.select(key)
        let first = try XCTUnwrap(model.cards.first { $0.sourceId == "d1" })
        let second = try XCTUnwrap(model.cards.first { $0.sourceId == "d2" })

        model.setText("a reply")
        model.openOwnAnswer(first)
        XCTAssertEqual(model.draft.text, "", "the reply stays in the reply box")
        model.setText("for d1 only")
        model.openOwnAnswer(second)
        XCTAssertEqual(model.draft.text, "", "the next decision opens empty, not with d1's words")
        model.setText("for d2")
        model.openOwnAnswer(first)
        XCTAssertEqual(model.draft.text, "for d1 only", "d1 gets its own words back")
        model.selectedCardID = second.id
        XCTAssertNil(model.ownAnswerCardID, "selecting another card closes the own answer")
        XCTAssertEqual(model.draft.text, "a reply", "and the reply box shows its own text, not d1's")
        model.openOwnAnswer(first)
        model.takeOwnAnswerIntoReply()
        XCTAssertEqual(model.draft.text, "a reply\nfor d1 only", "Reply instead moves the words into the reply box")
        model.openOwnAnswer(second)
        XCTAssertEqual(model.draft.text, "for d2")
    }

    /// A quit with an own answer open keeps both texts in their own fields: the decision's words parked under it, the
    /// reply restored as the session's draft.
    func testAnOpenOwnAnswerSurvivesARestartInItsOwnField() throws {
        let defaults = UserDefaults(suiteName: "widget.staging." + UUID().uuidString)!
        let model = StagingFixture.model(defaults: defaults)
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try StagingFixture.snapshot(draftOption: nil, second: true)])
        model.select(key)
        let first = try XCTUnwrap(model.cards.first { $0.sourceId == "d1" })
        model.setText("a reply")
        model.openOwnAnswer(first)
        model.setText("for d1 only")
        model.stop()

        let restarted = StagingFixture.model(defaults: defaults)
        defer { restarted.stop() }
        restarted.actionRunner = { _ in ["ok": true] }
        restarted.receive([try StagingFixture.snapshot(draftOption: nil, second: true)])
        restarted.select(key)
        XCTAssertEqual(restarted.draft.text, "a reply", "the reply comes back as the session's draft")
        restarted.openOwnAnswer(try XCTUnwrap(restarted.cards.first { $0.sourceId == "d1" }))
        XCTAssertEqual(restarted.draft.text, "for d1 only", "and the decision gets its own words back")
    }

    func testUnstageRestoresTheNoteWithoutChangingTheReply() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: "a", draft: "staged note")])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        model.setText("reply text")
        model.unstage(card)
        XCTAssertEqual(model.draft.text, "staged note")
        model.ownAnswerCardID = nil
        XCTAssertEqual(model.draft.text, "reply text")
    }

    /// A click beside the leave question, its Dismiss or its close button ends the question and keeps the panel open
    /// with everything staged.
    func testLeaveQuestionStayKeepsThePanelOpen() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        model.expanded = .right
        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt)
        model.resolveStagedLeave("stay")
        XCTAssertFalse(model.stagedLeavePrompt)
        XCTAssertEqual(model.expanded, .right, "the panel stays open")
        XCTAssertEqual(model.stagedItems.map(\.sourceId), ["d1"], "and the decision stays staged")
        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt, "the next close asks again: stay answered nothing")
    }

    /// Return stages the note; Return again on the now empty field sends that staged decision to its session.
    func testSecondReturnOnAnEmptyOwnAnswerSendsTheStagedDecision() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var actions: [WidgetJSON] = []
        model.actionRunner = { payload in
            actions.append(payload)
            return ["sent": 1, "failed": 0, "ok": true]
        }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        model.openOwnAnswer(card)
        model.setText("only after the tests")
        model.returnInOwnAnswer(command: false)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(model.draft.text, "", "the first Return stages the note and empties the field")
        XCTAssertFalse(names(actions).contains("send-staged"), "staging sends nothing")
        model.returnInOwnAnswer(command: false)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(names(actions).contains("send-staged"), "the second Return sends the staged decision")
    }

    func testEmptyReturnWithMediaFallsThroughInsteadOfSendingTheStagedDecision() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        model.openOwnAnswer(card)
        model.drafts[key] = WidgetDraft(assetIds: ["fixture-image"])
        XCTAssertFalse(model.emptyReturnOnStaged(card), "media must go through the ordinary answer path")
        XCTAssertEqual(model.draft.assetIds, ["fixture-image"])
    }

    /// A change in the settings window shows in the widget at once, and a snapshot written before it does not take it
    /// back (Martin, 2026-10-28: "all settings which affect the ui should be realtime").
    func testLivePreferencesShowAtOnceAndOutliveAStaleSnapshot() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: nil)])
        model.preferenceStore.liveWindow = 0.3
        model.showLivePreferences(["previewWidth": .number(400), "sidePosition": .number(0.3)])
        XCTAssertEqual(model.agentsPreviewWidth, 400)
        XCTAssertEqual(model.snapshot?.state.preferences.sidePosition, 0.3)
        model.receive([try snapshot(draftOption: nil)])
        XCTAssertEqual(model.agentsPreviewWidth, 400, "a snapshot from before the change keeps the live value")
        XCTAssertEqual(model.snapshot?.state.preferences.sidePosition, 0.3)
        // After the window (8 s live, 0.3 s here), with no write and no new snapshot, the stored value shows again.
        let expired = expectation(description: "the live value ends")
        Task { @MainActor in
            try await Task.sleep(for: .seconds(0.6))
            XCTAssertEqual(model.agentsPreviewWidth, WidgetModel.defaultPreviewWidth)
            expired.fulfill()
        }
        wait(for: [expired], timeout: 3)
    }

    func testUnrelatedLiveNotesDoNotExtendEarlierPreference() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.receive([try snapshot(draftOption: nil)])
        let savedPosition = model.snapshot?.state.preferences.sidePosition
        model.preferenceStore.liveWindow = 0.3
        model.showLivePreferences(["sidePosition": .number(0.3)])
        try await Task.sleep(for: .seconds(0.2))
        model.showLivePreferences(["previewWidth": .number(400)])
        try await Task.sleep(for: .seconds(0.25))
        XCTAssertEqual(model.snapshot?.state.preferences.sidePosition, savedPosition)
        XCTAssertEqual(model.agentsPreviewWidth, 400)
        try await Task.sleep(for: .seconds(0.25))
        XCTAssertEqual(model.agentsPreviewWidth, WidgetModel.defaultPreviewWidth)
    }

    /// A slider posts up to 60 notes a second. The widget applies the first at once, merges the rest, applies the last
    /// one after the interval, and publishes nothing for a value it already shows.
    func testABurstOfLiveNotesIsAppliedFirstAndLastOnly() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.receive([try snapshot(draftOption: nil)])
        model.preferenceStore.liveApplyInterval = 0.2
        var published = 0
        model.presentationChanged = { published += 1 }
        for width in stride(from: 300, through: 400, by: 10) {
            model.showLivePreferences(["previewWidth": .number(Double(width))])
        }
        XCTAssertEqual(model.agentsPreviewWidth, 300, "the first note shows at once")
        XCTAssertEqual(published, 1, "the notes inside the interval wait")
        let applied = expectation(description: "the last note is applied")
        Task { @MainActor in
            try await Task.sleep(for: .seconds(0.4))
            XCTAssertEqual(model.agentsPreviewWidth, 400, "the last note always lands")
            XCTAssertEqual(published, 2)
            model.showLivePreferences(["previewWidth": .number(400)])
            XCTAssertEqual(published, 2, "the same value again publishes nothing")
            applied.fulfill()
        }
        wait(for: [applied], timeout: 3)
    }

    /// A live note skips the inbox rebuild, so what the preferences decide must match a full snapshot with them.
    func testALivePreferenceNoteMatchesAFullSnapshotWithTheSamePreferences() throws {
        let patch = ["previewFilter": "active", "previewSort": "recent", "railOrder": "stable", "inboxFilter": "decisions"]
        let live = StagingFixture.model()
        defer { live.stop() }
        live.receive([try snapshot(draftOption: nil)])
        live.showLivePreferences(patch.mapValues { WidgetJSON.string($0) })

        let full = StagingFixture.model()
        defer { full.stop() }
        var root = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(try snapshot(draftOption: nil).utf8)) as? [String: Any])
        var state = try XCTUnwrap(root["state"] as? [String: Any])
        var preferences = state["preferences"] as? [String: Any] ?? [:]
        preferences.merge(patch) { _, new in new }
        state["preferences"] = preferences
        root["state"] = state
        full.receive([String(decoding: try JSONSerialization.data(withJSONObject: root), as: UTF8.self)])

        XCTAssertEqual(live.preferences, full.preferences)
        XCTAssertEqual(live.inboxFilter, "decisions")
        XCTAssertEqual(live.inboxFilter, full.inboxFilter)
        XCTAssertEqual(live.previewList.map(\.key), full.previewList.map(\.key))
        XCTAssertEqual(live.railActivitySessions.map(\.key), full.railActivitySessions.map(\.key))
    }

    func testLiveSettingsNoteSkipsItsOwnPost() {
        let own: [AnyHashable: Any] = ["patch": #"{"sidePosition":0.3}"#, "pid": Int(ProcessInfo.processInfo.processIdentifier)]
        XCTAssertNil(WidgetLiveSettings.patch(from: own), "the posting process does not apply its own note twice")
        var other = own
        other["pid"] = 1
        XCTAssertEqual(WidgetLiveSettings.patch(from: other)?["sidePosition"], .number(0.3))
        XCTAssertNil(WidgetLiveSettings.patch(from: ["previewWidth": 300.0, "done": false]), "a width note is no patch")
    }

    func testStagedChipNamesTheSessionsThatHoldTheDecisions() {
        func item(_ id: String, _ key: String) -> WidgetInboxItem {
            WidgetInboxItem(id: "decision:" + id, sourceId: id, kind: "decision", key: key, at: 1, needsAnswer: true)
        }
        let titles = ["k-report": "report-2026-09"]
        let title: (String) -> String? = { titles[$0] }
        XCTAssertEqual(WidgetStagedChip.summary([item("a", "k-here"), item("b", "k-report")], here: "k-here", title: title),
                       "2 decisions staged (1 in this session, 1 to report-2026-09)")
        XCTAssertEqual(WidgetStagedChip.summary([item("a", "k-report"), item("b", "k-report")], here: "k-here", title: title),
                       "2 decisions staged (2 to report-2026-09)")
        XCTAssertEqual(WidgetStagedChip.summary([item("a", "k-here")], here: "k-here", title: title),
                       "1 decision staged in this session")
    }

    /// A direct option send keeps its staged note. An own answer queues its staged pick and typed text durably.
    func testSendAtOnceKeepsNoteAndOwnAnswerQueuesStagedPick() async throws {
        let root = try journalRoot()
        let model = StagingFixture.model(root: root)
        defer { model.stop() }
        var actions: [WidgetJSON] = []
        model.actionRunner = { value in
            actions.append(value)
            return ["sent": 1, "failed": 0]
        }
        model.receive([try snapshot(draftOption: "b", decisionClick: "send", draft: "because X")])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)

        func answering() -> [WidgetJSON] { actions.filter { names([$0]) != ["selection"] } }
        model.choose(card, option: "a")
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(names(answering()), ["ledger", "send-staged"], "stage, then send-staged; never the outbox")
        guard case .object(let pick) = try XCTUnwrap(answering().first) else { return XCTFail("not an object") }
        XCTAssertEqual(pick["draftOption"], .string("a"))
        XCTAssertNil(pick["draft"], "the staged note stays and goes with the pick")

        model.openOwnAnswer(card)
        model.setText("only for -fe")
        model.returnInOwnAnswer(command: true)
        let own = try journalPayload(root)
        XCTAssertEqual(own["kind"] as? String, "decision")
        XCTAssertEqual(own["id"] as? String, "d1")
        XCTAssertEqual(own["expectedRevision"] as? Int, 1)
        XCTAssertEqual(own["text"] as? String, "only for -fe")
        XCTAssertEqual(own["option"] as? String, "b", "the staged pick goes with the typed words")
        XCTAssertNil(model.ownAnswerCard)
        XCTAssertEqual(model.draft.text, "", "the words leave only after the journal is written")
    }

    /// Sends the fixture decision's ticked set ("ab") after `typing` ran on its card, and returns every action sent.
    private func sendTickedSet(_ model: WidgetModel, typing: (WidgetCard) -> Void) async throws -> [WidgetJSON] {
        var actions: [WidgetJSON] = []
        model.actionRunner = { value in
            actions.append(value)
            return ["sent": 1, "failed": 0, "ok": true]
        }
        model.receive([try StagingFixture.snapshot(draftOption: "ab", multiple: true)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        typing(card)
        model.sendStaged([card.sourceId], known: [WidgetModel.inboxItem(card)])
        try await Task.sleep(for: .milliseconds(300))
        return actions
    }

    /// A decision that takes any set, with letters ticked and words typed in its own answer field: its Send stages the
    /// words as the note with the set, then sends both. It sent the set alone, and the words left with the closed field
    /// (2026-11-10, a 957-character note).
    func testSendOnATickedSetCarriesTheWordsTypedInItsOwnAnswer() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        let actions = try await sendTickedSet(model) { card in
            XCTAssertTrue(card.takesSeveral, "the fixture decision takes a set")
            model.openOwnAnswer(card)
            model.setText("  both, and here is why  ")
        }
        let answering = actions.filter { names([$0]) != ["selection"] && names([$0]) != ["draft-text"] }
        XCTAssertEqual(names(answering), ["ledger", "send-staged"], "the words are staged with the set, then both go")
        guard case .object(let stage) = try XCTUnwrap(answering.first) else { return XCTFail("not an object") }
        XCTAssertEqual(stage["draftOption"], .string("ab"), "the ticked set stays as it was")
        XCTAssertEqual(stage["draft"], .string("both, and here is why"), "the typed words go as the decision's note")
        XCTAssertEqual(model.draft.text, "", "the field empties once the hub has the note")
    }

    /// Words typed as a reply to the session (no decision's own answer open) are not an answer: Send sends the ticked
    /// set alone and the reply stays in the composer.
    func testSendOnATickedSetLeavesAReplyInTheComposer() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        let actions = try await sendTickedSet(model) { _ in model.setText("a follow-up, not an answer") }
        XCTAssertFalse(names(actions).contains("ledger"), "nothing is staged from a reply")
        XCTAssertTrue(names(actions).contains("send-staged"), "the ticked set goes")
        XCTAssertEqual(model.draft.text, "a follow-up, not an answer", "the reply stays where it was typed")
    }

    func testOwnAnswerSendButtonKeepsTheStagedPick() async throws {
        let root = try journalRoot()
        let model = StagingFixture.model(root: root)
        defer { model.stop() }
        model.actionRunner = { _ in ["sent": 1, "failed": 0] }
        model.receive([try snapshot(draftOption: "b")])
        model.select(key)
        model.openOwnAnswer(try XCTUnwrap(model.cards.first))
        model.setText("because")
        model.send()
        let fields = try journalPayload(root)
        XCTAssertEqual(fields["kind"] as? String, "decision")
        XCTAssertEqual(fields["id"] as? String, "d1")
        XCTAssertEqual(fields["expectedRevision"] as? Int, 1)
        XCTAssertEqual(fields["option"] as? String, "b")
        XCTAssertEqual(fields["text"] as? String, "because")
        XCTAssertNil(model.ownAnswerCard)
        XCTAssertEqual(model.draft.text, "")
    }

    func testOwnAnswerKeepsTextWhenJournalWriteIsRejected() throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("widget-missing-" + UUID().uuidString)
        let model = StagingFixture.model(root: root)
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: "b")])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        model.openOwnAnswer(card)
        model.setText("keep this note")
        model.send()
        XCTAssertEqual(model.ownAnswerCard?.id, card.id)
        XCTAssertEqual(model.draft.text, "keep this note")
        XCTAssertNotNil(model.error, "a rejected journal write is reported")
    }

    func testOwnAnswerRetainsItsJournalWhenBackendRejectsTheEnqueue() async throws {
        let root = try journalRoot()
        let model = StagingFixture.model(root: root)
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: "b")])
        model.select(key)
        model.openOwnAnswer(try XCTUnwrap(model.cards.first))
        model.setText("keep this note")
        model.send()
        let drained = expectation(description: "outbox enqueue attempted")
        model.afterMutations { drained.fulfill() }
        await fulfillment(of: [drained], timeout: 3)
        XCTAssertNotNil(model.error, "the unavailable backend reports the failed enqueue")
        let payload = try journalPayload(root)
        XCTAssertEqual(payload["text"] as? String, "keep this note")
        XCTAssertEqual(payload["option"] as? String, "b")
        XCTAssertEqual(payload["expectedRevision"] as? Int, 1, "the backend rejects a newer decision revision")
    }

    func testNoteOnlyStageIsCountedBeforeSnapshotAndClearIsNot() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in [:] }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        model.setText("a note")
        model.saveDraft(card)
        XCTAssertEqual(model.stagedForLeave.first?.draft, "a note")
        model.expanded = .right
        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt)
        stageHere(model, "d1", "a", item: WidgetModel.inboxItem(card))
        XCTAssertEqual(model.stagedForLeave.first?.draft, "a note", "a later pick keeps the pending note")
        model.discardStaged(["d1"])
        XCTAssertTrue(model.stagedForLeave.isEmpty, "a discard is not a note-only stage")
    }

    func testOlderStageCompletionCannotClearOrAcknowledgeANewerNote() async throws {
        for firstFails in [true, false] {
            let model = StagingFixture.model()
            defer { model.stop() }
            model.receive([try snapshot(draftOption: nil)])
            model.select(key)
            let card = try XCTUnwrap(model.cards.first)
            let firstStarted = expectation(description: "first stage started")
            let secondStarted = expectation(description: "second stage started")
            let finished = expectation(description: "stages finished")
            var first: CheckedContinuation<WidgetJSON, Error>?
            var second: CheckedContinuation<WidgetJSON, Error>?
            var calls = 0
            model.actionRunner = { request in
                guard case .object(let fields) = request, fields["action"] == "ledger" else { return ["ok": true] }
                calls += 1
                return try await withCheckedThrowingContinuation { continuation in
                    if calls == 1 { first = continuation; firstStarted.fulfill() }
                    else { second = continuation; secondStarted.fulfill() }
                }
            }
            model.setText("first note")
            model.saveDraft(card)
            await fulfillment(of: [firstStarted], timeout: 1)
            model.setText("newer note")
            model.saveDraft(card)
            if firstFails {
                try XCTUnwrap(first).resume(throwing: ToolsBridgeError.refused("fixture refusal"))
            } else {
                try XCTUnwrap(first).resume(returning: ["ok": true])
            }
            await fulfillment(of: [secondStarted], timeout: 1)
            XCTAssertEqual(model.stagedForLeave.first?.draft, "newer note", "the later stage stays visible")
            XCTAssertNil(model.decisions.pending[card.sourceId]?.doneAt,
                         "the earlier success cannot acknowledge the later write")
            model.expanded = .right
            model.requestCollapse()
            XCTAssertTrue(model.stagedLeavePrompt, "an immediate leave still sees the pending note")
            model.afterMutations { finished.fulfill() }
            try XCTUnwrap(second).resume(returning: ["ok": true])
            await fulfillment(of: [finished], timeout: 1)
            XCTAssertNotNil(model.decisions.pending[card.sourceId]?.doneAt, "the matching success acknowledges the note")
        }
    }

    func testOptionStageCarriesPendingNoteAfterTheEarlierWriteFails() async throws {
        for note in ["keep this note", ""] {
            let model = StagingFixture.model()
            defer { model.stop() }
            model.receive([try snapshot(draftOption: nil, draft: "stored note")])
            model.select(key)
            let card = try XCTUnwrap(model.cards.first)
            let firstStarted = expectation(description: "note write started")
            let secondStarted = expectation(description: "option write started")
            let finished = expectation(description: "option write completed")
            var first: CheckedContinuation<WidgetJSON, Error>?
            var second: CheckedContinuation<WidgetJSON, Error>?
            var writes: [[String: WidgetJSON]] = []
            model.actionRunner = { request in
                guard case .object(let fields) = request, fields["action"] == "ledger" else { return ["ok": true] }
                writes.append(fields)
                return try await withCheckedThrowingContinuation { continuation in
                    if writes.count == 1 { first = continuation; firstStarted.fulfill() }
                    else { second = continuation; secondStarted.fulfill() }
                }
            }
            model.setText(note)
            model.saveDraft(card)
            await fulfillment(of: [firstStarted], timeout: 1)
            model.choose(card, option: "a")
            try XCTUnwrap(first).resume(throwing: ToolsBridgeError.refused("fixture refusal"))
            await fulfillment(of: [secondStarted], timeout: 1)
            XCTAssertEqual(writes[1]["draftOption"], .string("a"))
            XCTAssertEqual(writes[1]["draft"], .string(note), "the option write retries the pending note or clear")
            model.afterMutations { finished.fulfill() }
            try XCTUnwrap(second).resume(returning: ["ok": true])
            await fulfillment(of: [finished], timeout: 1)
            XCTAssertEqual(model.stagedForLeave.first?.draft, note)
        }
    }

    func testConfirmedSnapshotBeforeSendStageCompletionStillSends() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.receive([try snapshot(draftOption: nil, decisionClick: "send")])
        model.select(key)
        let item = try XCTUnwrap(model.inboxOverviewItems.first)
        let started = expectation(description: "stage started")
        let sent = expectation(description: "matching stage sent")
        var held: CheckedContinuation<WidgetJSON, Never>?
        model.actionRunner = { request in
            guard case .object(let fields) = request else { return ["ok": true] }
            if fields["action"] == "send-staged" { sent.fulfill(); return ["sent": 1, "failed": 0] }
            guard fields["action"] == "ledger" else { return ["ok": true] }
            return await withCheckedContinuation { continuation in
                held = continuation
                started.fulfill()
            }
        }
        model.choose(item, option: "a")
        await fulfillment(of: [started], timeout: 1)
        var confirmed = item
        confirmed.draftOption = "a"
        model.reconcileStaged([confirmed])
        XCTAssertNotNil(model.decisions.pending[item.sourceId], "the write still runs, so the snapshot confirms nothing yet")
        try XCTUnwrap(held).resume(returning: ["ok": true])
        await fulfillment(of: [sent], timeout: 1)
        XCTAssertNil(model.decisions.pending[item.sourceId], "the landed write was sent and the pick is forgotten")
    }

    func testOlderSendAtOnceDoesNotSendANewerNote() async throws {
        for fromCard in [false, true] {
            let model = StagingFixture.model()
            defer { model.stop() }
            model.receive([try snapshot(draftOption: nil, decisionClick: "send")])
            model.select(key)
            let item = try XCTUnwrap(model.inboxOverviewItems.first)
            let card = try XCTUnwrap(model.cards.first)
            let firstStarted = expectation(description: "send-at-once stage started")
            let secondStarted = expectation(description: "newer stage started")
            let finished = expectation(description: "newer stage finished")
            let explicitlySent = expectation(description: "newer note sent by explicit action")
            var first: CheckedContinuation<WidgetJSON, Never>?
            var second: CheckedContinuation<WidgetJSON, Never>?
            var calls = 0
            var sent = false
            model.actionRunner = { request in
                guard case .object(let fields) = request else { return ["ok": true] }
                if fields["action"] == "send-staged" {
                    sent = true
                    explicitlySent.fulfill()
                    return ["sent": 1, "failed": 0]
                }
                guard fields["action"] == "ledger" else { return ["ok": true] }
                calls += 1
                return await withCheckedContinuation { continuation in
                    if calls == 1 { first = continuation; firstStarted.fulfill() }
                    else { second = continuation; secondStarted.fulfill() }
                }
            }
            if fromCard { model.choose(card, option: "a") } else { model.choose(item, option: "a") }
            await fulfillment(of: [firstStarted], timeout: 1)
            model.setText("newer note")
            model.saveDraft(card)
            try XCTUnwrap(first).resume(returning: ["ok": true])
            await fulfillment(of: [secondStarted], timeout: 1)
            XCTAssertEqual(model.stagedForLeave.first?.draft, "newer note")
            model.afterMutations { finished.fulfill() }
            try XCTUnwrap(second).resume(returning: ["ok": true])
            await fulfillment(of: [finished], timeout: 1)
            XCTAssertFalse(sent, "the earlier send must not deliver the later staged note")
            XCTAssertEqual(model.stagedForLeave.first?.draft, "newer note")
            model.sendStaged([card.sourceId], known: model.stagedForLeave)
            await fulfillment(of: [explicitlySent], timeout: 1)
        }
    }

    func testFailedOlderDiscardCannotClearANewerNote() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        let discardStarted = expectation(description: "discard started")
        let stageStarted = expectation(description: "later stage started")
        let finished = expectation(description: "later stage finished")
        var discard: CheckedContinuation<WidgetJSON, Error>?
        var stage: CheckedContinuation<WidgetJSON, Error>?
        model.actionRunner = { request in
            guard case .object(let fields) = request, case .string(let action) = fields["action"],
                  action == "unstage" || action == "ledger" else { return ["ok": true] }
            return try await withCheckedThrowingContinuation { continuation in
                if action == "unstage" { discard = continuation; discardStarted.fulfill() }
                else { stage = continuation; stageStarted.fulfill() }
            }
        }
        model.discardStaged([card.sourceId])
        await fulfillment(of: [discardStarted], timeout: 1)
        model.setText("newer note")
        model.saveDraft(card)
        try XCTUnwrap(discard).resume(throwing: ToolsBridgeError.refused("fixture refusal"))
        await fulfillment(of: [stageStarted], timeout: 1)
        XCTAssertEqual(model.stagedForLeave.first?.draft, "newer note")
        model.afterMutations { finished.fulfill() }
        try XCTUnwrap(stage).resume(returning: ["ok": true])
        await fulfillment(of: [finished], timeout: 1)
        XCTAssertNotNil(model.decisions.pending[card.sourceId]?.doneAt)
    }

    func testSettledSnapshotBeforeOrAfterSendCallbackKeepsOutcome() async throws {
        for snapshotBeforeCallback in [true, false] {
            for delivered in [true, false] {
                let model = StagingFixture.model()
                defer { model.stop() }
                var wire = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(snapshot(draftOption: "a").utf8))
                wire.state.preferences.sendCloseSeconds = 0
                model.receive([String(decoding: try JSONEncoder().encode(wire), as: UTF8.self)])
                let item = try XCTUnwrap(model.stagedItems.first)
                let side = WidgetSurfaceID(edge: .right)
                let started = expectation(description: "send-staged reached backend")
                let finished = expectation(description: "send callback completed")
                var release: CheckedContinuation<WidgetJSON, Never>?
                model.actionRunner = { request in
                    if case .object(let fields) = request, fields["action"] == "send-staged" {
                        return await withCheckedContinuation { continuation in
                            release = continuation
                            started.fulfill()
                        }
                    }
                    return ["ok": true]
                }
                model.showPeek(item, on: side, seconds: 0)
                model.sendStaged([item.sourceId])
                XCTAssertTrue(model.sendingDecisionIDs.contains(item.sourceId))
                XCTAssertTrue(model.alertPopup.keepsSettled(item))
                var unrelated = item
                unrelated.sourceId = "another-decision"
                XCTAssertFalse(model.alertPopup.keepsSettled(unrelated), "another send must not hold an unrelated alert")
                await fulfillment(of: [started], timeout: 1)
                let reply: WidgetJSON = delivered
                    ? ["sent": 1, "queued": 0, "failed": 0]
                    : ["sent": 0, "queued": 1, "failed": 0,
                       "sessions": [["session": "fixture-staged",
                                     "result": ["delivered": false, "detail": "No cmux pane runs this session."]]]]
                var summary = WidgetInboxSummary(unread: 0, needsAnswer: 0, complete: true, truncated: false, sessions: [])
                summary.pendingDecisionIDs = []
                if snapshotBeforeCallback {
                    model.updateInbox(summary)
                    XCTAssertEqual(model.alertPopup.item?.sourceId, item.sourceId, "an in-flight send keeps its popup")
                    XCTAssertNil(model.alertPopup.outcome, "the backend has not answered yet")
                }
                model.afterMutations { finished.fulfill() }
                try XCTUnwrap(release, "the backend continuation must be held").resume(returning: reply)
                await fulfillment(of: [finished], timeout: 1)
                XCTAssertFalse(model.sendingDecisionIDs.contains(item.sourceId), "the callback releases the in-flight ID")
                XCTAssertEqual(model.alertPopup.outcome?.tone, delivered ? .success : .warning)
                XCTAssertEqual(model.alertPopup.item?.sourceId, item.sourceId, "the real callback shows its outcome")
                if !snapshotBeforeCallback { model.updateInbox(summary) }
                XCTAssertEqual(model.alertPopup.outcome?.tone, delivered ? .success : .warning,
                               "settlement must not close a displayed outcome")
                if !delivered {
                    XCTAssertEqual(model.alertPopup.outcome?.sendAgain.map(\.sourceId), [item.sourceId],
                                   "absence from pending IDs does not prove the answer was delivered")
                }
                model.endPeek(advance: false)
            }
        }
    }

    /// Decision audit F10: a pick shown here gives way once its row is written after the pick landed, whatever the
    /// row holds, and a pick no snapshot confirms expires; it used to stay until the widget restarted.
    func testAPendingPickGivesWayToANewerRowAndExpires() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        var seconds = Date().timeIntervalSince1970
        model.decisions.now = { seconds }
        stageHere(model, "d1", "a")
        await model.decisionWritesEnded()
        seconds += 1
        let row = WidgetInboxItem(id: "decision:d1", sourceId: "d1", kind: "decision", key: key, at: 1,
                                  needsAnswer: true, number: 7, revision: 1, draftOption: "b",
                                  updatedAt: (seconds - 1.5) * 1000)
        model.reconcileStaged([row])
        XCTAssertEqual(model.stagedOption("d1", stored: "b"), "a", "a row from before the pick does not replace it")
        var newer = row
        newer.updatedAt = seconds * 1000
        model.reconcileStaged([newer])
        XCTAssertEqual(model.stagedOption("d1", stored: "b"), "b", "a row written after the pick landed is the truth")

        stageHere(model, "d1", "a")
        seconds += 20
        model.reconcileStaged([])
        XCTAssertEqual(model.decisions.pending["d1"]?.option, "a",
                       "a write the hub has not answered keeps its pick, so a slow hub does not make it go and come back")
        await model.decisionWritesEnded()
        seconds += 20
        model.reconcileStaged([])
        XCTAssertNil(model.decisions.pending["d1"], "a pick no snapshot confirmed in time after the hub took it stops showing")
        XCTAssertTrue(model.pendingStageItems.isEmpty && model.stageAgain.isEmpty)

        model.discardStaged(["d1"])
        await model.decisionWritesEnded()
        seconds += 70
        model.reconcileStaged([row])
        XCTAssertNil(model.decisions.pending["d1"], "a clear no snapshot shows stops showing after a minute")
    }

    /// 2026-11-10, a Mac at load 500: the write of a pick was killed at its 120 s limit and the pick was dropped, and
    /// a minute into that wait it had already stopped showing. No answer is not a refusal, so the pick stays.
    func testAPickWhoseStageWriteGotNoAnswerStaysAndCanBeTriedAgain() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        var writes = 0
        model.actionRunner = { request in
            guard case .object(let fields) = request, fields["action"] == "ledger" else { return ["ok": true] }
            writes += 1
            if writes == 1 { throw ToolsBridgeError.timeout(seconds: WidgetModel.stageWriteTimeoutSeconds) }
            return ["ok": true]
        }
        model.choose(card, option: "a")
        await model.decisionWritesEnded()
        XCTAssertEqual(model.stagedOption(card.sourceId, stored: nil), "a", "a pick the hub did not answer stays shown")
        XCTAssertEqual(model.noticeAction?.title, "Try again")
        XCTAssertEqual(model.notice, "The hub did not answer within 30 seconds, so this pick is not saved yet. It stays here.")

        model.decisions.now = { Date().timeIntervalSince1970 + 70 }
        model.reconcileStaged([])
        XCTAssertEqual(model.decisions.pending[card.sourceId]?.option, "a", "no clock drops a pick the hub never took")

        model.noticeAction?.run()
        await model.decisionWritesEnded()
        XCTAssertEqual(writes, 2, "Try again writes the same pick once more")
        XCTAssertNotNil(model.decisions.pending[card.sourceId]?.doneAt, "the answered write is acknowledged")
        XCTAssertEqual(model.decisions.pending[card.sourceId]?.unsaved, false)
    }

    /// A pick whose write still runs (queued behind another call to the hub) keeps showing past the minute.
    func testAPickWhoseStageWriteStillRunsDoesNotExpire() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        stageHere(model, "d1", "a")
        XCTAssertTrue(model.decisions.isWriting("d1"), "the write has not run yet")
        model.decisions.now = { Date().timeIntervalSince1970 + 70 }
        model.reconcileStaged([])
        XCTAssertEqual(model.decisions.pending["d1"]?.option, "a")
    }

    /// Decision audit F16: Esc right after a pick, before any snapshot lists it, still asks about it.
    func testANewerStageDuringASendAsksOnLeave() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        stageHere(model, card.sourceId, "a", item: WidgetModel.inboxItem(card), note: "first")
        model.sendingDecisionIDs.insert(card.sourceId)
        model.sendingStages[card.sourceId] = WidgetSendingStage(version: model.decisions.version(card.sourceId),
                                                                option: "a", note: "first", sessionId: "fixture-staged",
                                                                startedAt: 0)
        model.keptStaged.insert(card.sourceId)
        XCTAssertTrue(model.stagedForLeave.isEmpty)
        stageHere(model, card.sourceId, "a", item: WidgetModel.inboxItem(card), note: "newer")
        XCTAssertEqual(model.stagedForLeave.first?.draft, "newer")
        model.expanded = .right
        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt)
    }

    /// A pick staged during a send and confirmed by a snapshot before the send answers is still its own stage: the
    /// confirmation clears the pending entry, and the older send must not read as the one that took it.
    func testANewerStageThatASnapshotConfirmsDuringASendStaysStaged() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        stageHere(model, card.sourceId, "a", item: WidgetModel.inboxItem(card), note: "first")
        await model.decisionWritesEnded()
        model.sendingDecisionIDs.insert(card.sourceId)
        model.sendingStages[card.sourceId] = WidgetSendingStage(version: model.decisions.lastVersion(card.sourceId),
                                                                option: "a", note: "first", sessionId: "fixture-staged",
                                                                startedAt: 0)
        stageHere(model, card.sourceId, "b", item: WidgetModel.inboxItem(card), note: "newer")
        await model.decisionWritesEnded()
        model.receive([try snapshot(draftOption: "b", draft: "newer")])
        XCTAssertNil(model.decisions.version(card.sourceId), "the snapshot confirmed the newer stage")
        XCTAssertFalse(model.sendTookNewest(card.sourceId), "the running send took the older stage")
        XCTAssertEqual(model.stagedToSend.map(\.sourceId), [card.sourceId], "the newer stage waits for its own Send")
    }

    /// Another surface writes its own draft while the send runs: the card shows that draft as staged, not the old send.
    func testAnotherSurfacesDraftDuringASendShowsAsStagedNotSending() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.decisions.now = { 0 }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        stageHere(model, card.sourceId, "a", item: WidgetModel.inboxItem(card), note: "first")
        await model.decisionWritesEnded()
        model.sendingDecisionIDs.insert(card.sourceId)
        model.sendingStages[card.sourceId] = WidgetSendingStage(version: model.decisions.lastVersion(card.sourceId),
                                                                option: "a", note: "first", sessionId: "fixture-staged",
                                                                startedAt: 0)
        model.receive([try snapshot(draftOption: "b", draft: "elsewhere")])
        XCTAssertNil(model.decisions.pending[card.sourceId], "the other draft overtook the landed pick")
        XCTAssertFalse(model.sendTookNewest(card.sourceId), "the running send did not take the other draft")
        XCTAssertEqual(model.stagePhase(card.sourceId, draftedAt: nil), .staged(since: nil, unsent: nil))
    }

    /// The send's own write bumps the row's time and keeps its draft: the card still shows the send.
    func testTheSendsOwnWriteKeepsTheCardSending() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.decisions.now = { 0 }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        stageHere(model, card.sourceId, "a", item: WidgetModel.inboxItem(card), note: "first")
        await model.decisionWritesEnded()
        model.sendingDecisionIDs.insert(card.sourceId)
        model.sendingStages[card.sourceId] = WidgetSendingStage(version: model.decisions.lastVersion(card.sourceId),
                                                                option: "a", note: "first", sessionId: "fixture-staged",
                                                                startedAt: 0)
        model.receive([try snapshot(draftOption: "a", draft: "first")])
        XCTAssertTrue(model.sendTookNewest(card.sourceId))
        XCTAssertEqual(model.stagePhase(card.sourceId, draftedAt: nil), .sending)
    }

    func testLeavingRightAfterAPickAsksAboutIt() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in [:] }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        model.choose(try XCTUnwrap(model.cards.first), option: "a")
        XCTAssertEqual(model.stagedItems, [], "no snapshot listed the pick yet")
        XCTAssertEqual(model.stagedForLeave.map(\.sourceId), ["d1"])
        model.expanded = .right
        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt, "the leave question asks about the pick made a moment ago")
    }

    /// A decision whose send runs is on its way: the leave question does not call it staged, and Esc closes.
    func testSendOnLeaveWithANewerStageStaysRetryableDuringTheEarlierSend() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        let started = expectation(description: "first send started")
        let finished = expectation(description: "first send released its ID")
        let retried = expectation(description: "new stage sent on a later leave")
        var held: CheckedContinuation<WidgetJSON, Error>?
        var sends = 0
        model.actionRunner = { request in
            guard case .object(let fields) = request, case .string(let action) = fields["action"],
                  action == DecisionAnswering.SendAction.sendStaged.rawValue else { return ["ok": true] }
            sends += 1
            if sends == 1 {
                return try await withCheckedThrowingContinuation { held = $0; started.fulfill() }
            }
            retried.fulfill()
            return ["ok": true]
        }
        model.receive([try snapshot(draftOption: "a", stagedOnLeave: "send")])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        model.sendStaged([card.sourceId])
        await fulfillment(of: [started], timeout: 1)
        let observation = model.$sendingDecisionIDs.dropFirst().filter(\.isEmpty).prefix(1).sink { _ in finished.fulfill() }
        defer { observation.cancel() }
        stageHere(model, card.sourceId, "b", item: WidgetModel.inboxItem(card), note: "new answer")
        model.expanded = .right
        model.requestCollapse()
        XCTAssertEqual(model.expanded, .right)
        XCTAssertFalse(model.keptStaged.contains(card.sourceId), "an unsent new stage must be offered on the next leave")
        XCTAssertEqual(model.stagedForLeave.first?.draft, "new answer")
        XCTAssertEqual(sends, 1)
        try XCTUnwrap(held).resume(returning: ["ok": true])
        await fulfillment(of: [finished], timeout: 1)
        model.requestCollapse()
        await fulfillment(of: [retried], timeout: 1)
        XCTAssertEqual(sends, 2)
    }

    func testLeavingWhileASendRunsDoesNotCallItStaged() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        let started = expectation(description: "send started")
        var held: CheckedContinuation<WidgetJSON, Error>?
        model.actionRunner = { request in
            guard case .object(let fields) = request, case .string(let action) = fields["action"],
                  action == DecisionAnswering.SendAction.sendStaged.rawValue else { return ["ok": true] }
            return try await withCheckedThrowingContinuation { continuation in
                held = continuation
                started.fulfill()
            }
        }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        XCTAssertEqual(model.stagedForLeave.map(\.sourceId), ["d1"], "a staged pick before its send")
        stageHere(model, card.sourceId, "a", item: WidgetModel.inboxItem(card))
        model.sendStaged([card.sourceId])
        await fulfillment(of: [started], timeout: 1)
        XCTAssertTrue(model.stagedForLeave.isEmpty, "a decision on its way is not staged")
        model.receive([try snapshot(draftOption: "a")])
        XCTAssertNil(model.decisions.pending[card.sourceId], "the snapshot confirmed the local stage")
        XCTAssertTrue(model.stagedForLeave.isEmpty, "confirmation preserves the identity of the stage being sent")
        model.expanded = .right
        model.requestCollapse()
        XCTAssertFalse(model.stagedLeavePrompt, "leaving while the send runs asks nothing")
        try XCTUnwrap(held).resume(returning: ["ok": true])
    }

    /// Waits until the send that runs released its decisions (its answer was read and applied).
    private func sendEnded(_ model: WidgetModel) async {
        let ended = expectation(description: "the send released its decisions")
        let watch = model.$sendingDecisionIDs.dropFirst().filter(\.isEmpty).prefix(1).sink { _ in ended.fulfill() }
        defer { watch.cancel() }
        await fulfillment(of: [ended], timeout: 2)
    }

    /// 2026-11-17: a delivered send left its pick staged here for 14 s, the leave question asked about the decision,
    /// and then read "0 decisions". A delivered decision shows Sending, then Sent until a snapshot drops it; its stage
    /// made here goes with the send, no close asks about it, and Send does not send it twice.
    func testADeliveredDecisionShowsSentUntilTheSnapshotAgreesAndNeverAsksOnLeave() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var seconds = Date().timeIntervalSince1970
        model.decisions.now = { seconds }
        model.actionRunner = { request in
            guard case .object(let fields) = request, fields["action"] == "send-staged" else { return ["ok": true] }
            return ["sent": 1, "queued": 0, "failed": 0, "sessions": [["session": "fixture-staged", "numbers": [7],
                                                                        "result": ["delivered": true]]]]
        }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        let item = WidgetModel.inboxItem(card)
        stageHere(model, card.sourceId, "a", item: item)
        XCTAssertEqual(model.stagePhase(card.sourceId, draftedAt: 5_000), .staged(since: seconds, unsent: nil),
                       "a pick staged here counts its age from the click, not from an older stage")
        await model.decisionWritesEnded()
        seconds += 2
        model.sendStaged([card.sourceId], known: [item])
        XCTAssertEqual(model.stagePhase(card.sourceId, draftedAt: nil), .sending)
        await sendEnded(model)
        XCTAssertEqual(model.stagePhase(card.sourceId, draftedAt: nil), .sent(at: seconds))
        XCTAssertNil(model.decisions.pending[card.sourceId], "the delivered stage leaves with the send")
        XCTAssertEqual(model.shownStagedOption(card.sourceId, stored: nil), "a", "the row still names what was sent")
        XCTAssertTrue(model.stagedForLeave.isEmpty)

        seconds += 10
        model.receive([try snapshot(draftOption: "a")])
        XCTAssertEqual(model.stagePhase(card.sourceId, draftedAt: nil), .sent(at: seconds - 10),
                       "a snapshot started before the send does not stage it again")
        XCTAssertTrue(model.stagedToSend.isEmpty, "the staged count and Send skip it")
        model.expanded = .right
        model.requestCollapse()
        XCTAssertFalse(model.stagedLeavePrompt, "a delivered decision is never asked about")
        XCTAssertNil(model.expanded)
        model.sendStaged([card.sourceId])
        XCTAssertEqual(model.notice, "This decision was sent already.")

        model.receive([try snapshot(draftOption: nil)])
        XCTAssertTrue(model.sentDecisions.isEmpty, "the snapshot agrees, so the sent state ends")
    }

    /// Each decision shows what the hub did with its session: kept for the session's next prompt (answered, so not
    /// staged), or refused (staged, with the hub's words). A sent decision a snapshot still lists as staged past
    /// `sentAgreeSeconds` shows the snapshot again. A snapshot's stage time is the row's age.
    func testEachDecisionShowsWhatTheHubDidWithItsSession() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var seconds = Date().timeIntervalSince1970
        model.decisions.now = { seconds }
        var reply: WidgetJSON = ["sent": 0, "queued": 1, "failed": 0, "sessions": [["session": "fixture-staged",
            "numbers": [7], "result": ["delivered": false, "detail": "No cmux pane runs this session."]]]]
        model.actionRunner = { request in
            guard case .object(let fields) = request, fields["action"] == "send-staged" else { return ["ok": true] }
            return reply
        }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        XCTAssertEqual(model.stagePhase("d1", draftedAt: 1_700_000_000_000), .staged(since: 1_700_000_000, unsent: nil))

        model.sendStaged(["d1"])
        await sendEnded(model)
        XCTAssertEqual(model.stagePhase("d1", draftedAt: nil),
                       .waiting(at: seconds, reason: "No cmux pane runs this session."))
        XCTAssertTrue(model.stagedForLeave.isEmpty, "the hub stored the answer; Send again lives in the note")

        seconds += WidgetModel.sentAgreeSeconds + 1
        model.receive([try snapshot(draftOption: "a")])
        XCTAssertTrue(model.sentDecisions.isEmpty, "a snapshot that keeps listing it is the truth again")
        XCTAssertEqual(model.stagedForLeave.map(\.sourceId), ["d1"])

        reply = ["sent": 0, "queued": 0, "failed": 1,
                 "sessions": [["session": "fixture-staged", "numbers": [7], "error": "DECISION 7 changed"]]]
        model.sendStaged(["d1"])
        await sendEnded(model)
        let refused = model.stagePhase("d1", draftedAt: nil)
        XCTAssertEqual(refused, .staged(since: nil, unsent: "DECISION 7 changed"))
        XCTAssertEqual(refused.reason, "Not sent: DECISION 7 changed")
        XCTAssertEqual(model.stagedForLeave.map(\.sourceId), ["d1"], "a refused decision stays staged")
        stageHere(model, "d1", "b")
        XCTAssertNil(model.unsentReasons["d1"], "a new stage drops the old reason")
    }

    /// A note-only stage (its pick is "") counts its age from the edit, not from an older stage the snapshot holds; a
    /// clear made here falls back to the snapshot's time.
    func testANoteOnlyStageCountsItsAgeFromTheEdit() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        let seconds = Date().timeIntervalSince1970
        model.decisions.now = { seconds }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: "a")])
        model.stage(id: "d1", sessionId: "fixture-staged", revision: 1, option: nil, note: "only if it is cheap")
        XCTAssertEqual(model.stagePhase("d1", draftedAt: 5_000), .staged(since: seconds, unsent: nil))
        model.discardStaged(["d1"])
        XCTAssertEqual(model.stagePhase("d1", draftedAt: 5_000), .staged(since: 5, unsent: nil))
    }

    /// The hub's `numbers` say which decisions of a session it sent: one another surface cleared meanwhile is not
    /// marked sent. An error after the hub stored the answers reads as waiting, never as a refusal.
    func testTheSendOutcomeMatchesDecisionNumbersAndKnowsAStoredAnswer() {
        let outcome = WidgetDecisionSendOutcome(["sent": 1, "queued": 1, "failed": 0, "sessions": [
            ["session": "s1", "numbers": [7], "result": ["delivered": true]],
            ["session": "s2", "numbers": [3], "error": "receipt write failed", "stored": true, "deliversLater": false],
        ]], titles: ["s2": "Fixture two"])
        XCTAssertEqual(outcome.result(forSession: "s1", number: 7), .delivered)
        XCTAssertEqual(outcome.result(forSession: "s1", number: 8), .skipped, "DECISION 8 was cleared before the send")
        XCTAssertEqual(outcome.result(forSession: "s2", number: 3),
                       .waiting(reason: WidgetDecisionSendOutcome.storedSentence))
        XCTAssertTrue(outcome.failedSessions.isEmpty)
        XCTAssertEqual(outcome.details, "Fixture two: receipt write failed")
        XCTAssertFalse(outcome.delivered)
    }

    /// The agent got the answers and only the hub's record of it failed: the session reads delivered, so the widget
    /// offers no Send again that would type the answers twice.
    func testAStoredAnswerTheTransportConfirmedReadsDelivered() {
        let outcome = WidgetDecisionSendOutcome(["sent": 1, "queued": 0, "failed": 0, "sessions": [
            ["session": "s3", "numbers": [4], "error": "the record failed", "stored": true, "delivered": true],
        ]], titles: ["s3": "Fixture three"])
        XCTAssertEqual(outcome.result(forSession: "s3", number: 4), .delivered)
        XCTAssertTrue(outcome.waiting.isEmpty)
        XCTAssertTrue(outcome.delivered)
    }

    /// A refused send's reason belongs to the stage it refused: the same stage keeps it, a stage made in another
    /// inbox drops it, and a snapshot whose decision read failed retires no send receipt.
    func testASendReasonStaysWithItsStageAndAnIncompleteSnapshotKeepsReceipts() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var seconds = Date().timeIntervalSince1970
        model.decisions.now = { seconds }
        var reply: WidgetJSON = ["sent": 0, "queued": 0, "failed": 1,
                                 "sessions": [["session": "fixture-staged", "numbers": [7], "error": "DECISION 7 changed"]]]
        model.actionRunner = { request in
            guard case .object(let fields) = request, fields["action"] == "send-staged" else { return ["ok": true] }
            return reply
        }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        model.sendStaged(["d1"])
        await sendEnded(model)
        XCTAssertEqual(model.unsentReasons["d1"]?.text, "DECISION 7 changed")
        model.receive([try snapshot(draftOption: "a")])
        XCTAssertEqual(model.unsentReasons["d1"]?.text, "DECISION 7 changed", "the same stage keeps its reason")
        model.receive([try snapshot(draftOption: "b")])
        XCTAssertNil(model.unsentReasons["d1"], "b was staged elsewhere and never sent")
        XCTAssertEqual(model.stagePhase("d1", draftedAt: nil), .staged(since: nil, unsent: nil))

        reply = ["sent": 1, "queued": 0, "failed": 0,
                 "sessions": [["session": "fixture-staged", "numbers": [7], "result": ["delivered": true]]]]
        model.sendStaged(["d1"])
        await sendEnded(model)
        XCTAssertEqual(model.stagePhase("d1", draftedAt: nil), .sent(at: seconds))
        model.reconcileStaged([], listed: [], complete: false)
        XCTAssertNotNil(model.sentDecisions["d1"], "a failed decision read proves nothing left the log")
        XCTAssertFalse(model.waitsForAnswer(try XCTUnwrap(model.inboxOverviewItems.first)),
                       "a delivered decision no longer waits for an answer")
        seconds += 1
        model.reconcileStaged([])
        XCTAssertTrue(model.sentDecisions.isEmpty)
    }

    /// A stage made in another inbox after the send began is shown; a stale echo of the sent stage is not.
    func testANewerStageFromAnotherInboxSupersedesASendReceipt() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var seconds = Date().timeIntervalSince1970
        model.decisions.now = { seconds }
        model.actionRunner = { request in
            guard case .object(let fields) = request, fields["action"] == "send-staged" else { return ["ok": true] }
            return ["sent": 1, "queued": 0, "failed": 0,
                    "sessions": [["session": "fixture-staged", "numbers": [7], "result": ["delivered": true]]]]
        }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        var row = try XCTUnwrap(model.stagedItems.first)
        let started = seconds
        model.sendStaged(["d1"])
        await sendEnded(model)
        seconds += 5
        row.draftedAt = (started - 30) * 1000
        model.reconcileStaged([row])
        XCTAssertEqual(model.stagePhase("d1", draftedAt: row.draftedAt), .sent(at: started),
                       "an echo staged before the send stays hidden")
        row.draftOption = "b"
        row.draftedAt = (started + 2) * 1000
        model.reconcileStaged([row])
        XCTAssertNil(model.sentDecisions["d1"])
        XCTAssertEqual(model.shownStagedOption("d1", stored: row.draftOption), "b")
        XCTAssertEqual(model.stagedToSend.map(\.sourceId), ["d1"], "Send and the leave question take the new stage")
    }

    /// A pick staged while the send runs: the receipt keeps what the request took, and a failure of that request puts
    /// no reason on the newer stage. Only an explicit refusal says "refused"; a timeout says the hub did not confirm.
    func testAPickStagedDuringASendKeepsItsOwnStage() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var failure: Error?
        var restage = true
        model.actionRunner = { [weak model] request in
            guard case .object(let fields) = request, fields["action"] == "send-staged" else { return ["ok": true] }
            if restage, let model {
                model.stage(id: "d1", sessionId: "fixture-staged", revision: 1, option: "b", note: "newer")
            }
            if let failure { throw failure }
            return ["sent": 1, "queued": 0, "failed": 0,
                    "sessions": [["session": "fixture-staged", "numbers": [7], "result": ["delivered": true]]]]
        }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let item = WidgetModel.inboxItem(try XCTUnwrap(model.cards.first))
        stageHere(model, "d1", "a", item: item, note: "first")
        await model.decisionWritesEnded()
        model.sendStaged(["d1"], known: [item])
        await sendEnded(model)
        XCTAssertEqual(model.sentDecisions["d1"]?.option, "a")
        XCTAssertEqual(model.sentDecisions["d1"]?.note, "first", "not the note staged during the send")
        XCTAssertEqual(model.shownStagedOption("d1", stored: nil), "b")
        XCTAssertFalse(model.isOnItsWay("d1"), "the newer stage waits for its own Send")

        await model.decisionWritesEnded()
        failure = ToolsBridgeError.timeout(seconds: 120)
        model.sendStaged(["d1"], known: [item])
        await sendEnded(model)
        XCTAssertNil(model.unsentReasons["d1"], "the newer stage was never sent")

        await model.decisionWritesEnded()
        restage = false
        model.sendStaged(["d1"], known: [item])
        await sendEnded(model)
        XCTAssertEqual(model.unsentReasons["d1"]?.text, "the hub did not confirm the send.")
        failure = ToolsBridgeError.refused("bad request")
        model.sendStaged(["d1"], known: [item])
        await sendEnded(model)
        XCTAssertEqual(model.unsentReasons["d1"]?.text, "the hub refused it.")
    }

    /// Send again that delivers an answer left waiting for its session turns its row to Sent at once.
    func testSendAgainThatDeliversUpdatesTheWaitingReceipt() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var seconds = Date().timeIntervalSince1970
        model.decisions.now = { seconds }
        model.actionRunner = { request in
            guard case .object(let fields) = request, case .string(let action) = fields["action"] else { return ["ok": true] }
            let delivered = action == "resend-answers"
            guard action == "send-staged" || delivered else { return ["ok": true] }
            return ["sent": delivered ? 1 : 0, "queued": delivered ? 0 : 1, "failed": 0, "sessions": [[
                "session": "fixture-staged", "numbers": [7],
                "result": delivered ? ["delivered": true] : ["delivered": false, "detail": "No cmux pane runs this session."],
            ]]]
        }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        let item = try XCTUnwrap(model.stagedItems.first)
        model.sendStaged(["d1"])
        await sendEnded(model)
        XCTAssertEqual(model.stagePhase("d1", draftedAt: nil),
                       .waiting(at: seconds, reason: "No cmux pane runs this session."))
        seconds += 3
        model.resendAnswers([item])
        await sendEnded(model)
        XCTAssertEqual(model.stagePhase("d1", draftedAt: nil), .sent(at: seconds))
    }

    /// The chip counts each decision once by its phase, and a queued one is not called delivered. A row's staged line
    /// names the note the send took, with the pick it took.
    func testOnTheirWayWordsAndTheSentNote() {
        XCTAssertEqual(WidgetStagedChip.onTheirWay(sending: 1, sent: 2), "Sending 1 decision… · 2 decisions sent")
        XCTAssertEqual(WidgetStagedChip.onTheirWay(sending: 0, sent: 0, waiting: 1),
                       "1 decision waiting for its session")
        XCTAssertEqual(WidgetOptionText.accessibilityValue(picked: true, multiple: false, pickedWord: "Sent"), "Sent")
        let model = StagingFixture.model()
        defer { model.stop() }
        let item = WidgetInboxItem(id: "decision:d1", sourceId: "d1", kind: "decision", key: key, at: 0, needsAnswer: true,
                                   title: "x", number: 7, options: ["a) keep it", "b) drop it"], draftOption: "a",
                                   draft: "old")
        model.sentDecisions["d1"] = WidgetSentDecision(at: 0, delivered: true, option: "b", note: "new")
        XCTAssertEqual(model.shownStagedLine(item), "b) drop it · new")
    }

    /// 2026-11-17: the leave question stayed open reading "You have 0 decisions staged". Once its list empties it
    /// closes, and the close the user asked for happens.
    func testTheLeaveQuestionClosesOnceNothingIsStaged() throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        model.expanded = .right
        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt)
        model.receive([try snapshot(draftOption: nil)])
        XCTAssertFalse(model.stagedLeavePrompt, "nothing is left to ask about")
        XCTAssertNil(model.expanded, "the close the user asked for happens")
    }

    /// Decision audit F11: ⇧ adds a letter or takes it out, a plain click picks one alone, as in the hub.
    func testThePickRuleKeepsSeveralLetters() {
        XCTAssertEqual(DecisionAnswering.nextPick("ac", "b", adding: true), "abc")
        XCTAssertEqual(DecisionAnswering.nextPick("ac", "a", adding: true), "c")
        XCTAssertNil(DecisionAnswering.nextPick("a", "a", adding: true))
        XCTAssertEqual(DecisionAnswering.nextPick("ac", "b", adding: false), "b")
        XCTAssertEqual(DecisionAnswering.nextPick("ac", "a", adding: false), "a", "a plain click picks that letter alone")
        XCTAssertNil(DecisionAnswering.nextPick("a", "a", adding: false), "a click on the only pick clears it")
        XCTAssertEqual(DecisionAnswering.pickWords(option: "ac", note: "why"), "pick a) c) and note")
    }

    /// Decision audit F3 (D159, 2026-10-27): the popup's time running out does not take a pick staged in it away.
    /// "ask" keeps the popup until nothing is staged in it; "keep" closes it and shows the staged reminder.
    func testAPopupWithAStagedPickOutlivesItsTime() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["unstaged": 1] }
        model.receive([try snapshot(draftOption: "a")])
        let item = try XCTUnwrap(model.stagedItems.first)
        let side = WidgetSurfaceID(edge: .right)
        model.showPeek(item, on: side, seconds: 0.05)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertEqual(model.alertPopup.item?.sourceId, "d1", "the popup stays with its Send now")
        model.discardStaged(["d1"])
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertNil(model.alertPopup.item, "with nothing staged in it, its time ends it")

        let kept = StagingFixture.model()
        defer { kept.stop() }
        var reminded: [String] = []
        kept.stagedLeftInPopup = { items in reminded = items.map(\.sourceId) }
        kept.receive([try snapshot(draftOption: "a", stagedOnLeave: "keep")])
        kept.showPeek(try XCTUnwrap(kept.stagedItems.first), on: side, seconds: 0.05)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertNil(kept.alertPopup.item, "\"keep\" closes the popup")
        XCTAssertEqual(reminded, ["d1"], "and the staged reminder lists the pick")
    }

    func testNewInteractionCancelsTheDeliveredSendClose() async throws {
        let models = (0 ..< 4).map { _ in StagingFixture.model() }
        defer { models.forEach { $0.stop() } }
        for model in models {
            model.actionRunner = { _ in ["sent": 1, "failed": 0] }
            model.receive([try snapshot(draftOption: "a")])
            model.select(key)
            model.expanded = .right
            model.requestCollapse()
            model.resolveStagedLeave("send")
        }
        for _ in 0 ..< 400 where models.contains(where: { $0.notice != "1 decision delivered." }) {
            try await Task.sleep(for: .milliseconds(5))
        }
        for model in models { XCTAssertEqual(model.notice, "1 decision delivered.") }
        models[0].setText("A new reply")
        var nextDecision = try XCTUnwrap(models[1].stagedItems.first)
        nextDecision.id = "decision:d2"
        nextDecision.sourceId = "d2"
        nextDecision.draftOption = nil
        models[1].choose(nextDecision, option: "b")
        nextDecision.draftOption = "b"
        models[1].reconcileStaged([nextDecision])
        models[2].select("another-session")
        models[2].select(key)
        models[3].discardStaged(["d1"])
        try await Task.sleep(for: .milliseconds(2600))
        for model in models { XCTAssertEqual(model.expanded, .right, "new work must stay visible") }
        XCTAssertEqual(models[0].draft.text, "A new reply")
        // A newly staged decision still goes through the normal leave confirmation.
        models[1].requestCollapse()
        XCTAssertTrue(models[1].stagedLeavePrompt)
    }

    func testSendCloseCanKeepThePanelOpenOrUseTheConfiguredDelay() async throws {
        let models = (0 ..< 2).map { _ in StagingFixture.model() }
        defer { models.forEach { $0.stop() } }
        for (index, model) in models.enumerated() {
            model.actionRunner = { _ in ["sent": 1, "failed": 0] }
            var wire = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(snapshot(draftOption: "a").utf8))
            wire.state.preferences.sendCloseSeconds = index == 0 ? 0 : 0.05
            model.receive([String(decoding: try JSONEncoder().encode(wire), as: UTF8.self)])
            model.select(key)
            model.expanded = .right
            model.requestCollapse()
            model.resolveStagedLeave("send")
        }
        for _ in 0 ..< 400 where models[1].expanded != nil || models[0].notice != "1 decision delivered." {
            try await Task.sleep(for: .milliseconds(5))
        }
        XCTAssertNil(models[1].expanded, "a configured delay replaces the 2.5 second default")
        try await Task.sleep(for: .milliseconds(2600))
        XCTAssertEqual(models[0].expanded, .right, "Keep open disables the delayed fold")
    }

    /// Send on the way out with an own answer sends it apart from the other staged decisions. When the own answer is
    /// delivered and the rest fails, the failure must stay readable: the panel does not fold over it.
    func testAFailedSendOnTheWayOutKeepsThePanelOpenAfterAnEarlierSendDelivered() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        let sends = SendCounter()
        model.actionRunner = { request in
            guard case .object(let fields) = request, fields["action"] == .string("send-staged") else { return ["ok": true] }
            return sends.next() == 1 ? ["sent": 1, "failed": 0] : ["sent": 0, "failed": 1]
        }
        var wire = try JSONDecoder().decode(WidgetSnapshot.self,
                                            from: Data(StagingFixture.snapshot(draftOption: "a", second: true).utf8))
        wire.state.preferences.sendCloseSeconds = 0.3
        model.receive([String(decoding: try JSONEncoder().encode(wire), as: UTF8.self)])
        model.select(key)
        model.open(.right)
        let first = try XCTUnwrap(model.cards.first { $0.sourceId == "d1" })
        let second = try XCTUnwrap(model.cards.first { $0.sourceId == "d2" })
        model.sendDecisionNow(first, option: "a", note: nil, thenClose: true)
        model.sendDecisionNow(second, option: "a", note: nil, thenClose: true)
        for _ in 0 ..< 300 where sends.count < 2 { try await Task.sleep(for: .milliseconds(10)) }
        XCTAssertEqual(sends.count, 2, "both decisions were sent")
        try await Task.sleep(for: .milliseconds(900))
        XCTAssertEqual(model.expanded, .right, "the second send failed, so the panel stays open to show why")
    }

    /// An own answer with media goes through the durable journal, not `send-staged`: Send on the way out folds the panel
    /// once the hub queued it, by the same rule as a text answer. `reopen`: the user opened the panel again meanwhile.
    private func ownAnswerWithMediaOnTheWayOut(reopen: Bool, hubTakes: Bool = true) async throws -> WidgetModel {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("widget.media-close." + UUID().uuidString)
        try FileManager.default.createDirectory(
            at: root.appendingPathComponent("native-submissions"), withIntermediateDirectories: true)
        let tools = root.appendingPathComponent("fixture-tools")
        try "#!/bin/sh\n\(hubTakes ? "echo '{}'" : "echo refused >&2; exit 1")\n".write(to: tools, atomically: true, encoding: .utf8)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: tools.path)
        let model = StagingFixture.model(root: root, binary: tools)
        var wire = try JSONDecoder().decode(WidgetSnapshot.self, from: Data(snapshot(draftOption: "a").utf8))
        wire.state.preferences.sendCloseSeconds = 0.05
        model.actionRunner = { _ in ["ok": true] }
        model.receive([String(decoding: try JSONEncoder().encode(wire), as: UTF8.self)])
        model.select(key)
        model.open(.right)
        let card = try XCTUnwrap(model.cards.first)
        model.openOwnAnswer(card)
        model.drafts[key] = WidgetDraft(text: "see the screenshot", assetIds: ["fixture-image"])
        model.sendStaged([card.sourceId], thenClose: true)
        if reopen { model.open(.right) }
        for _ in 0 ..< 200 where model.expanded != nil && !reopen { try await Task.sleep(for: .milliseconds(10)) }
        try await Task.sleep(for: .milliseconds(reopen || !hubTakes ? 500 : 0))
        return model
    }

    func testAnOwnAnswerWithMediaSentOnTheWayOutFoldsThePanelOnceTheHubQueuedIt() async throws {
        let model = try await ownAnswerWithMediaOnTheWayOut(reopen: false)
        defer { model.stop() }
        XCTAssertNil(model.expanded, "the hub took the answer, so the panel folds")
    }

    func testAnOwnAnswerWithMediaDoesNotFoldAPanelTheUserOpenedAgain() async throws {
        let model = try await ownAnswerWithMediaOnTheWayOut(reopen: true)
        defer { model.stop() }
        XCTAssertEqual(model.expanded, .right, "a panel opened again meanwhile stays open")
    }

    func testAnOwnAnswerWithMediaTheHubRefusedKeepsThePanelOpen() async throws {
        let model = try await ownAnswerWithMediaOnTheWayOut(reopen: false, hubTakes: false)
        defer { model.stop() }
        XCTAssertEqual(model.expanded, .right, "a send the hub refused stays in the journal and never folds")
    }

    func testASendNoSessionTookSaysWhyAndSendAgainDeliversIt() async throws {
        let defaults = UserDefaults(suiteName: "widget.staging." + UUID().uuidString)!
        let model = WidgetModel(binaryPath: "/fixture/tools", stateRoot: FileManager.default.temporaryDirectory.path,
            defaults: defaults, appearance: NativeSettingsAppearance(defaults: defaults,
                notificationNamespace: "staging." + UUID().uuidString, observeExternalChanges: false))
        defer { model.stop() }
        var actions: [WidgetJSON] = []
        let reason = "2 Claude terminals run this session (pid 41, pid 42), active within 10 minutes of each other; none was picked."
        model.actionRunner = { value in
            actions.append(value)
            guard case .object(let fields) = value, fields["action"] == .string("send-staged") else {
                return ["sent": 1, "queued": 0, "failed": 0, "sessions": [["session": "fixture-staged",
                    "numbers": [7], "result": ["delivered": true, "detail": "codex worker w1"]]]]
            }
            return ["sent": 0, "queued": 1, "failed": 0, "sessions": [["session": "fixture-staged", "numbers": [7],
                "result": ["delivered": false, "detail": .string(reason)]]]]
        }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)

        model.sendStaged(["d1"])
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(model.notice, "Not delivered to Staged fixture: Several Claude terminals run this session, so none "
            + "was picked. Close the extra one, then send again. The answers wait for its next prompt.")
        let again = try XCTUnwrap(model.noticeAction, "a send nobody took offers Send again")
        XCTAssertEqual(again.title, "Send again")
        XCTAssertEqual(model.noticeDetail, "Staged fixture: \(reason)", "the hub's own reason stays behind Details")

        again.run()
        try await Task.sleep(for: .milliseconds(200))
        guard case .object(let resend) = try XCTUnwrap(actions.last) else { return XCTFail("not an object") }
        XCTAssertEqual(resend["action"], .string("resend-answers"))
        XCTAssertEqual(resend["ids"], .array(["d1"]))
        XCTAssertEqual(model.notice, "1 decision delivered.")
        XCTAssertNil(model.noticeAction, "a delivered send leaves no button")
        XCTAssertNil(model.noticeDetail, "a new note drops the old reasons")
    }

    /// The decision writes and sends among `actions`, without the selection and read marks around them.
    private func decisionActions(_ actions: [WidgetJSON]) -> [String] {
        names(actions).filter { ["ledger", "send-staged"].contains($0) }
    }

    /// A decision dismissed while its Undo runs is out of every staged send: Review and send does not list it, a send
    /// skips it, and closing neither asks about it nor sends it. Undo brings it back.
    func testAHeldDecisionLeavesEveryStagedSend() async throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        var actions: [WidgetJSON] = []
        model.actionRunner = { value in
            actions.append(value)
            return ["sent": 1, "queued": 0, "failed": 0, "sessions": [["session": "fixture-staged", "numbers": [7],
                "result": ["delivered": true, "detail": "codex worker w1"]]]]
        }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        XCTAssertEqual(model.stagedItems.map(\.sourceId), ["d1"])

        model.heldDecisionIDs.insert("d1")
        XCTAssertTrue(model.stagedItems.isEmpty, "a held decision is not listed for sending")
        model.sendStaged(["d1"])
        model.expanded = .right
        model.requestCollapse()
        XCTAssertFalse(model.stagedLeavePrompt, "closing does not ask about a held decision")
        XCTAssertNil(model.expanded)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertFalse(names(actions).contains("send-staged"), "nothing sent the discarded answer")

        model.heldDecisionIDs.remove("d1")
        XCTAssertEqual(model.stagedItems.map(\.sourceId), ["d1"], "Undo makes it sendable again")
    }

    /// Send now in the leave question: a send no session took keeps the panel open with the reason and Send again
    /// (ux catalogue P1), and the next close does not ask about the same decisions again.
    func testSendNowOnTheWayOutStaysOpenWhenNoSessionTookIt() async throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { value in
            guard case .object(let fields) = value, fields["action"] == .string("send-staged") else { return ["ok": true] }
            return ["sent": 0, "queued": 1, "failed": 0, "sessions": [["session": "fixture-staged", "numbers": [7],
                "result": ["delivered": false, "detail": "no cmux pane runs this session"]]]]
        }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        model.expanded = .right
        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt)

        model.resolveStagedLeave("send")
        XCTAssertFalse(model.stagedLeavePrompt)
        XCTAssertEqual(model.expanded, .right, "the panel waits for the hub's answer")
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(model.expanded, .right, "a send no session took stays where the user can read it")
        XCTAssertEqual(model.notice, "Not delivered to Staged fixture: No cmux pane runs this session. "
            + "The answers wait for its next prompt.")
        XCTAssertEqual(model.noticeAction?.title, "Send again")

        model.requestCollapse()
        XCTAssertFalse(model.stagedLeavePrompt, "these decisions were already sent; closing does not ask again")
        XCTAssertNil(model.expanded)
    }

    /// A send that fails outright keeps the panel open with one sentence and the raw text behind Details, and the
    /// decisions, still staged, are asked about again at the next close.
    func testAFailedSendOnTheWayOutStaysOpenAndAsksAgainNextTime() async throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { value in
            guard case .object(let fields) = value, fields["action"] == .string("send-staged") else { return ["ok": true] }
            throw ToolsBridgeError.refused("hub call exited 1: fixture stderr")
        }
        model.receive([try snapshot(draftOption: "a")])
        model.select(key)
        model.expanded = .right
        model.requestCollapse()
        model.resolveStagedLeave("send")
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(model.expanded, .right)
        XCTAssertEqual(model.error, "The decisions could not be sent. They stay staged, so you can send them again.")
        XCTAssertEqual(model.errorDetail, "hub call exited 1: fixture stderr")
        XCTAssertNil(model.notice, "the Sending note does not stay beside the error")

        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt, "still staged, so the next close asks again")
    }

    /// Every Undo row (Remove from shelf, Discard of a voice note) lasts as long as a note with a button; notes that
    /// stay until closed hold the item 60 s at most (judge round F4).
    func testUndoRowsLastAsLongAsANoteWithAButton() throws {
        func prefs(_ json: String) throws -> WidgetPreferences { try WidgetTestPreferences.decode(json) }
        XCTAssertEqual(WidgetModel.undoSeconds(.hubDefaults), 10, "the default note time is 6 s, so a note with Undo stays 10 s")
        XCTAssertEqual(WidgetModel.undoSeconds(try prefs(#"{"noteSeconds":3}"#)), 10)
        XCTAssertEqual(WidgetModel.undoSeconds(try prefs(#"{"noteSeconds":20}"#)), 20)
        XCTAssertEqual(WidgetModel.undoSeconds(try prefs(#"{"noteSeconds":0}"#)), 60, "until closed, at most 60 s")
        for json in [#"{"noteSeconds":6}"#, #"{"noteSeconds":3}"#, #"{"noteSeconds":20}"#] {
            let preferences = try prefs(json)
            XCTAssertEqual(WidgetModel.undoSeconds(preferences), WidgetModel.noteSeconds(preferences, hasAction: true),
                           "the same time as the note's own Undo or Send again")
        }
    }

    /// The hub's reasons for a send no session took read as sentences; the raw text stays for Details (P24).
    func testTheHubsReasonsReadAsSentences() {
        XCTAssertEqual(WidgetDecisionSendOutcome.sentence(
            for: "The Claude worker is busy; the answer remains queued for a later turn."),
            "Its worker is busy with another turn.")
        XCTAssertEqual(WidgetDecisionSendOutcome.sentence(
            for: "no cmux pane runs this session Saved for this exact session; awaiting a consumer acknowledgement."),
            "No cmux pane runs this session.")
        XCTAssertEqual(WidgetDecisionSendOutcome.sentence(for: "a reason the widget has not seen"),
                       "No running agent took them.")
        XCTAssertEqual(WidgetDecisionSendOutcome.sentence(for: nil), "No running agent took them.")

        let outcome = WidgetDecisionSendOutcome(["sent": 0, "queued": 2, "failed": 0, "sessions": [
            ["session": "s1", "numbers": [3], "result": ["delivered": false, "detail": "cmux is not running"]],
            ["session": "s2", "numbers": [4], "result": ["delivered": false, "detail": "cmux is not running"]],
        ]], titles: ["s1": "First", "s2": "Second"])
        XCTAssertFalse(outcome.delivered)
        XCTAssertEqual(outcome.details, "First: cmux is not running\nSecond: cmux is not running")
        XCTAssertEqual(outcome.notice(items: [], staged: true), "Not delivered to 2 sessions: cmux is not running. "
            + "The answers wait for each session's next prompt.")
    }

    func testAReservedQueuedAnswerIsNotDeliveredWhenOtherAnswersReachedTheSession() {
        let outcome = WidgetDecisionSendOutcome(["sent": 1, "queued": 1, "failed": 0, "sessions": [
            ["session": "fixture", "result": ["delivered": true]],
        ]], titles: ["fixture": "Fixture"])
        XCTAssertTrue(outcome.waiting.isEmpty)
        XCTAssertFalse(outcome.delivered, "the queue consumer still owes an acknowledgement")
        XCTAssertTrue(outcome.notice(items: [], staged: false).contains("1 decision waiting for the session queue."))
        let completed = WidgetDecisionSendOutcome(["sent": 1, "queued": 0, "failed": 0, "sessions": [
            ["session": "fixture", "result": ["delivered": true]],
        ]], titles: [:])
        XCTAssertTrue(completed.delivered)
    }

    func testKeepingStagedDecisionsDoesNotAskAgainForTheSameOnes() throws {
        let defaults = UserDefaults(suiteName: "widget.staging." + UUID().uuidString)!
        let model = WidgetModel(binaryPath: "/fixture/tools", stateRoot: FileManager.default.temporaryDirectory.path,
            defaults: defaults, appearance: NativeSettingsAppearance(defaults: defaults,
                notificationNamespace: "staging." + UUID().uuidString, observeExternalChanges: false))
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try snapshot(draftOption: "b")])
        model.expanded = .right
        model.requestCollapse()
        XCTAssertTrue(model.stagedLeavePrompt)
        model.resolveStagedLeave("keep")
        XCTAssertNil(model.expanded)
        model.expanded = .right
        model.requestCollapse()
        XCTAssertFalse(model.stagedLeavePrompt, "the same staged decisions were kept a moment ago")
        XCTAssertNil(model.expanded)
    }

    func testTheSendSettingAnswersAtOnce() async throws {
        let defaults = UserDefaults(suiteName: "widget.staging." + UUID().uuidString)!
        let model = WidgetModel(binaryPath: "/fixture/tools", stateRoot: FileManager.default.temporaryDirectory.path,
            defaults: defaults, appearance: NativeSettingsAppearance(defaults: defaults,
                notificationNamespace: "staging." + UUID().uuidString, observeExternalChanges: false))
        defer { model.stop() }
        var actions: [WidgetJSON] = []
        // send-staged answers as the hub does (`sent`, `failed`): a bare ok is no delivery, so the pick would stay.
        model.actionRunner = { value in
            actions.append(value)
            guard case .object(let fields) = value, fields["action"] == "send-staged" else { return ["ok": true] }
            return ["sent": 1, "failed": 0]
        }
        model.receive([try snapshot(draftOption: nil, decisionClick: "send")])
        model.select(key)
        model.choose(try XCTUnwrap(model.cards.first), option: "b")
        try await Task.sleep(for: .milliseconds(200))
        // Since decision audit F8 (2026-10-27) a send at once stages the pick and sends it staged, as Send now does:
        // the outbox it used before dropped the staged note.
        XCTAssertEqual(names(actions).filter { $0 != "selection" }, ["ledger", "send-staged"])
        XCTAssertNil(model.decisions.pending["d1"])
    }

    /// Several decision rows can be open at once: a click on one row's option answers that row's decision, not the
    /// one selected last. It goes stage, then send-staged (decision audit F8), both for the clicked decision.
    func testTheSendSettingAnswersTheClickedDecisionNotTheSelectedOne() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("staging-send-\(UUID())")
        let journal = root.appendingPathComponent("native-submissions")
        try FileManager.default.createDirectory(at: journal, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let defaults = UserDefaults(suiteName: "widget.staging." + UUID().uuidString)!
        let model = WidgetModel(binaryPath: "/fixture/tools", stateRoot: root.path, defaults: defaults,
            appearance: NativeSettingsAppearance(defaults: defaults, notificationNamespace: "staging." + UUID().uuidString,
                                                 observeExternalChanges: false))
        defer { model.stop() }
        var actions: [WidgetJSON] = []
        model.actionRunner = { value in actions.append(value); return ["sent": 1, "failed": 0] }
        var fixture = try XCTUnwrap(JSONSerialization.jsonObject(
            with: Data(try snapshot(draftOption: nil, decisionClick: "send").utf8)) as? [String: Any])
        var cards = try XCTUnwrap(fixture["cards"] as? [[String: Any]])
        var other = cards[0]
        other["id"] = "decision:d2"
        other["sourceId"] = "d2"
        other["number"] = 8
        cards.append(other)
        fixture["cards"] = cards
        model.receive([String(decoding: try JSONSerialization.data(withJSONObject: fixture), as: UTF8.self)])
        model.select(key)
        model.selectedCardID = "decision:d2"

        model.choose(try XCTUnwrap(model.cards.first { $0.sourceId == "d1" }), option: "b")
        try await Task.sleep(for: .milliseconds(300))
        let answering = actions.filter { names([$0]) != ["selection"] }
        XCTAssertEqual(names(answering), ["ledger", "send-staged"])
        guard case .object(let stage) = try XCTUnwrap(answering.first),
              case .object(let send) = try XCTUnwrap(answering.last) else { return XCTFail("not objects") }
        XCTAssertEqual(stage["id"], .string("d1"))
        XCTAssertEqual(stage["draftOption"], .string("b"))
        XCTAssertEqual(send["ids"], .array([.string("d1")]))
    }

    func testTheSendSettingAnswersAtOnceFromTheInboxOfEverySession() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        let sent = expectation(description: "the staged decision is sent")
        var actions: [WidgetJSON] = []
        model.actionRunner = { value in
            actions.append(value)
            if self.decisionActions([value]) == ["send-staged"] { sent.fulfill() }
            return ["sent": 1, "queued": 0, "failed": 0]
        }
        model.receive([try snapshot(draftOption: nil, decisionClick: "send")])
        let item = try XCTUnwrap(model.inboxOverviewItems.first)
        model.choose(item, option: "b")
        await fulfillment(of: [sent], timeout: 2)
        XCTAssertEqual(decisionActions(actions), ["ledger", "send-staged"], "the pick is written, then sent")
        guard case .object(let send) = try XCTUnwrap(actions.last) else { return XCTFail("not an object") }
        XCTAssertEqual(send["ids"], .array(["d1"]))
    }

    func testAStagedDecisionPastTheListedEightIsStillSent() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var actions: [WidgetJSON] = []
        model.actionRunner = { value in actions.append(value); return ["sent": 1, "queued": 0, "failed": 0] }
        model.receive([try snapshot(draftOption: "a", stagedOnly: true)])
        XCTAssertTrue(model.inboxOverviewItems.isEmpty, "the session lists other items")
        XCTAssertEqual(model.stagedItems.map(\.sourceId), ["d1"])
        model.sendStaged(["d1"])
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(decisionActions(actions), ["send-staged"])
    }

    func testASendWaitsForTheLedgerWriteBeforeIt() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var events: [String] = []
        model.actionRunner = { value in
            guard case .object(let fields) = value, case .string(let name) = fields["action"],
                  ["ledger", "send-staged"].contains(name) else { return ["ok": true] }
            events.append(name + " start")
            if name == "ledger" { try await Task.sleep(for: .milliseconds(100)) }
            events.append(name + " end")
            return ["sent": 1, "queued": 0, "failed": 0]
        }
        model.receive([try snapshot(draftOption: "b")])
        model.select(key)
        model.choose(try XCTUnwrap(model.cards.first), option: "a")
        model.sendStaged(["d1"])
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertEqual(events, ["ledger start", "ledger end", "send-staged start", "send-staged end"])
    }

    func testSaveDraftClearsTheComposerOnlyOnceTheNoteIsSaved() async throws {
        let model = StagingFixture.model()
        defer { model.stop() }
        var refuse = true
        model.actionRunner = { value in
            if refuse, case .object(let fields) = value, fields["action"] == .string("ledger") {
                throw ToolsBridgeError.refused("revision changed")
            }
            return ["ok": true]
        }
        model.receive([try snapshot(draftOption: nil)])
        model.select(key)
        let card = try XCTUnwrap(model.cards.first)
        model.setText("only if it is cheap")
        model.saveDraft(card)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(model.draft.text, "only if it is cheap", "a refused save keeps the note in the composer")
        XCTAssertNil(model.draftSavedAt[card.id])

        refuse = false
        model.saveDraft(card)
        try await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(model.draft.text, "")
        XCTAssertNotNil(model.draftSavedAt[card.id])
    }
}

/// The widget panel is key while it is expanded (`EdgePanelController` makes it key on expand), so a click reaches
/// its controls at once. A hidden test window is never key, and becoming key would take the user's keyboard; without
/// this AppKit drops the first click on any SwiftUI control in it (a plain `Button` did not fire either).
private final class FirstClickHost: NSHostingView<AnyView> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

/// The reply box is one click target (Martin asked for it on 2026-10-23): a click beside the one-line field, in the
/// box's padding, starts typing. Real mouse events at a probed frame, in a hidden window.
@MainActor
final class WidgetComposerClickTests: XCTestCase {
    func testSendArrowSendsAnEmptyStagedOwnAnswer() async throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        var sent = false
        model.actionRunner = { value in
            if case .object(let fields) = value, fields["action"] == .string("send-staged") { sent = true }
            return ["sent": 1, "failed": 0, "ok": true]
        }
        model.receive([try StagingFixture.snapshot(draftOption: "a")])
        model.select(StagingFixture.key)
        let card = try XCTUnwrap(model.cards.first)
        model.openCard(card)
        model.openOwnAnswer(card)
        FrameProbe.enabled = true
        FrameProbe.reset()
        defer { FrameProbe.enabled = false }
        let window = hostedWidget(model)
        defer { window.orderOut(nil); window.close() }
        pump(1.0)
        let button = try XCTUnwrap(FrameProbe.frames["widget.ownAnswer.send"])
        click(window, at: NSPoint(x: button.midX, y: Self.size.height - button.midY))
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(sent, "the rendered arrow sends the staged decision with an empty field")
    }

    func testAClickInTheBoxBesideTheFieldStartsTyping() throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try StagingFixture.snapshot(draftOption: nil)])
        model.select(StagingFixture.key)
        FrameProbe.enabled = true
        FrameProbe.reset()
        defer { FrameProbe.enabled = false }
        let window = hostedWidget(model)
        defer { window.orderOut(nil); window.close() }
        pump(1.0)
        let box = try XCTUnwrap(FrameProbe.frames["widget.composer"], "the reply box has a frame")
        let field = try XCTUnwrap(FrameProbe.frames["widget.composer.field"], "the reply field has a frame")
        XCTAssertFalse(window.firstResponder is NSTextView, "nothing is being typed before the click")
        // The box's left padding at the field's height: inside the box, outside the field and every button.
        let point = NSPoint(x: box.minX + 4, y: Self.size.height - field.midY)
        XCTAssertLessThan(box.minX + 4, field.minX, "the click lands beside the field, not on it")
        click(window, at: point)
        XCTAssertTrue(window.firstResponder is NSTextView, "a click in the box's padding focuses the reply field")
    }

    /// Martin, 2026-10-26: "when i click 'Write my own answer' it should focus the input field. Or maybe it should even
    /// just show the input field anyway and when i click it it will animate expand the block". The own answer is a
    /// field in the decision card: one click types there, its toolbar opens under it, and nothing above it moves.
    func testAClickOnTheOwnAnswerFieldTypesThereInPlace() throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try StagingFixture.snapshot(draftOption: nil)])
        model.select(StagingFixture.key)
        let card = try XCTUnwrap(model.cards.first)
        model.openCard(card)
        FrameProbe.enabled = true
        FrameProbe.reset()
        defer { FrameProbe.enabled = false }
        let window = hostedWidget(model)
        defer { window.orderOut(nil); window.close() }
        pump(1.0)
        let field = try XCTUnwrap(FrameProbe.frames["widget.ownAnswer"], "the open decision shows its own answer field")
        XCTAssertNil(model.ownAnswerCard)
        click(window, at: NSPoint(x: field.minX + 40, y: Self.size.height - field.midY))
        XCTAssertEqual(model.ownAnswerCard?.id, card.id, "the click opens the own answer")
        // The hidden window is never key, so a posted key event goes nowhere; the text goes to its first responder.
        let editor = try XCTUnwrap(window.firstResponder as? NSTextView, "the click leaves the keyboard in a text field")
        let clicked = NSRect(x: field.minX, y: Self.size.height - field.maxY, width: field.width, height: field.height)
        XCTAssertTrue(clicked.intersects(editor.convert(editor.bounds, to: nil)),
                      "the keyboard is in the own answer field, not in the reply composer")
        editor.insertText("x", replacementRange: NSRange(location: NSNotFound, length: 0))
        pump(0.3)
        XCTAssertEqual(model.draft.text, "x", "the first key after the click lands in the own answer")
        pump(0.6)
        let open = try XCTUnwrap(FrameProbe.frames["widget.ownAnswer"])
        XCTAssertEqual(open.minY, field.minY, accuracy: 1, "the field stays where it was clicked")
        XCTAssertGreaterThan(open.height, field.height + 10, "the toolbar opens under the field")

        // Martin, 2026-10-26: "multilines suck also" (a two-line answer showed its first line cut off at the top).
        // Word by word, as typing grows it: a wrap scrolls the field editor before the field gets its new height.
        let words = (" in the usual way, but the release script should ask us again which parts we are going"
            + " to release; this time it is only the web app, and yes, only the patch version").split(separator: " ")
        for word in words {
            editor.insertText(" " + word, replacementRange: NSRange(location: NSNotFound, length: 0))
            pump(0.03)
        }
        pump(0.8)
        if let folder = ProcessInfo.processInfo.environment["WIDGET_POLISH_SHOTS"], let host = window.contentView,
           let shot = HostedShot.bitmap(host) {
            try shot.representation(using: .png, properties: [:])?
                .write(to: URL(fileURLWithPath: folder).appendingPathComponent("widget-own-answer-multiline.png"))
        }
        let text = try XCTUnwrap(FrameProbe.frames["widget.ownAnswer.field"])
        let box = try XCTUnwrap(FrameProbe.frames["widget.ownAnswer"])
        XCTAssertGreaterThan(text.height, 30, "a long answer grows the field to more lines")
        XCTAssertGreaterThanOrEqual(text.minY, box.minY + 8, "every line shows inside the box, the first one too")
        XCTAssertLessThanOrEqual(text.maxY, box.maxY, "and the last one")
        // The field editor's own geometry: scrolled down past its first line, or taller than the field it edits. Its
        // visible rect starts at about -2 (the editor's inset), never below 0.
        let editorInWindow = editor.convert(editor.bounds, to: nil)
        let fieldInWindow = NSRect(x: text.minX, y: Self.size.height - text.maxY, width: text.width, height: text.height)
        XCTAssertLessThanOrEqual(editor.visibleRect.minY, 1, "the editor does not scroll its first line away")
        XCTAssertLessThanOrEqual(editorInWindow.maxY, fieldInWindow.maxY + 2, "the first line is inside the field")
    }

    func testStandaloneMessagePopupRendersMultipleBodyLines() throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        let item = WidgetInboxItem(message: .init(text: "First line\n\nThird line", origin: "Orchard · cli"),
                                   id: "answer:a", sourceId: "a", kind: "answer", key: "local:unknown:unknown:",
                                   at: 1, needsAnswer: false, title: "Backup", tag: "message")
        FrameProbe.enabled = true
        FrameProbe.reset()
        defer { FrameProbe.enabled = false }
        let window = hosted(AnyView(WidgetPeekView(model: model, item: item).frame(width: 310)),
                            size: NSSize(width: 310, height: 240))
        defer { window.orderOut(nil); window.close() }
        pump(0.5)
        let body = try XCTUnwrap(FrameProbe.frames["widget.peek.message"])
        XCTAssertGreaterThan(body.height, 30)
    }

    func testAlertContentPreferencesChangeTheRenderedControls() throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try StagingFixture.snapshot(draftOption: nil)])
        model.select(StagingFixture.key)
        var item = try XCTUnwrap(model.inboxFor(StagingFixture.key)?.pendingItem)
        item.summary = "A description"
        FrameProbe.enabled = true
        FrameProbe.reset()
        defer { FrameProbe.enabled = false }
        let popup = NSSize(width: 310, height: 300)
        let window = hosted(AnyView(WidgetPeekView(model: model, item: item).frame(width: popup.width)), size: popup)
        defer { window.orderOut(nil); window.close() }
        pump(0.5)
        XCTAssertNotNil(FrameProbe.frames["widget.peek.summary"])
        XCTAssertNotNil(FrameProbe.frames["widget.peek.ownAnswer"])
        model.showLivePreferences(["alertSummary": .bool(false), "alertCompactAnswer": .bool(false)])
        FrameProbe.reset()
        pump(0.5)
        XCTAssertNil(FrameProbe.frames["widget.peek.summary"])
        XCTAssertNil(FrameProbe.frames["widget.peek.ownAnswer"])
        XCTAssertNotNil(FrameProbe.frames["widget.peek.answerButton"])
    }

    /// A summary of many short lines stops at its cap and scrolls, so the options and the answer field under it stay
    /// inside a screen-sized popup; a short summary takes only its own lines.
    func testALongAlertSummaryScrollsAndKeepsTheOptionsOnScreen() throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try StagingFixture.snapshot(draftOption: nil)])
        model.select(StagingFixture.key)
        var item = try XCTUnwrap(model.inboxFor(StagingFixture.key)?.pendingItem)
        FrameProbe.enabled = true
        defer { FrameProbe.enabled = false }
        // A small screen's popup: 40 lines of 12 pt text alone are taller than it.
        let popup = NSSize(width: 310, height: 480)

        for (summary, long) in [((1...40).map { "line \($0)" }.joined(separator: "\n"), true), ("One short line", false)] {
            item.summary = summary
            FrameProbe.reset()
            let window = hosted(AnyView(WidgetPeekView(model: model, item: item).padding(WidgetPeekView.inset)
                .frame(width: popup.width, height: popup.height, alignment: .top)), size: popup)
            defer { window.orderOut(nil); window.close() }
            pump(0.5)
            let block = try XCTUnwrap(FrameProbe.frames["widget.peek.summary"])
            let field = try XCTUnwrap(FrameProbe.frames["widget.peek.ownAnswer"])
            if long {
                XCTAssertEqual(block.height, WidgetPeekView.summaryMaxHeight, accuracy: 1, "a long summary stops at the cap")
            } else {
                XCTAssertLessThan(block.height, 30, "a short summary takes only its line")
            }
            XCTAssertLessThanOrEqual(field.maxY, popup.height, "the answer field under the options stays in the popup")
        }
    }

    /// Martin, 2026-10-28, of the alert popup: "'Write my own answer' can probably be just under the buttons as a smaller
    /// compact version of the input - pls make sure its the same component with just different props". The popup of an
    /// open decision shows the compact answer field under its options; a real click on it opens THAT decision's own
    /// answer in its session, and what is typed there lands in that decision, not in another one or the reply box.
    func testTheAlertsCompactAnswerFieldOpensThatDecisionsOwnAnswer() throws {
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try StagingFixture.snapshot(draftOption: nil, second: true)])
        model.select(StagingFixture.key)
        let first = try XCTUnwrap(model.cards.first { $0.id == "decision:d1" })
        let second = try XCTUnwrap(model.cards.first { $0.id == "decision:d2" })
        // The other decision holds the session's draft with words of its own when the alert of the first one comes.
        model.openCard(second)
        model.openOwnAnswer(second)
        model.composerText(ownAnswer: second.id).wrappedValue = "ship it after the review"
        let item = try XCTUnwrap(model.inboxFor(StagingFixture.key)?.pendingItem)
        XCTAssertEqual(item.id, first.id)
        XCTAssertEqual(model.ownAnswerText(for: item), "", "the alert's field shows none of the other decision's words")
        model.hoveredSurface = WidgetSurfaceID(edge: .right)

        FrameProbe.enabled = true
        FrameProbe.reset()
        defer { FrameProbe.enabled = false }
        let popup = NSSize(width: 310, height: 300)
        let window = hosted(AnyView(WidgetPeekView(model: model, item: item).padding(WidgetPeekView.inset)
            .frame(width: popup.width, height: popup.height, alignment: .top)
            .background(NativeThemePalette.graphiteBase).environment(\.colorScheme, .dark)), size: popup)
        defer { window.orderOut(nil); window.close() }
        pump(1.0)
        if let folder = ProcessInfo.processInfo.environment["WIDGET_POLISH_SHOTS"], let host = window.contentView,
           let shot = HostedShot.bitmap(host) {
            try shot.representation(using: .png, properties: [:])?
                .write(to: URL(fileURLWithPath: folder).appendingPathComponent("widget-alert-compact-answer.png"))
        }
        let field = try XCTUnwrap(FrameProbe.frames["widget.peek.ownAnswer"], "an open decision's alert shows the field")
        XCTAssertLessThan(field.height, 36, "compact: one line")
        XCTAssertNil(FrameProbe.frames["widget.ownAnswer.field"], "the popup holds no second editable field")
        click(window, at: NSPoint(x: field.midX, y: popup.height - field.midY))

        XCTAssertEqual(model.selectedCardID, first.id, "the click opens the alert's decision")
        XCTAssertEqual(model.ownAnswerCard?.id, first.id, "its own answer holds the draft")
        XCTAssertEqual(model.ownAnswerFocusRequest, first.id, "and its full field takes the keyboard when it shows")
        XCTAssertEqual(model.draft.text, "", "it opens empty: the other decision's words stay with that decision")
        model.composerText(ownAnswer: first.id).wrappedValue = "keep it, but only the CLI part"
        XCTAssertEqual(model.draft.text, "keep it, but only the CLI part")
        XCTAssertEqual(model.ownAnswerText(for: item), "keep it, but only the CLI part", "the compact field shows them")
        XCTAssertEqual(model.composerText(ownAnswer: second.id).wrappedValue, "", "the other card's field is closed")
        XCTAssertEqual(model.parkedAnswers[second.id], "ship it after the review", "and keeps its own words")
        XCTAssertNil(model.parkedAnswers["reply:" + StagingFixture.key], "nothing went into the reply box")

        // An alert without options (news) has no answer field; the same window with the decision had one (above).
        FrameProbe.reset()
        let news = WidgetInboxItem(id: "answer:n1", sourceId: "n1", kind: "answer", key: StagingFixture.key, at: 2,
                                   needsAnswer: false, title: "The build finished")
        let plain = hosted(AnyView(WidgetPeekView(model: model, item: news).frame(width: popup.width)), size: popup)
        defer { plain.orderOut(nil); plain.close() }
        pump(0.5)
        XCTAssertNil(FrameProbe.frames["widget.peek.ownAnswer"], "news has no own answer field")
    }

    /// The redraw measurement of a live dictation (swift skill: count bodies with `RenderProbe`). The listener sends one
    /// `level` line per 100 ms audio frame (`frameBytes` in `pcm-source.ts`, 10 Hz), so ten seconds of dictation is 100
    /// writes of `WidgetModel.voiceLevel` into a hosted `LiveWidgetView` with the selected session's composer open. It
    /// counts the model's publishes and every probed body that ran, per run, over `WIDGET_VOICE_REDRAW=<runs>` runs.
    /// Off by default; prints one `widget.voice.redraw` line per run.
    func testTenSecondsOfDictationRedrawCount() throws {
        guard let runs = ProcessInfo.processInfo.environment["WIDGET_VOICE_REDRAW"].flatMap(Int.init), runs > 0 else {
            throw XCTSkip("a measurement; run with WIDGET_VOICE_REDRAW=<runs>")
        }
        _ = NSApplication.shared
        let model = StagingFixture.model()
        defer { model.stop() }
        model.actionRunner = { _ in ["ok": true] }
        model.receive([try StagingFixture.snapshot(draftOption: nil)])
        model.select(StagingFixture.key)
        let window = hostedWidget(model)
        defer { window.orderOut(nil); window.close() }
        pump(0.5)
        let wasOn = RenderProbe.enabled
        RenderProbe.enabled = true
        defer { RenderProbe.enabled = wasOn }
        let watch = RenderProbe.watch(model, "widgetModel")
        defer { watch?.cancel() }
        model.voiceActive = true
        pump(0.3)
        let frames = 100
        for run in 1...runs {
            let start = RenderProbe.snapshot()
            for frame in 0..<frames {
                model.voiceLevel = 0.05 + 0.04 * Double(frame % 7)
                pump(0.1)
            }
            let ran = RenderProbe.snapshot().filter { $0.value > (start[$0.key] ?? 0) }
                .map { ($0.key, $0.value - (start[$0.key] ?? 0)) }.sorted { $0.0 < $1.0 }
            print("widget.voice.redraw run=\(run) frames=\(frames) "
                + ran.map { "\($0.0)=\($0.1)" }.joined(separator: " "))
        }
        model.voiceActive = false
    }

    private static let size = NSSize(width: 520, height: 700)

    /// The widget in a hidden window that takes the first click on any control.
    private func hostedWidget(_ model: WidgetModel) -> NSWindow {
        hosted(AnyView(LiveWidgetView(model: model, edge: .right, embedded: true)
            .frame(width: Self.size.width, height: Self.size.height)), size: Self.size)
    }

    /// A view in a hidden window that takes the first click on any control.
    private func hosted(_ view: AnyView, size: NSSize) -> NSWindow {
        let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = FirstClickHost(rootView: view)
        window.alphaValue = 0
        window.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.order(.below, relativeTo: 0)
        return window
    }

    private func pump(_ seconds: TimeInterval) {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if let next = NSApp.nextEvent(matching: .any, until: deadline, inMode: .default, dequeue: true) {
                NSApp.sendEvent(next)
            }
        }
    }

    private func click(_ window: NSWindow, at location: NSPoint) {
        func event(_ type: NSEvent.EventType) -> NSEvent {
            NSEvent.mouseEvent(with: type, location: location, modifierFlags: [],
                               timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                               context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
        }
        NSApp.postEvent(event(.leftMouseDown), atStart: false)
        NSApp.postEvent(event(.leftMouseUp), atStart: false)
        pump(0.5)
    }
}

/// A rail bubble takes clicks whether or not its attention ring shows (Martin, 2026-10-23: "clicking the circle with the
/// count on the right does nothing when first click opened it - neither the hover shows correctly"). Its count sits
/// under `.allowsHitTesting(false)` and its only background was a fill at opacity 0 once the ring faded, which SwiftUI
/// does not hit-test, so opening the session (which ends the attention) left a bubble no click or hover could reach.
@MainActor
final class WidgetBubbleHitTests: XCTestCase {
    final class Taps: ObservableObject { @Published var count = 0 }
    struct Bubble: View {
        @ObservedObject var taps: Taps
        var body: some View {
            Button { taps.count += 1 } label: {
                Text("4").allowsHitTesting(false)
                    .frame(width: 38, height: 34)
                    .modifier(WidgetBubbleChrome(trigger: 0, attention: .borderFlash(color: .orange, cornerRadius: 17),
                                                 reduceMotion: true))
            }
            .buttonStyle(.plain)
            .frameProbe("bubble")
            .frame(width: 120, height: 120)
        }
    }

    func testABubbleWithoutItsRingStillTakesAClick() throws {
        _ = NSApplication.shared
        FrameProbe.enabled = true
        FrameProbe.reset()
        defer { FrameProbe.enabled = false }
        let taps = Taps()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 120, height: 120), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = FirstClickHost(rootView: AnyView(Bubble(taps: taps)))
        window.alphaValue = 0
        window.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.order(.below, relativeTo: 0)
        defer { window.orderOut(nil); window.close() }
        pump(0.6)
        let frame = try XCTUnwrap(FrameProbe.frames["bubble"])
        // Off the count's glyph: the bubble's edge, where only the chrome is.
        let point = NSPoint(x: frame.midX - 12, y: 120 - frame.midY)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            NSApp.postEvent(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                eventNumber: 0, clickCount: 1, pressure: 1)!, atStart: false)
        }
        pump(0.5)
        XCTAssertEqual(taps.count, 1, "a click on a bubble with no ring opens its session")
    }

    /// Two rail bubbles as the side rail stacks them: no spacing, half the gap as each one's hit padding.
    struct RailPair: View {
        @ObservedObject var upper: Taps
        @ObservedObject var lower: Taps
        var body: some View {
            VStack(spacing: 0) {
                bubble(upper)
                bubble(lower)
            }
            .padding(.vertical, -WidgetSideStripMetrics.sessionSpacing / 2)
            .frameProbe("rail")
            .frame(width: 120, height: 120)
        }

        private func bubble(_ taps: Taps) -> some View {
            Button { taps.count += 1 } label: {
                Text("4").allowsHitTesting(false)
                    .frame(width: WidgetSideStripMetrics.sessionWidth, height: WidgetSideStripMetrics.sessionHeight)
                    .modifier(WidgetBubbleChrome(trigger: 0, attention: .borderFlash(color: .orange, cornerRadius: 17),
                                                 reduceMotion: true, hitPadding: WidgetSideStripMetrics.sessionHitPadding))
            }
            .buttonStyle(.plain)
        }
    }

    /// The 6 pt strip between two rail bubbles was dead (ux catalogue R2): its upper half now opens the upper session,
    /// its lower half the lower one.
    func testTheGapBetweenTwoRailBubblesBelongsToThem() throws {
        _ = NSApplication.shared
        FrameProbe.enabled = true
        FrameProbe.reset()
        defer { FrameProbe.enabled = false }
        let upper = Taps(), lower = Taps()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 120, height: 120), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = FirstClickHost(rootView: AnyView(RailPair(upper: upper, lower: lower)))
        window.alphaValue = 0
        window.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.order(.below, relativeTo: 0)
        defer { window.orderOut(nil); window.close() }
        pump(0.6)
        let frame = try XCTUnwrap(FrameProbe.frames["rail"])
        XCTAssertEqual(frame.height, WidgetSideStripMetrics.sessionHeight * 2 + WidgetSideStripMetrics.sessionSpacing,
                       accuracy: 0.5, "the stack keeps the height the rail metrics count")
        // The drawn gap is the middle 6 pt of the stack: 1 pt above its centre is the upper half, 1 pt below the lower.
        func click(_ topY: CGFloat) {
            let point = NSPoint(x: frame.midX, y: 120 - topY)
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                NSApp.postEvent(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                    timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                    eventNumber: 0, clickCount: 1, pressure: 1)!, atStart: false)
            }
            pump(0.4)
        }
        click(frame.midY - 1.5)
        XCTAssertEqual(upper.count, 1, "the gap's upper half opens the upper bubble")
        click(frame.midY + 1.5)
        XCTAssertEqual(lower.count, 1, "the gap's lower half opens the lower bubble")
    }

    /// Two rows on a glass panel with a gap between them, as the widget's hover list draws them.
    struct GlassRows: View {
        @ObservedObject var taps: Taps
        var body: some View {
            VStack(spacing: 24) {
                RoundedRectangle(cornerRadius: 10).fill(.white.opacity(0.025)).frame(height: 40)
                RoundedRectangle(cornerRadius: 10).fill(.white.opacity(0.025)).frame(height: 40)
            }
            .padding(16)
            .frame(width: 200, height: 160, alignment: .top)
            .nativeGlassSurface(in: RoundedRectangle(cornerRadius: 16), opaqueColor: Color(white: 0.09))
            .environment(\.nativeSettingsTheme, .glass)
            .onTapGesture { taps.count += 1 }
        }
    }

    /// SwiftUI does not hit-test Liquid Glass itself, so a gap between rows on a glass panel was outside it: hover there
    /// read as "the pointer left", and the widget's hover list closed under a scrolling pointer (Martin, 2026-10-24:
    /// "it looks like the space between the session items is transparent for the focus"). The solid theme never had it.
    func testTheGapBetweenRowsOnAGlassPanelIsPartOfThePanel() {
        _ = NSApplication.shared
        let taps = Taps()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 160), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.isOpaque = false
        window.backgroundColor = .clear
        window.contentView = FirstClickHost(rootView: AnyView(GlassRows(taps: taps)))
        window.alphaValue = 0
        window.level = .init(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) - 1)
        window.order(.below, relativeTo: 0)
        defer { window.orderOut(nil); window.close() }
        pump(0.6)
        // The gap: rows at 16...56 and 80...120 from the top, so 68 from the top is between them.
        let point = NSPoint(x: 100, y: 160 - 68)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            NSApp.postEvent(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil,
                eventNumber: 0, clickCount: 1, pressure: 1)!, atStart: false)
        }
        pump(0.5)
        XCTAssertEqual(taps.count, 1, "a click between two rows of a glass panel lands on the panel")
    }

    private func pump(_ seconds: TimeInterval) {
        let deadline = Date().addingTimeInterval(seconds)
        while Date() < deadline {
            if let next = NSApp.nextEvent(matching: .any, until: deadline, inMode: .default, dequeue: true) { NSApp.sendEvent(next) }
        }
    }
}

/// A click on another GenesisTools window keeps the panel open: the vault key window belongs to the app process, the
/// panel to the widget process (Martin, 2026-10-23: "allow with touch id does literally hide the widget").
@MainActor
final class WidgetOwnWindowClickTests: XCTestCase {
    func testAPointOverOneOfOurWindowsCountsAsOurs() async throws {
        _ = NSApplication.shared
        let screen = try XCTUnwrap(NSScreen.screens.first)
        let frame = NSRect(x: screen.frame.minX + 40, y: screen.frame.minY + 40, width: 60, height: 60)
        let window = NSWindow(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0.02
        window.ignoresMouseEvents = true
        window.level = .popUpMenu
        window.orderFrontRegardless()
        defer { window.orderOut(nil); window.close() }
        try await Task.sleep(for: .milliseconds(300))
        let point = NSPoint(x: frame.midX, y: frame.midY)
        XCTAssertTrue(WidgetCoordinator.ownWindowOwnsPoint(point), "our window at the point")
        window.orderOut(nil)
        try await Task.sleep(for: .milliseconds(300))
        XCTAssertFalse(WidgetCoordinator.ownWindowOwnsPoint(point), "another app's window, or none, once ours is gone")
    }
}

/// Switching sessions shows cards at once (Martin, 2026-10-24: "why is it loading every time? can't it just be cached
/// and be prepared at all times"). A snapshot carries the sessions that need you beside the selected one (`warmKeys`),
/// and every session seen once stays cached until a snapshot names it again.
@MainActor
final class WidgetSessionSwitchTests: XCTestCase {
    private func card(_ session: String, _ number: Int) -> WidgetCard {
        WidgetCard(id: "decision:d_\(number)_\(session)", kind: "decision", sessionKey: key(session),
                   sourceId: "d_\(number)_\(session)", at: Double(number), title: "Decision \(number) in \(session)",
                   body: "", status: "open", revision: 1, number: number, choices: [], attachments: [], refs: [],
                   read: false)
    }

    private func key(_ session: String) -> String { "local:codex:\(session):" }

    private func snapshot(selected: String, warm: [String], cards: [WidgetCard],
                          activity: [WidgetActivityEvent] = []) throws -> String {
        let sessions: [[String: Any]] = ["alpha", "beta", "gamma"].map { name in
            ["key": key(name), "target": ["hostId": "local", "provider": "codex", "sessionId": name, "sourceHome": "",
                                          "cwd": "/fixture"],
             "title": name, "project": "Fixture", "activityAt": 0, "status": "waiting", "pinned": true,
             "visible": true, "hiddenByFilter": false]
        }
        let data = try JSONSerialization.data(withJSONObject: [
            "version": 1,
            "state": ["version": 1, "revision": 0, "selectedKey": key(selected),
                      "preferences": WidgetTestPreferences.dictionary(["excludedKeys": [], "projects": [], "sessions": [], "showChanges": false,
                                      "placement": "both", "side": "right", "quietSeconds": 15,
                                      "voiceProvider": "openai", "voiceLanguage": "en"]),
                      "assets": [:], "drafts": [:], "outgoing": []],
            "sessions": sessions,
            "cards": try JSONSerialization.jsonObject(with: JSONEncoder().encode(cards)),
            "activity": try JSONSerialization.jsonObject(with: JSONEncoder().encode(activity)),
            "manifests": [:], "errors": [], "selectedKey": key(selected), "warmKeys": warm.map(key),
            "notifications": ["unread": 0, "needsAnswer": 2, "complete": true, "truncated": false, "sessions": []]])
        return String(decoding: data, as: UTF8.self)
    }

    private func model() throws -> (WidgetModel, URL) {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("widget-switch-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: root.appendingPathComponent("native-submissions"),
                                                withIntermediateDirectories: true)
        let defaults = try XCTUnwrap(UserDefaults(suiteName: "widget.switch." + UUID().uuidString))
        let model = WidgetModel(binaryPath: "/fixture/no-process", stateRoot: root.path, defaults: defaults,
                                appearance: NativeSettingsAppearance(defaults: defaults,
                                    notificationNamespace: "switch." + UUID().uuidString, observeExternalChanges: false))
        return (model, root)
    }

    func testAWarmOrSeenSessionOpensWithItsCardsAndAnUnseenOneLoads() throws {
        let (model, root) = try model()
        defer { model.stop(); try? FileManager.default.removeItem(at: root) }
        let asked = WidgetActivityEvent(id: "e1", sourceId: "d_1_alpha", at: 1, title: "Asked", body: "")
        model.receive([try snapshot(selected: "alpha", warm: ["beta"],
                                    cards: [card("alpha", 1), card("beta", 2)], activity: [asked])])
        if model.selectedKey != key("alpha") { model.select(key("alpha")) }
        XCTAssertEqual(model.cards.map(\.id), ["decision:d_1_alpha"])

        model.select(key("beta"))
        XCTAssertFalse(model.inboxLoading, "the warm session's cards came with the last snapshot")
        XCTAssertEqual(model.cards.map(\.id), ["decision:d_2_beta"])
        XCTAssertEqual(model.sessionActivity, [], "the previous session's activity is not shown as this one's")

        model.select(key("gamma"))
        XCTAssertTrue(model.inboxLoading, "a session no snapshot carried yet still says it loads")
        XCTAssertEqual(model.cards, [])

        // The snapshot that names beta brings a new decision: it just appears.
        model.receive([try snapshot(selected: "beta", warm: [], cards: [card("beta", 2), card("beta", 3)])])
        model.select(key("alpha"))
        XCTAssertFalse(model.inboxLoading, "a session seen once opens from the cache")
        XCTAssertEqual(model.cards.map(\.id), ["decision:d_1_alpha"])
        XCTAssertEqual(model.sessionActivity, [asked], "with the activity last seen for it")
        model.select(key("beta"))
        XCTAssertEqual(model.cards.map(\.id), ["decision:d_2_beta", "decision:d_3_beta"])
    }

    func testTheCacheKeepsTheSessionsRefreshedLast() throws {
        var cache = WidgetSessionCache()
        for index in 0..<(WidgetSessionCache.limit + 2) {
            let name = "s\(index)"
            let json = try snapshot(selected: name, warm: [], cards: [card(name, index)])
            cache.remember(try JSONDecoder().decode(WidgetSnapshot.self, from: Data(json.utf8)))
        }
        XCTAssertEqual(cache.count, WidgetSessionCache.limit)
        XCTAssertNil(cache[key("s0")], "the session refreshed longest ago goes first")
        XCTAssertEqual(cache[key("s\(WidgetSessionCache.limit + 1)")]?.cards.count, 1)
    }
}

/// Counts the send-staged calls of a test whose action runner answers each one differently.
private final class SendCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0
    var count: Int { lock.withLock { value } }
    func next() -> Int { lock.withLock { value += 1; return value } }
}
