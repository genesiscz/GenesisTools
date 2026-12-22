import AppKit
@testable import GenesisKit
import GenesisKitTestHooks
import SwiftUI
import XCTest
@testable import GenesisToolsHub

/// A project whose plan tree has 360 rows, every level open: ten epics with five features each, six tasks each.
private final class DragBenchSource: WorkSource {
    let tree = DragBenchSource.plan()
    func projects() async throws -> [String] { ["Bench"] }
    func snapshot(project: String) async throws -> WorkSnapshotValue {
        WorkSnapshotValue(project: "Bench", containers: [], triage: [])
    }
    func detail(ref: String) async throws -> WorkItemDetail { throw WorkSourceError("No detail in the drag bench") }
    func notify(project: String) async throws -> [WorkNotifyRow] { [] }
    func outline(project: String, root: String?) async throws -> WorkOutlineValue { tree }
    func perform(_ action: WorkScreenAction, project: String) async throws -> WorkActionOutcome {
        WorkActionOutcome(ok: true, message: "")
    }
    func changes() -> AsyncStream<WorkSourceEvent> { AsyncStream { _ in } }

    static func plan() -> WorkOutlineValue {
        var nodes: [WorkOutlineNodeValue] = []
        for e in 1...10 {
            let epic = String(format: "w_epic%04d", e)
            nodes.append(.init(ref: epic, type: "epic", title: "Epic \(e): the plan of a quarter of work", project: "Bench",
                               children: 5, rollup: .init(total: 35, open: 30)))
            for f in 1...5 {
                let feature = String(format: "w_feat%02d%02d", e, f)
                let key = "\(epic)>\(feature)"
                nodes.append(.init(ref: feature, state: "active", type: "feature",
                                   title: "Feature \(f) of epic \(e): rows that a reader drags to plan the work",
                                   project: "Bench", parent: epic, key: key, above: epic, via: "parent", depth: 1,
                                   children: 6, rollup: .init(total: 6, open: 5)))
                for t in 1...6 {
                    let task = String(format: "w_task%02d%02d%02d", e, f, t)
                    nodes.append(.init(ref: task, state: t == 1 ? "done" : "open", type: "task",
                                       title: "Task \(t): one step of feature \(f) with a title as long as agents write",
                                       project: "Bench", parent: feature, key: "\(key)>\(task)", above: feature,
                                       via: "parent", depth: 2))
                }
            }
        }
        return WorkOutlineValue(project: "Bench", nodes: nodes)
    }
}

/// What the drag and drop modifiers of the plan-tree rows cost at rest: `WORKDRAG` lines. Runs only with
/// `WORK_DRAG_BENCH=1`. Each round builds a fresh window with the modifiers on and another with them off (the order
/// flips every round), and reads the main-thread CPU of the first show, a second at rest, frames down the tree, a
/// wheel gesture, a pointer sweep and a publish of the screen model. The window is the tests' invisible one (alpha 0,
/// below the desktop) and no accessibility client is attached, so a number is the direction of a change, not the
/// user's frame time.
@MainActor
final class HubWorkDragBench: XCTestCase {
    func testDragModifiersCostAtRest() async throws {
        let env = ProcessInfo.processInfo.environment
        try XCTSkipUnless(env["WORK_DRAG_BENCH"] == "1", "set WORK_DRAG_BENCH=1 to measure")
        HubDefaults.isolate()
        HubDefaults.store.set(false, forKey: HubWorkSections.foldLongListsKey)
        RenderProbe.enabled = true
        defer { RenderProbe.enabled = false }
        let rounds = Int(env["WORK_DRAG_ROUNDS"] ?? "") ?? 6
        _ = try await run(drag: true)
        var runs: [Bool: [[String: Double]]] = [true: [], false: []]
        for round in 0..<rounds {
            for drag in round % 2 == 0 ? [true, false] : [false, true] {
                runs[drag, default: []].append(try await run(drag: drag))
            }
        }
        let on = runs[true] ?? [], off = runs[false] ?? []
        let rows = Self.median(on.compactMap { $0["rows.shown"] })
        for key in (on.first?.keys.sorted() ?? []) {
            let measuredOff = off.compactMap { $0[key] }
            let a = Self.median(on.compactMap { $0[key] })
            // A key only the drag condition has (the drop targets mid-drag) has no baseline to compare with.
            guard !measuredOff.isEmpty else {
                print(String(format: "WORKDRAG %@ on=%.3f unpaired", key, a))
                continue
            }
            let b = Self.median(measuredOff)
            print(String(format: "WORKDRAG %@ on=%.3f off=%.3f diff=%.3f perShownRow=%.4f", key, a, b, a - b,
                         rows > 0 ? (a - b) / rows : 0))
        }
        for key in ["show", "frame.p50", "idle1s"] {
            print("WORKDRAG runs \(key) on=\(on.compactMap { $0[key] }.map { String(format: "%.2f", $0) }) off=\(off.compactMap { $0[key] }.map { String(format: "%.2f", $0) })")
        }
    }

