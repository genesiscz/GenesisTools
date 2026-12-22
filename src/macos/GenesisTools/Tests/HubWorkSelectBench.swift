import AppKit
import GenesisKit
import SwiftUI
import Vision
import XCTest
@testable import GenesisToolsHub

/// A store shaped like a busy project (about 500 open rows, as GenesisTools has), whose detail read takes as long as a
/// read through the service does.
@MainActor
private final class SelectBenchSource: WorkSource {
    let value: WorkSnapshotValue
    let delay: Duration
    init(_ value: WorkSnapshotValue, delay: Duration) { self.value = value; self.delay = delay }
    func projects() async throws -> [String] { [value.project] }
    func snapshot(project: String) async throws -> WorkSnapshotValue { value }
    func notify(project: String) async throws -> [WorkNotifyRow] { [] }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        WorkActionOutcome(ok: true, message: "")
    }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { _ in } }

    func detail(ref: String) async throws -> WorkItemDetail {
        try await Task.sleep(for: delay)
        let row = value.containers.flatMap { [WorkRowValue(ref: $0.ref, state: $0.state, type: $0.type, title: $0.title)] + $0.members }
            .first { $0.ref == ref }
        let triage = value.triage.first { $0.ref == ref }
        let title = row?.title ?? triage?.title ?? ref
        let body = (1...40).map { "- Line \($0) of the description: what was seen, where, and what the owner expects instead." }
            .joined(separator: "\n")
        let log = (1...15).map { n in
            WorkItemDetail.Event(seq: n, ts: Date(timeIntervalSince1970: 1_795_000_000 + Double(n) * 600), kind: "commented",
                                 actor: "Review agent", summary: "Comment \(n): the fix is in the branch, the check ran on the Mac.")
        }
        return WorkItemDetail(item: .init(id: ref, title: title, type: row?.type ?? triage?.type ?? "task",
                                          state: row?.state ?? triage?.state ?? "open", project: value.project, body: body,
                                          severity: triage?.severity,
                                          fields: ["where": triage?.where ?? "src/x.swift:1", "why": triage?.why ?? "Because.",
                                                   "userSees": triage?.userSees ?? "Nothing."]),
                              log: log)
    }

    static func busyProject() -> WorkSnapshotValue {
        let containers = (1...60).map { n in
            WorkContainerValue(ref: String(format: "h_sel%03d", n), type: n % 4 == 0 ? "epic" : "handoff", state: "active",
                               title: "Container \(n): the review fixes of the stacked pull requests", open: 3, total: 4,
                               members: (1...4).map { t in
                                   WorkRowValue(ref: String(format: "h_sel%03d:t%d", n, t), state: t == 1 ? "done" : "open",
                                                type: "task", title: "Task \(t) of container \(n)", slot: "t\(t)")
                               })
        }
        var triage: [WorkTriageValue] = []
        var n = 0
        for (group, type, count) in [("awaits-owner", "bug", 15), ("spotted", "bug", 70), ("spotted", "task", 60),
                                     ("spotted", "test", 40), ("spotted", "cleanup", 35), ("spotted", "idea", 25),
                                     ("reopened-no-worker", "bug", 20)] {
            for i in 1...count {
                n += 1
                triage.append(WorkTriageValue(
                    ref: String(format: "w_sel%04d", n), group: group, type: type,
                    state: group == "awaits-owner" ? "fixed" : group == "spotted" ? "spotted" : "reopened",
                    title: "The \(type) number \(i): a title as long as the ones agents write when they spot something",
                    where: "src/macos/GenesisKit/Sources/GenesisKit/Work/WorkScreenViews.swift:\(100 + n)",
                    why: "Found while reviewing another change; fixing it now would widen that pull request.",
                    userSees: "The list stutters when it scrolls and the row under the pointer flickers.",
                    severity: n % 3 == 0 ? "high" : "medium", spottedBy: "Review agent"))
            }
        }
        return WorkSnapshotValue(project: "Bench", containers: containers, triage: triage)
    }
}

