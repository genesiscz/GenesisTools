import AppKit
import Combine
import GenesisKit
import SwiftUI
import XCTest
@testable import GenesisToolsHub

/// What the Work mode's first draw costs on the main thread: `WORKMODE` lines (w_3nod2504: `hub.mode.work` main busy
/// 125 to 250 ms in the app). Runs only with `WORK_MODE_BENCH=1`. Each round puts the Work mode's views (the projects
/// sidebar and `WorkMain`) where a placeholder was, as a mode switch does, and activates the screen:
/// - `switch`: the main-thread CPU of that frame (the views built, laid out and drawn while the read runs);
/// - `busy`: the main-thread CPU in the 0.6 s after the switch, the window `HubMainBusy` counts;
/// - `toList`: the wall time until the list's rows are drawn.
/// `cold` rounds make a new screen model (the first switch after a launch), `warm` rounds activate the same one
/// again (every later switch). `WORK_MODE_LIVE=1` reads `WORK_MODE_PROJECT` (default GenesisTools) through the
/// service of `GENESIS_TOOLS_HOME` (a copy of a store, never the live one), `WORK_MODE_AX=1` adds an accessibility
/// client as the user's Mac has, `WORK_MODE_ROUNDS` (default 5). The window is the tests' invisible one, so a number is
/// the direction of a change, not the user's frame time.
@MainActor
final class HubWorkModeBench: XCTestCase {
    func testFirstDrawCost() async throws {
        let env = ProcessInfo.processInfo.environment
        try XCTSkipUnless(env["WORK_MODE_BENCH"] == "1", "set WORK_MODE_BENCH=1 to measure")
        HubDefaults.isolate()
        let live = env["WORK_MODE_LIVE"] == "1"
        let project = live ? (env["WORK_MODE_PROJECT"] ?? "GenesisTools") : "Bench"
        let rounds = Int(env["WORK_MODE_ROUNDS"] ?? "") ?? 5
        // The busy window after a switch: 0.6 s as `HubMainBusy` counts; longer shows work that does not stop.
        let window = Double(env["WORK_MODE_WINDOW"] ?? "") ?? 0.6
        let makeSource: () -> WorkSource = {
            live ? LiveWorkSource() : SelectBenchSource(SelectBenchSource.busyProject(), delay: .milliseconds(30))
        }
        let suite = "HubWorkModeBench.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        let preferences = HubPreferences(defaults: UserDefaults(suiteName: suite)!, broadcasts: false, observeExternalChanges: false)
        let size = NSSize(width: 1440, height: 900)
        let rig = ScrollRig(AnyView(Self.placeholder(size)), size: size)
        defer { rig.close() }
        let host = try XCTUnwrap(rig.window.contentView as? NSHostingView<AnyView>)
        rig.settle(0.5)
        if env["WORK_MODE_AX"] == "1" {
            print("WORKMODE ax elements=\(HubBenchAccessibilityClient.start())")
            rig.settle(0.5)
        }
        RenderProbe.enabled = true
        defer { RenderProbe.enabled = false }
        var warmScreen: WorkScreenModel?
        var costs: [String: [Double]] = [:]
        var bodies: [String: [String: Int]] = [:]
        for round in 0..<(rounds * 2) {
            let kind = round % 2 == 0 ? "cold" : "warm"
            let screen = kind == "warm" ? (warmScreen ?? WorkScreenModel(source: makeSource())) : WorkScreenModel(source: makeSource())
            if warmScreen == nil { warmScreen = screen }
            screen.project = project
            _ = RenderProbe.take()
            let started = Date()
            // What the screen publishes in a round, with the time since the switch: what each later pass answers.
            var published: [String] = []
            func note<T>(_ name: String, _ publisher: Published<T>.Publisher) -> AnyCancellable {
                publisher.dropFirst().sink { _ in published.append("\(name)@\(Int(Date().timeIntervalSince(started) * 1000))") }
            }
            let sinks = [note("results", screen.$results), note("index", screen.$index), note("indexLoading", screen.$indexLoading),
                         note("isLoading", screen.$isLoading), note("isFirstLoad", screen.$isFirstLoad),
                         note("snapshot", screen.$snapshot), note("projects", screen.$projects),
                         note("projectsLoaded", screen.$projectsLoaded), note("outline", screen.$outline),
                         note("live", screen.$live), note("filter", screen.$filter)]
            let startCPU = rig.cpu()
            screen.activate()
            host.rootView = AnyView(Self.workMode(screen, preferences: preferences, size: size))
            host.layoutSubtreeIfNeeded()
            rig.window.displayIfNeeded()
            costs["\(kind).switch", default: []].append(rig.cpu() - startCPU)
            let switchedCPU = rig.cpu()
            while screen.results == nil && screen.failure == nil && Date().timeIntervalSince(started) < 20 {
                try await Task.sleep(for: .milliseconds(2))
            }
            let arrivedCPU = rig.cpu()
            host.layoutSubtreeIfNeeded()
            rig.window.displayIfNeeded()
            let listCPU = rig.cpu()
            costs["\(kind).toList(wall)", default: []].append(Date().timeIntervalSince(started) * 1000)
            rig.pump(until: started.addingTimeInterval(window))
            costs["\(kind).busy", default: []].append(rig.cpu() - startCPU)
            // Where the busy time goes: the wait for the read, the list's frame, and what runs after it.
            costs["\(kind).part.wait", default: []].append(arrivedCPU - switchedCPU)
            costs["\(kind).part.list", default: []].append(listCPU - arrivedCPU)
            costs["\(kind).part.after", default: []].append(rig.cpu() - listCPU)
            bodies[kind, default: [:]].merge(RenderProbe.take(), uniquingKeysWith: +)
            if round == 2 || round == 3 { print("WORKMODE publishes \(kind) " + published.joined(separator: " ")) }
            sinks.forEach { $0.cancel() }
            XCTAssertNil(screen.failure, screen.failure ?? "")
            // Back to another mode, as the user leaves Work.
            screen.deactivate()
            host.rootView = AnyView(Self.placeholder(size))
            rig.settle(0.4)
        }
        if let rows = warmScreen?.results {
            print("WORKMODE project=\(project) containers=\(rows.containers.count) spotted=\(rows.spotted.count) outline=\(rows.outlineCount)")
        }
        for key in costs.keys.sorted() { report(key, costs[key] ?? []) }
        for (kind, counts) in bodies.sorted(by: { $0.key < $1.key }) {
            print("WORKMODE bodies \(kind) " + counts.sorted { $0.value > $1.value }.prefix(24).map { "\($0.key)=\($0.value)" }.joined(separator: " "))
        }
    }