    private func run(drag: Bool) async throws -> [String: Double] {
        let suite = "HubWorkDragBench.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let outline = WorkOutlinePreferences(store: defaults)
        outline.openLevels = 0
        outline.dragToMove = drag
        let screen = WorkScreenModel(source: DragBenchSource(), outlinePreferences: outline)
        screen.project = "Bench"
        screen.activate()
        defer { screen.deactivate() }
        let deadline = Date().addingTimeInterval(10)
        // The done tasks (one in six) stay out of the open plan tree: 310 rows.
        while (screen.results?.outline.count ?? 0) < 310 && Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertEqual(screen.results?.outline.count, 310, screen.failure ?? "the plan tree did not open")
        let preferences = HubPreferences(defaults: defaults, broadcasts: false, observeExternalChanges: false)
        let size = NSSize(width: 1400, height: 900)
        _ = RenderProbe.take()
        let start = Self.cpu()
        let rig = ScrollRig(AnyView(WorkMain(screen: screen, preferences: preferences)
            .frame(width: size.width, height: size.height).environment(\.colorScheme, .dark)), size: size)
        defer { rig.close() }
        rig.window.contentView?.layoutSubtreeIfNeeded()
        rig.window.displayIfNeeded()
        var values = ["show": Self.cpu() - start]
        rig.settle(0.6)
        values["show+settle"] = Self.cpu() - start
        values["rows.shown"] = Double(RenderProbe.take()["work.outline.row.body"] ?? 0)
        let list = try XCTUnwrap(rig.list, "no list scroll view")
        var idle = Self.cpu()
        rig.settle(1.0)
        values["idle1s"] = Self.cpu() - idle
        _ = RenderProbe.take()

        var frames: [Double] = []
        let height = list.documentView?.frame.height ?? 0
        var y: CGFloat = 0
        while y < height - list.contentView.bounds.height && frames.count < 80 {
            y += 90
            frames.append(rig.frame(list, to: y))
        }
        values["frame.p50"] = Self.median(frames)
        values["frame.p90"] = Self.percentile(frames, 0.9)
        values["rows.frames"] = Double(RenderProbe.take()["work.outline.row.body"] ?? 0)
        rig.scroll(list, to: height / 3)
        rig.settle(0.3)
        _ = RenderProbe.take()

        let point = list.convert(NSPoint(x: 260, y: list.bounds.midY), to: nil)
        values["wheel.p50"] = Self.median(rig.gesture(at: point, dy: -18, steps: 24))
        rig.settle(0.3)
        let top = list.convert(NSPoint(x: 260, y: list.bounds.maxY - 10), to: nil).y
        var hover: [Double] = []
        for step in 0..<60 { hover.append(rig.move(to: NSPoint(x: 260, y: top - CGFloat(step) * 12))) }
        values["hover.p50"] = Self.median(hover)
        rig.settle(0.3)
        var publishes: [Double] = []
        for _ in 0..<10 {
            publishes.append(rig.measure { screen.objectWillChange.send() })
            rig.settle(0.05)
        }
        values["publish.p50"] = Self.median(publishes)
        idle = Self.cpu()
        rig.settle(1.0)
        values["idle1s.after"] = Self.cpu() - idle
        // While a plan-tree drag runs, every row is a drop target: the frames of a drag that scrolls the tree.
        if drag {
            WorkOutlineDrag.shared.begin("w_task010102", watchesButton: false)
            rig.scroll(list, to: 0)
            rig.settle(0.3)
            var dragging: [Double] = []
            var y: CGFloat = 0
            while y < height - list.contentView.bounds.height && dragging.count < 40 {
                y += 90
                dragging.append(rig.frame(list, to: y))
            }
            values["dragging.frame.p50"] = Self.median(dragging)
            WorkOutlineDrag.shared.end()
            rig.settle(0.3)
        }
        return values
    }

    static func median(_ values: [Double]) -> Double { percentile(values, 0.5) }

    static func percentile(_ values: [Double], _ p: Double) -> Double {
        guard !values.isEmpty else { return 0 }
        let sorted = values.sorted()
        return sorted[min(sorted.count - 1, Int(Double(sorted.count) * p))]
    }

    static func cpu() -> Double {
        var time = timespec()
        clock_gettime(CLOCK_THREAD_CPUTIME_ID, &time)
        return Double(time.tv_sec) * 1000 + Double(time.tv_nsec) / 1_000_000
    }
}
