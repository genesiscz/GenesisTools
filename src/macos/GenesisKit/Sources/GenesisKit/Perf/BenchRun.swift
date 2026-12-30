//
//  BenchRun.swift
//
//  The runner of a scripted bench: a part opens its real window off screen, does what a person does, and this measures
//  what each act costs the main thread. A part gives the scenarios; the runner keeps the numbers, writes the report after
//  every scenario (so a wedge still leaves what was measured) and ends the process.
//
//  A step is one act. Its cost is the main thread's awake time from the act until the run loop is at rest again
//  (`MainBusy.Meter`), which holds SwiftUI's update, AppKit layout and drawing. With `settle` the step lasts until the
//  act's result is there, so it holds the whole load.
//
//  The hub has its own older runner (HubBench), tied to its own steps and probes; new benches use this one.
//

import AppKit

/// Numbers over the steps of one scenario, in milliseconds.
public struct BenchStats: Codable, Equatable, Sendable {
    public var p50: Double
    public var p95: Double
    public var max: Double
    public var sum: Double
    public var over16: Int
    public var over33: Int
    public var over100: Int

    public static func of(_ samples: [Double]) -> BenchStats {
        let sorted = samples.sorted()
        func percentile(_ share: Double) -> Double {
            sorted.isEmpty ? 0 : sorted[Swift.min(sorted.count - 1, Int((Double(sorted.count - 1) * share).rounded()))]
        }
        func tenth(_ value: Double) -> Double { (value * 10).rounded() / 10 }
        return BenchStats(p50: tenth(percentile(0.5)), p95: tenth(percentile(0.95)), max: tenth(sorted.last ?? 0), sum: tenth(sorted.reduce(0, +)),
                          over16: sorted.count { $0 > 16.7 }, over33: sorted.count { $0 > 33.3 }, over100: sorted.count { $0 > 100 })
    }
}

/// One line of the report: a scenario, or one group of its steps ("drag.release").
public struct BenchEntry: Codable, Equatable, Sendable {
    public var name: String
    public var steps: Int
    /// Why nothing was measured. A skipped scenario is never counted as good.
    public var skipped: String?
    public var busyMs: BenchStats?
    /// The longest single pass of the run loop, which is the worst stall a person felt.
    public var longestPassMs: Double?
    /// The longest pass of each step, so p50 is what an act of this kind usually feels like.
    public var passMs: BenchStats?
    /// The same passes without their waits: what the main thread computed in them.
    public var passCpuMs: BenchStats?
    /// The longest passes with their step, and what each of them drew.
    public var worst: [BenchPass]?
    /// The bodies that were drawn while the scenario ran (RenderProbe), on the first entry of the scenario.
    public var bodies: [String: Int]?
    /// Other numbers per step, such as the time until the picture was there.
    public var series: [String: BenchStats]?
    public var values: [String: Double]?
}

/// One long pass of a step.
public struct BenchPass: Codable, Equatable, Sendable {
    public var step: Int
    /// What the step did, when the bench says it: the tool that was opened.
    public var act: String?
    public var pass: MainBusy.Meter.Pass
}

public struct BenchReport: Codable, Equatable, Sendable {
    public var partial: Bool
    public var date: String
    public var info: [String: String]
    public var scenarios: [BenchEntry]
}

/// The steps of one scenario while it runs.
@MainActor
public final class BenchScenario {
    private struct Group {
        var busy: [Double] = []
        var longest = 0.0
        var pass: [Double] = []
        var passCpu: [Double] = []
        var long: [BenchPass] = []
        var series: [String: [Double]] = [:]
        var skipped: String?
    }

    private let name: String
    private var order: [String] = []
    private var groups: [String: Group] = [:]
    private var values: [String: Double] = [:]
    private let bodiesAtStart = RenderProbe.snapshot()

    /// A pass shorter than half a frame of 60 Hz is nothing to look at.
    private static let looksAt = 8.0
    private static let worstKept = 40

    init(name: String) {
        self.name = name
    }

    /// One act, then the run loop runs for `delay` before the next one.
    public func step(_ group: String = "", delay: TimeInterval = 0.008, _ action: () -> Void) async {
        let meter = MainBusy.Meter(keeps: Self.looksAt)
        meter.start()
        action()
        try? await Task.sleep(for: .seconds(delay))
        record(group, meter.stop(), meter.long)
    }