/// What a select of the next row costs: `WORKSELECT` lines. Runs only with `WORK_SELECT_BENCH=1`. `WORK_SELECT_LIVE=1`
/// reads `WORK_SELECT_PROJECT` (default GenesisTools) through the service of `GENESIS_TOOLS_HOME` (a copy of a store,
/// never the live one), `WORK_SELECT_AX=1` adds an accessibility client, `WORK_SELECT_DELAY_MS` sets the invented
/// store's detail read (default 60). Per step: the main-thread CPU of the select and its first frame, whether that frame
/// has the row's title, the wall time to the title, the CPU from then until the detail is drawn, and how far the list
/// moved. The window is the tests' invisible one, so a number is the direction of a change, not the user's frame time.
@MainActor
final class HubWorkSelectBench: XCTestCase {
    func testSelectCost() async throws {
        let env = ProcessInfo.processInfo.environment
        try XCTSkipUnless(env["WORK_SELECT_BENCH"] == "1", "set WORK_SELECT_BENCH=1 to measure")
        HubDefaults.isolate()
        let live = env["WORK_SELECT_LIVE"] == "1"
        let delay = Duration.milliseconds(Int(env["WORK_SELECT_DELAY_MS"] ?? "") ?? 60)
        let source: WorkSource = live ? LiveWorkSource() : SelectBenchSource(SelectBenchSource.busyProject(), delay: delay)
        // Every section open, so the rows after the start row are the rows under it on screen (a folded section's rows
        // are in `visibleRefs` too, and a select there unfolds it, which no click can do).
        HubDefaults.store.set(false, forKey: HubWorkSections.foldLongListsKey)
        let screen = WorkScreenModel(source: source)
        screen.project = live ? (env["WORK_SELECT_PROJECT"] ?? "GenesisTools") : "Bench"
        screen.activate()
        defer { screen.deactivate() }
        let deadline = Date().addingTimeInterval(30)
        while screen.results == nil && Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        let rows = try XCTUnwrap(screen.results, screen.failure ?? "no rows")
        let suite = "HubWorkSelectBench.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        let preferences = HubPreferences(defaults: UserDefaults(suiteName: suite)!, broadcasts: false, observeExternalChanges: false)
        let size = NSSize(width: 1400, height: 900)
        let rig = ScrollRig(AnyView(WorkMain(screen: screen, preferences: preferences)
            .frame(width: size.width, height: size.height).environment(\.colorScheme, .dark)), size: size)
        defer { rig.close() }
        rig.settle(2.0)
        if env["WORK_SELECT_AX"] == "1" {
            print("WORKSELECT ax elements=\(HubBenchAccessibilityClient.start())")
            rig.settle(1.0)
        }
        let list = try XCTUnwrap(rig.list, "no list scroll view")
        let refs = screen.visibleRefs
        print("WORKSELECT rows visible=\(refs.count) containers=\(rows.containers.count) spotted=\(rows.spotted.count) outline=\(rows.outlineCount) contentHeight=\(Int(list.documentView?.frame.height ?? 0))")
        let steps = min(Int(env["WORK_SELECT_STEPS"] ?? "") ?? 6, refs.count / 2 - 1)
        guard steps > 0 else { return }
        // Start in the middle of the list, then scroll so the rows after the start row are on screen: a click selects a
        // row the reader sees, and the list must stay where it is.
        let start = refs.count / 2
        screen.select(refs[start])
        try await waitForDetail(screen, ref: refs[start], rig: rig)
        rig.settle(0.5)
        // A real wheel gesture, as the reader scrolls: setting the clip view by hand is undone by SwiftUI's next layout.
        let wheelAt = list.convert(NSPoint(x: 220, y: list.bounds.midY), to: nil)
        let scrolledFrom = list.contentView.bounds.origin.y
        _ = rig.gesture(at: wheelAt, dy: -18, steps: 25)
        rig.settle(0.8)
        print("WORKSELECT scrolled \(Int(scrolledFrom))->\(Int(list.contentView.bounds.origin.y))")
        // A plain publish of the screen (a live reload that changed nothing): the list must stay where the wheel left it.
        if env["WORK_SELECT_PUBLISH_FIRST"] == "1" {
            let held = list.contentView.bounds.origin.y
            screen.objectWillChange.send()
            rig.settle(0.5)
            print("WORKSELECT publish moved \(Int(held))->\(Int(list.contentView.bounds.origin.y))")
        }
        let origin: WorkSelectionOrigin = env["WORK_SELECT_ORIGIN"] == "route" ? .route : .click

        RenderProbe.enabled = true
        defer { RenderProbe.enabled = false }
        _ = RenderProbe.take()
        var selectBodies: [String: Int] = [:], arrivalBodies: [String: Int] = [:]
        var selectCosts: [Double] = [], arrivalCosts: [Double] = [], toTitle: [Double] = []
        var atOnce = 0, moved = 0
        for step in 1...steps {
            let ref = refs[start + step]
            let title = screen.title(for: ref) ?? ref
            let before = list.contentView.bounds.origin.y
            let started = Date()
            selectCosts.append(rig.measure { screen.select(ref, origin: origin) })
            if Self.shownTitle(screen) == title { atOnce += 1 }
            selectBodies.merge(RenderProbe.take(), uniquingKeysWith: +)
            let arrival = rig.cpu()
            // Await, never pump: the detail read is a main-actor task, and a nested run loop inside this test's own
            // main-actor job never runs it.
            while Self.shownTitle(screen) != title && Date().timeIntervalSince(started) < 10 { try await Task.sleep(for: .milliseconds(2)) }
            toTitle.append(Date().timeIntervalSince(started) * 1000)
            try await waitForDetail(screen, ref: ref, rig: rig)
            rig.window.contentView?.layoutSubtreeIfNeeded()
            rig.window.displayIfNeeded()
            rig.pump(until: Date().addingTimeInterval(0.1))
            arrivalCosts.append(rig.cpu() - arrival)
            arrivalBodies.merge(RenderProbe.take(), uniquingKeysWith: +)
            rig.settle(0.3)
            let after = list.contentView.bounds.origin.y
            if abs(after - before) > 0.5 { moved += 1; print("WORKSELECT moved step=\(step) \(Int(before))->\(Int(after))") }
        }
        report("select", selectCosts, extra: "origin=\(origin) titleAtOnce=\(atOnce)/\(steps) listMoved=\(moved)")
        report("toTitle(wall)", toTitle)
        report("arrival", arrivalCosts)
        print("WORKSELECT bodies select " + selectBodies.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: " "))
        print("WORKSELECT bodies arrival " + arrivalBodies.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: " "))
    }

    /// A click on the next row shows its title in the frame of the click, before the read answers, and the list stays
    /// where the reader scrolled it. A key step to a row below the viewport still brings it into view.
    func testAClickShowsTheTitleAtOnceAndTheListStaysStill() async throws {
        HubDefaults.isolate()
        HubDefaults.store.set(false, forKey: HubWorkSections.foldLongListsKey)
        let screen = WorkScreenModel(source: SelectBenchSource(SelectBenchSource.busyProject(), delay: .milliseconds(300)))
        screen.project = "Bench"
        screen.activate()
        defer { screen.deactivate() }
        let deadline = Date().addingTimeInterval(5)
        while screen.results == nil && Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertNotNil(screen.results, screen.failure ?? "no rows")
        let suite = "HubWorkSelectBench.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        let preferences = HubPreferences(defaults: UserDefaults(suiteName: suite)!, broadcasts: false, observeExternalChanges: false)
        let size = NSSize(width: 1400, height: 900)
        let rig = ScrollRig(AnyView(WorkMain(screen: screen, preferences: preferences)
            .frame(width: size.width, height: size.height).environment(\.colorScheme, .dark)), size: size)
        defer { rig.close() }
        rig.settle(1.5)
        let list = try XCTUnwrap(rig.list, "no list scroll view")
        _ = rig.gesture(at: list.convert(NSPoint(x: 220, y: list.bounds.midY), to: nil), dy: -18, steps: 40)
        rig.settle(0.8)
        let refs = screen.visibleRefs
        let shown = list.contentView.bounds.origin.y
        XCTAssertGreaterThan(shown, 200, "the wheel must have scrolled the list")
        // The rows in the middle of the viewport: the spotted rows are about 50 pt tall, the containers about 30.
        XCTAssertGreaterThan(refs.count, 40)
        let target = refs[30]
        screen.select(target, origin: .click)
        XCTAssertEqual(Self.shownTitle(screen), screen.title(for: target), "the inspector must show the row's title before the read answers")
        XCTAssertNil(screen.itemDetail, "the read takes 300 ms, so the title came from the row")
        rig.window.contentView?.layoutSubtreeIfNeeded()
        rig.window.displayIfNeeded()
        let drawn = try Self.inspectorText(rig)
        XCTAssertNil(screen.itemDetail, "the picture was taken before the read answered")
        let words = try XCTUnwrap(screen.title(for: target)).split(separator: " ").prefix(2)
        for word in words {
            XCTAssertTrue(drawn.contains(String(word)), "the inspector does not draw the title: \(drawn)")
        }
        rig.settle(0.2)
        let afterClick = list.contentView.bounds.origin.y
        let read = Date().addingTimeInterval(3)
        while screen.itemDetail?.item.id != target && Date() < read { try await Task.sleep(for: .milliseconds(10)) }
        rig.settle(0.3)
        XCTAssertEqual(screen.itemDetail?.item.id, target)
        print("WORKSELECT test shown=\(shown) afterClick=\(afterClick) afterDetail=\(list.contentView.bounds.origin.y)")
        XCTAssertEqual(afterClick, shown, accuracy: 0.5, "a click must not move the list")
        XCTAssertEqual(list.contentView.bounds.origin.y, shown, accuracy: 0.5, "the item's read must not move the list")
    }

    /// The text the window draws in the inspector's part, at its trailing edge (the list shows the same title).
    private static func inspectorText(_ rig: ScrollRig) throws -> String {
        let view = try XCTUnwrap(rig.window.contentView)
        let area = NSRect(x: view.bounds.maxX - 420, y: view.bounds.minY, width: 420, height: view.bounds.height)
        let picture = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: area))
        view.cacheDisplay(in: area, to: picture)
        let request = VNRecognizeTextRequest()
        try VNImageRequestHandler(cgImage: try XCTUnwrap(picture.cgImage)).perform([request])
        return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
    }

    /// The title the inspector shows for the selected item.
    static func shownTitle(_ screen: WorkScreenModel) -> String? {
        guard let ref = screen.itemRef else { return nil }
        if let detail = screen.itemDetail, detail.item.id == ref { return detail.item.title }
        return screen.itemPreview?.id == ref ? screen.itemPreview?.title : nil
    }

    private func waitForDetail(_ screen: WorkScreenModel, ref: String, rig: ScrollRig) async throws {
        let deadline = Date().addingTimeInterval(15)
        while screen.itemDetail?.item.id != ref && screen.failure == nil && Date() < deadline {
            try await Task.sleep(for: .milliseconds(2))
        }
        XCTAssertEqual(screen.itemDetail?.item.id, ref, screen.failure ?? "detail load timed out")
    }

    private func report(_ label: String, _ costs: [Double], extra: String = "") {
        guard !costs.isEmpty else { return print("WORKSELECT \(label) none") }
        let sorted = costs.sorted()
        print(String(format: "WORKSELECT %@ n=%d p50=%.1f p90=%.1f max=%.1f %@", label, costs.count, sorted[sorted.count / 2],
                     sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.9))], sorted.last ?? 0, extra))
    }
}