    /// A long Handoffs section is folded in the Work mode's first frame. Folded a frame later, it built its rows and
    /// then faded them out, about 100 ms of the main thread on each switch to Work (w_3nod2504).
    func testALongHandoffsSectionIsFoldedInTheFirstFrame() async throws {
        HubDefaults.isolate()
        let screen = WorkScreenModel(source: SelectBenchSource(SelectBenchSource.busyProject(), delay: .milliseconds(5)))
        screen.project = "Bench"
        screen.activate()
        defer { screen.deactivate() }
        let deadline = Date().addingTimeInterval(5)
        while screen.results == nil && Date() < deadline { try await Task.sleep(for: .milliseconds(20)) }
        XCTAssertNotNil(screen.results, screen.failure ?? "no rows")
        let suite = "HubWorkModeBench.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }
        let preferences = HubPreferences(defaults: UserDefaults(suiteName: suite)!, broadcasts: false, observeExternalChanges: false)
        RenderProbe.enabled = true
        defer { RenderProbe.enabled = false }
        _ = RenderProbe.take()
        let size = NSSize(width: 1440, height: 900)
        let rig = ScrollRig(AnyView(Self.workMode(screen, preferences: preferences, size: size)), size: size)
        defer { rig.close() }
        rig.settle(0.6)
        let bodies = RenderProbe.take()
        XCTAssertEqual(bodies["work.container.body"] ?? 0, 0, "the folded Handoffs section built its rows: \(bodies)")
        XCTAssertGreaterThan(bodies["work.row.body"] ?? 0, 0, "no spotted row was drawn: \(bodies)")
    }

    /// Another mode's place in the window: something drawn, so the switch replaces a real view.
    static func placeholder(_ size: NSSize) -> some View {
        Text("Another mode").frame(width: size.width, height: size.height).background(Color.black)
            .environment(\.colorScheme, .dark)
    }

    /// The Work mode as the hub lays it out: the projects sidebar beside the main view.
    static func workMode(_ screen: WorkScreenModel, preferences: HubPreferences, size: NSSize) -> some View {
        // `WORK_MODE_PART`: `control` (a plain text, what any switch costs), `sidebar` or `main` alone.
        let part = ProcessInfo.processInfo.environment["WORK_MODE_PART"] ?? ""
        return HStack(spacing: 0) {
            if part == "control" {
                Text("Work").frame(maxWidth: .infinity, maxHeight: .infinity)
            } else {
                if part != "main" {
                    WorkProjectsList(screen: screen, filter: "", openProject: { screen.project = $0 }).frame(width: 220)
                }
                if part != "sidebar" { WorkMain(screen: screen, preferences: preferences) }
            }
        }
        .frame(width: size.width, height: size.height)
        .environment(\.colorScheme, .dark)
        // `WORK_MODE_NOANIM=1`: every animation off, to tell an animation's frames from the first draw.
        .transaction { if ProcessInfo.processInfo.environment["WORK_MODE_NOANIM"] == "1" { $0.disablesAnimations = true } }
    }

    private func report(_ label: String, _ costs: [Double]) {
        guard !costs.isEmpty else { return print("WORKMODE \(label) none") }
        let sorted = costs.sorted()
        print(String(format: "WORKMODE %@ n=%d p50=%.1f p90=%.1f max=%.1f", label, costs.count, sorted[sorted.count / 2],
                     sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.9))], sorted.last ?? 0))
    }
}