    /// One act that loads something: the step lasts until `ready` answers yes and the main thread rests again.
    /// When `cap` passed first, the step is counted and the series `notReady` says so. `named`: what this step does, for its
    /// long passes. Returns the busy time.
    @discardableResult
    public func settle(_ group: String = "", named act: String? = nil, cap: TimeInterval = 8, until ready: @MainActor () -> Bool = { true }, _ action: () -> Void) async -> Double {
        let meter = MainBusy.Meter(keeps: Self.looksAt)
        let began = ContinuousClock.now
        meter.start()
        action()
        var isThere = false
        repeat {
            try? await Task.sleep(for: .milliseconds(20))
            isThere = ready()
        } while !isThere && began.duration(to: .now) < .seconds(cap)
        sample("readyMs", began.duration(to: .now) / .milliseconds(1), group: group)
        if !isThere {
            sample("notReady", 1, group: group)
        }
        // At rest: three checks of 100 ms in a row with under 8 ms of work, at most 3 s more.
        var quiet = 0
        var last = meter.read().busyMs
        for _ in 0..<30 where quiet < 3 {
            try? await Task.sleep(for: .milliseconds(100))
            let now = meter.read().busyMs
            quiet = now - last < 8 ? quiet + 1 : 0
            last = now
        }
        let reading = meter.stop()
        record(group, reading, meter.long, act)
        return reading.busyMs
    }

    public func sample(_ key: String, _ value: Double, group: String = "") {
        edit(group) { $0.series[key, default: []].append(value) }
    }

    public func value(_ key: String, _ value: Double) {
        values[key] = value
    }

    /// Nothing of this group exists here; with no group, the whole scenario.
    public func skip(_ why: String, group: String = "") {
        edit(group) { $0.skipped = why }
    }

    private func record(_ group: String, _ reading: MainBusy.Meter.Reading, _ long: [MainBusy.Meter.Pass], _ act: String? = nil) {
        edit(group) { group in
            let step = group.busy.count
            group.busy.append(reading.busyMs)
            group.longest = Swift.max(group.longest, reading.longestMs)
            group.pass.append(reading.longestMs)
            // A step without a long pass computed at most what its longest pass lasted.
            group.passCpu.append(long.max { $0.ms < $1.ms }?.cpuMs ?? reading.longestMs)
            group.long = Array((group.long + long.map { BenchPass(step: step, act: act, pass: $0) }).sorted { $0.pass.ms > $1.pass.ms }.prefix(Self.worstKept))
        }
    }

    private func edit(_ group: String, _ change: (inout Group) -> Void) {
        if groups[group] == nil {
            order.append(group)
        }
        change(&groups[group, default: Group()])
    }

    func entries() -> [BenchEntry] {
        if order.isEmpty {
            return [BenchEntry(name: name, steps: 0, skipped: "no step ran")]
        }
        var bodies = RenderProbe.snapshot()
        for (key, count) in bodiesAtStart {
            bodies[key, default: 0] -= count
        }
        bodies = bodies.filter { $0.value > 0 }
        return order.enumerated().map { index, key in
            let group = groups[key] ?? Group()
            let measured = !group.busy.isEmpty
            return BenchEntry(name: key.isEmpty ? name : "\(name).\(key)", steps: group.busy.count,
                              skipped: measured ? nil : group.skipped ?? "no step ran",
                              busyMs: measured ? BenchStats.of(group.busy) : nil,
                              longestPassMs: measured ? (group.longest * 10).rounded() / 10 : nil,
                              passMs: measured ? BenchStats.of(group.pass) : nil,
                              passCpuMs: measured ? BenchStats.of(group.passCpu) : nil,
                              worst: group.long.isEmpty ? nil : group.long,
                              bodies: index == 0 && RenderProbe.enabled ? bodies : nil,
                              series: group.series.isEmpty ? nil : group.series.mapValues(BenchStats.of),
                              values: index == 0 && !values.isEmpty ? values : nil)
        }
    }
}

@MainActor
public final class BenchRun {
    private let output: URL
    private let only: Set<String>
    private let budget: TimeInterval
    private let began = ContinuousClock.now
    private var report: BenchReport
    private var current: BenchScenario?
    private var isDone = false
    /// Runs once, right before the process ends: the scratch settings go.
    public var atEnd: @MainActor () -> Void = {}

    /// `only`: the scenarios to run, empty for all. `budget`: after it no further scenario starts.
    public init(output: String, only: String?, budget: TimeInterval = 220, info: [String: String] = [:]) {
        self.output = URL(fileURLWithPath: output)
        self.only = Set((only ?? "").split(separator: ",").map { $0.trimmingCharacters(in: .whitespaces) })
        self.budget = budget
        var info = info
        var load = [Double](repeating: 0, count: 3)
        getloadavg(&load, 3)
        info["loadAverage"] = load.map { String(format: "%.2f", $0) }.joined(separator: " ")
        report = BenchReport(partial: true, date: ISO8601DateFormatter().string(from: Date()), info: info, scenarios: [])
        RenderProbe.enabled = true
        PerfContext.run = "bench"
        // A main thread that wedges, or a run that never ends, still leaves what was measured.
        HangWatch.onWedge = { seconds in
            FileHandle.standardError.write(Data("bench: the main thread is wedged (\(Int(seconds)) s); exiting 70\n".utf8))
            exit(70)
        }
        HangWatch.start()
        DispatchQueue.main.asyncAfter(deadline: .now() + budget + 10) { [weak self] in
            MainActor.assumeIsolated { self?.finish(outOfTime: true) }
        }
    }

    public func wants(_ name: String) -> Bool { only.isEmpty || only.contains(name) }

    public func note(_ key: String, _ value: String) {
        report.info[key] = value
    }

    public func run(_ name: String, _ body: @MainActor (BenchScenario) async -> Void) async {
        guard wants(name), !isDone else { return }
        if began.duration(to: .now) > .seconds(budget) {
            report.scenarios.append(BenchEntry(name: name, steps: 0, skipped: "out of time (\(Int(budget)) s)"))
            write()
            return
        }
        let scenario = BenchScenario(name: name)
        current = scenario
        let started = ContinuousClock.now
        await body(scenario)
        // The deadline may have written the report while this one still ran.
        guard !isDone else { return }
        current = nil
        report.scenarios += scenario.entries()
        FileHandle.standardError.write(Data("bench: \(name) done in \(String(format: "%.1f", started.duration(to: .now) / .seconds(1))) s\n".utf8))
        write()
    }

    public func finish(outOfTime: Bool = false) -> Never {
        isDone = true
        if let current {
            report.scenarios += current.entries()
        }
        report.partial = outOfTime
        let isWritten = write()
        atEnd()
        exit(Self.exitCode(isWritten: isWritten, outOfTime: outOfTime))
    }

    /// A run without its report did not succeed (74: EX_IOERR). The writes in between may fail without ending the run.
    nonisolated static func exitCode(isWritten: Bool, outOfTime: Bool) -> Int32 { !isWritten ? 74 : outOfTime ? 3 : 0 }

    @discardableResult
    private func write() -> Bool { Self.write(report, to: output) }

    nonisolated static func write(_ report: BenchReport, to output: URL) -> Bool {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        do {
            try encoder.encode(report).write(to: output, options: .atomic)
            return true
        } catch {
            FileHandle.standardError.write(Data("bench: the report was not written: \(error.localizedDescription)\n".utf8))
            return false
        }
    }

    /// Processor time of this process, all threads, in milliseconds.
    public static func processorMs() -> Double {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        return Double(usage.ru_utime.tv_sec + usage.ru_stime.tv_sec) * 1000 + Double(usage.ru_utime.tv_usec + usage.ru_stime.tv_usec) / 1000
    }

    /// Five steps of one second each in which nothing is done by the bench, with the processor time of each.
    public static func rest(_ scenario: BenchScenario, seconds: Int = 5) async {
        for _ in 0..<seconds {
            let before = processorMs()
            await scenario.step(delay: 1) {}
            scenario.sample("processorMsPerSecond", processorMs() - before)
        }
    }

    public static func views<T: NSView>(_ type: T.Type, in root: NSView?) -> [T] {
        guard let root else { return [] }
        return ((root as? T).map { [$0] } ?? []) + root.subviews.flatMap { views(type, in: $0) }
    }

    /// The largest list of the window scrolled from one end to the other in `steps`. False when nothing can be scrolled.
    public static func scroll(_ scenario: BenchScenario, _ group: String = "", in window: NSWindow, horizontal: Bool = false, steps: Int = 60) async -> Bool {
        func room(_ view: NSScrollView) -> CGFloat {
            guard let document = view.documentView else { return 0 }
            return horizontal ? document.frame.width - view.contentView.bounds.width : document.frame.height - view.contentView.bounds.height
        }
        let scrollable = views(NSScrollView.self, in: window.contentView).filter { room($0) > 40 && !$0.isHiddenOrHasHiddenAncestor }
        guard let view = scrollable.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else { return false }
        let clip = view.contentView
        let start = clip.bounds.origin
        let distance = room(view)
        scenario.sample("scrollPoints", distance, group: group)
        for index in 1...steps {
            await scenario.step(group, delay: 0.016) {
                let at = distance * CGFloat(index) / CGFloat(steps)
                clip.scroll(to: horizontal ? NSPoint(x: at, y: start.y) : NSPoint(x: start.x, y: at))
                view.reflectScrolledClipView(clip)
            }
        }
        clip.scroll(to: start)
        view.reflectScrolledClipView(clip)
        return true
    }
}
