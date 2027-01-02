import AVFoundation
import Carbon.HIToolbox
import Combine
import Foundation
import GenesisKitTestSupport
import SwiftUI
import UserNotifications
import Vision
import XCTest

@testable import GenesisKitBase
@testable import GenesisKit

final class ClickyTests: XCTestCase {
    @MainActor
    func testAUserLibraryNamedLikeTheSoundPackDoesNotCountAsThePack() async throws {
        let parent = FileManager.default.temporaryDirectory.appendingPathComponent("clicky-library-name-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: parent) }
        let folder = parent.appendingPathComponent("GenesisTools sounds", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        try Data(#"{"formatVersion":1,"sets":[]}"#.utf8).write(to: folder.appendingPathComponent("registry.json"))
        let suite = "dev.genesis.clicky.registration.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { defaults.removePersistentDomain(forName: suite) }
        let library = ClickySoundLibrary(defaults: defaults, bundled: nil)
        defer { library.stop() }

        await library.register(folder)
        XCTAssertNil(library.error)
        XCTAssertEqual(library.records.count, 1)
        let ordinary = try XCTUnwrap(library.records.first)
        XCTAssertEqual(ordinary.displayName, "GenesisTools sounds")
        XCTAssertNotNil(UUID(uuidString: ordinary.id))
        XCTAssertNotEqual(ordinary.id, ClickySoundLibrary.downloadedID)
        XCTAssertFalse(library.hasGenesisToolsPack, "a user import's display name must not identify the downloaded pack")

        await library.registerDownloaded(folder)
        XCTAssertNil(library.error)
        XCTAssertTrue(library.hasGenesisToolsPack)
        XCTAssertEqual(library.records.map(\.id), [ordinary.id, ClickySoundLibrary.downloadedID])
        let registeredIDs = library.records.map(\.id)
        await library.registerDownloaded(folder)
        XCTAssertNil(library.error)
        XCTAssertEqual(library.records.map(\.id), registeredIDs, "a second downloaded registration must not add another record")

        let reopened = ClickySoundLibrary(defaults: defaults, bundled: nil)
        defer { reopened.stop() }
        XCTAssertTrue(reopened.hasGenesisToolsPack)
        XCTAssertEqual(reopened.records.map(\.id), registeredIDs)
    }

    @MainActor
    private final class InputMonitorStub: ClickyInputMonitoring {
        var granted = false
        var result: ClickyInputStartResult = .started
        var permissionChecks = 0
        /// Permission dialogs the model asked for (the fixture's presenter), and the last need it passed.
        var permissionDialogs = 0
        var lastNeed: PermissionNeed?
        var starts = 0
        var stops = 0
        var reenables = 0
        var handler: (@MainActor (CGEventType, CGEvent) -> Void)?
        var throughAccessibility = false
        var hasPermission: Bool {
            permissionChecks += 1
            return granted
        }
        var grantPane: PermissionKind? {
            guard hasPermission else { return nil }
            return throughAccessibility ? .accessibility : .inputMonitoring
        }

        func start(handler: @escaping @MainActor (CGEventType, CGEvent) -> Void) -> ClickyInputStartResult {
            starts += 1
            self.handler = handler
            return result
        }
        func reenable() {
            reenables += 1
        }
        func stop() {
            stops += 1
            handler = nil
        }
    }

    @MainActor
    private func monitorFixture(_ monitor: InputMonitorStub, snapshot: Bool = false) -> (
        ClickyModel, UserDefaults, String
    ) {
        let suite = "dev.genesis.clicky.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let appearance = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        return (
            ClickyModel(
                defaults: defaults, previewOnly: snapshot, appearance: appearance,
                inputMonitor: monitor, observeSystemEvents: false,
                presentPermission: { need in
                    monitor.permissionDialogs += 1
                    monitor.lastNeed = need
                }), defaults, suite
        )
    }

    private var calendar: Calendar {
        var value = Calendar(identifier: .gregorian)
        value.timeZone = TimeZone(identifier: "Europe/Prague")!
        return value
    }

    private func date(_ hour: Int, _ minute: Int = 0) -> Date {
        calendar.date(from: DateComponents(year: 2026, month: 10, day: 8, hour: hour, minute: minute))!
    }

    func testLegacyStatisticsGainHistoryWithoutInventingOldEvents() throws {
        let legacy = Data("{\"presses\":250,\"releases\":240,\"sessions\":4,\"startedAt\":700000000}".utf8)
        var statistics = try JSONDecoder().decode(ClickyStatistics.self, from: legacy)
        XCTAssertEqual(statistics.presses, 250)
        XCTAssertNil(statistics.historyStartedAt)
        XCTAssertTrue(statistics.minutes.isEmpty)
        statistics.record(keyCode: 12, release: false, at: date(14, 32), calendar: calendar)
        statistics.record(keyCode: 12, release: true, at: date(14, 32), calendar: calendar)
        XCTAssertEqual(statistics.presses, 251)
        XCTAssertEqual(statistics.releases, 241)
        XCTAssertEqual(statistics.keys, [12: 1])
        XCTAssertEqual(statistics.minutes.count, 1)
        XCTAssertEqual(statistics.minutes.values.first?.presses, 1)
        XCTAssertEqual(statistics.minutes.values.first?.releases, 1)
        XCTAssertEqual(try JSONDecoder().decode(ClickyStatistics.self, from: JSONEncoder().encode(statistics)), statistics)
    }

    func testAnalyticsRetentionPreservesLifetimeCountsAndLongerCoarseHistory() {
        var statistics = ClickyStatistics()
        let start = date(12)
        for day in 0...731 {
            statistics.record(keyCode: 0, release: false,
                at: calendar.date(byAdding: .day, value: day, to: start)!, calendar: calendar)
        }
        XCTAssertEqual(statistics.presses, 732)
        XCTAssertEqual(statistics.keys[0], 732)
        XCTAssertLessThanOrEqual(statistics.minutes.count, 32)
        XCTAssertLessThanOrEqual(statistics.hours.count, 368)
        XCTAssertLessThanOrEqual(statistics.days.count, 731)
        XCTAssertGreaterThan(statistics.days.count, statistics.hours.count)
        XCTAssertGreaterThan(statistics.hours.count, statistics.minutes.count)
    }

    /// F-keys and fn start shortcuts and dictation (Wispr Flow holds fn): silent by default, letters are not.
    func testFunctionKeysAreSilentByDefault() throws {
        let old = try JSONDecoder().decode(ClickyPreferences.self, from: Data(#"{"volume":0.5}"#.utf8))
        XCTAssertTrue(old.ignoreFunctionKeys, "preferences saved before the setting take the new default")
        for code: UInt16 in [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 90, 63, 179] {
            XCTAssertTrue(ClickyEventPolicy.isFunctionKey(code), "key code \(code)")
        }
        for code: UInt16 in [0, 1, 36, 49, 51, 53, 56, 55, 59, 123] {
            XCTAssertFalse(ClickyEventPolicy.isFunctionKey(code), "key code \(code) is typing or a modifier")
        }
    }

    @MainActor
    func testFunctionKeyFilterAppliesToMonitorEvents() throws {
        try XCTSkipIf(IsSecureEventInputEnabled(), "a locked screen or a password field keeps every key from Clicky")
        let monitor = InputMonitorStub()
        monitor.granted = true
        let (model, defaults, suite) = monitorFixture(monitor)
        defer { model.shutdown(); disposeIntegrationDefaults(defaults, suite: suite) }
        model.preferences.volume = 0
        model.preferences.releaseSounds = true
        model.activate()
        let down = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 122, keyDown: true))
        let up = try XCTUnwrap(CGEvent(keyboardEventSource: nil, virtualKey: 122, keyDown: false))
        let initialPulse = model.pulse
        monitor.handler?(.keyDown, down)
        monitor.handler?(.keyUp, up)
        XCTAssertEqual(model.statistics.presses, 0)
        XCTAssertEqual(model.statistics.releases, 0)
        XCTAssertEqual(model.pulse, initialPulse)
        model.preferences.ignoreFunctionKeys = false
        monitor.handler?(.keyDown, down)
        monitor.handler?(.keyUp, up)
        XCTAssertEqual(model.statistics.presses, 1)
        XCTAssertEqual(model.statistics.releases, 1)
        XCTAssertGreaterThan(model.pulse, initialPulse)
    }

    func testPitchRangeDefaultsToFourPercentAndIsClampedWhenRead() throws {
        let old = try JSONDecoder().decode(ClickyPreferences.self, from: Data(#"{"randomizedPitch":true}"#.utf8))
        XCTAssertEqual(old.pitchRange, 0.04)
        let wild = try JSONDecoder().decode(ClickyPreferences.self, from: Data(#"{"pitchRange":5}"#.utf8))
        XCTAssertEqual(wild.pitchRange, ClickyPreferences.pitchRangeLimits.upperBound)
        var changed = old
        changed.pitchRange = 0.1
        let encoded = try JSONEncoder().encode(changed)
        XCTAssertEqual(try JSONDecoder().decode(ClickyPreferences.self, from: encoded).pitchRange, 0.1)
    }

    func testPauseAfterDefaultsToThirtySecondsAndIsClamped() throws {
        let old = try JSONDecoder().decode(ClickyPreferences.self, from: Data(#"{"volume":0.5}"#.utf8))
        XCTAssertEqual(old.pauseAfterSeconds, 30)
        var wild = try JSONDecoder().decode(ClickyPreferences.self, from: Data(#"{"pauseAfterSeconds":99999}"#.utf8))
        wild.normalize()
        XCTAssertEqual(wild.pauseAfterSeconds, 600)
    }

    func testPhysicalKeyChartIncludesFunctionKeysAndKeepsPositionsDistinct() {
        let keys = ClickyKeyLayout.rows.flatMap { $0 }
        XCTAssertEqual(Set(keys.map(\.code)).count, keys.count)
        XCTAssertEqual(ClickyKeyLayout.label(53), "Esc")
        XCTAssertEqual(ClickyKeyLayout.label(122), "F1")
        XCTAssertEqual(ClickyKeyLayout.label(111), "F12")
        XCTAssertNotEqual(ClickyKeyLayout.label(55), ClickyKeyLayout.label(54))
    }

    func testChartDragUsesAnAnchoredOriginAndClampsToHistory() {
        let epoch = Date(timeIntervalSince1970: 0)
        let domain = epoch...epoch.addingTimeInterval(3600)
        let origin = epoch.addingTimeInterval(1200)
        XCTAssertEqual(NativeChartSampling.pannedPosition(origin: origin, translation: 150, width: 300,
            window: 600, domain: domain).timeIntervalSince1970, 900)
        XCTAssertEqual(NativeChartSampling.pannedPosition(origin: origin, translation: -10000, width: 300,
            window: 600, domain: domain).timeIntervalSince1970, 3000)
        XCTAssertEqual(NativeChartSampling.pannedPosition(origin: origin, translation: 10000, width: 300,
            window: 600, domain: domain).timeIntervalSince1970, 0)
    }

    @MainActor
    private final class ChartInput: ObservableObject {
        @Published var points: [NativeTimePoint]
        @Published var end: Date
        init(points: [NativeTimePoint], end: Date) {
            self.points = points
            self.end = end
        }
    }

    private struct ChartHost: View {
        @ObservedObject var input: ChartInput
        var body: some View {
            NativeTimeSeriesChart(points: input.points, interval: 3600, initialWindow: 86400, end: input.end)
                .frame(width: 640, height: 320).environment(\.colorScheme, .dark)
        }
    }

    @MainActor
    func testChartMovesIntoAnEarlierPeriodWhenItsDatesChange() throws {
        func period(_ start: Date) -> [NativeTimePoint] {
            (0..<72).map { NativeTimePoint(date: start.addingTimeInterval(Double($0) * 3600), value: Double($0 % 7 + 1)) }
        }
        let later = try XCTUnwrap(ISO8601DateFormatter().date(from: "2025-03-10T00:00:00Z"))
        let earlier = try XCTUnwrap(ISO8601DateFormatter().date(from: "2023-06-10T00:00:00Z"))
        let input = ChartInput(points: period(later), end: later.addingTimeInterval(72 * 3600))
        let host = NSHostingView(rootView: ChartHost(input: input))
        host.frame = NSRect(x: 0, y: 0, width: 640, height: 320)
        host.layoutSubtreeIfNeeded()
        func footer() throws -> String {
            host.layoutSubtreeIfNeeded()
            let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
            host.cacheDisplay(in: host.bounds, to: bitmap)
            let request = VNRecognizeTextRequest()
            request.recognitionLevel = .accurate
            request.usesLanguageCorrection = false
            try recognizeText(in: try XCTUnwrap(bitmap.cgImage), with: request)
            return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
        }
        XCTAssertTrue(try footer().contains("2025"), "the chart opens on its own period")
        // Custom dates moved to an earlier period: the scroll position from 2025 must not survive.
        input.points = period(earlier)
        input.end = earlier.addingTimeInterval(72 * 3600)
        let seen = try footer()
        XCTAssertTrue(seen.contains("2023"), "read: \(seen)")
        XCTAssertFalse(seen.contains("2025"), "read: \(seen)")
    }

    func testChartReadoutKeepsFractionalValues() {
        let english = Locale(identifier: "en_US")
        XCTAssertEqual(NativeChartSampling.valueText(0.8, locale: english), "0.8", "four characters are 0.8 words, not 0")
        XCTAssertEqual(NativeChartSampling.valueText(12.26, locale: english), "12.3")
        XCTAssertEqual(NativeChartSampling.valueText(1234, locale: english), "1,234", "a whole count has no decimal")
    }

    func testCoarsenedBinsStayOnTheIntervalGridWhateverTheFirstPoint() {
        // 100000 s of one-minute samples coarsen to two-minute bins; the first sample sits at 00:01, off that grid.
        let points = [60.0, 120, 180].map { NativeTimePoint(date: Date(timeIntervalSince1970: $0), value: 1) }
        let whole = NativeChartSampling.bins(points: points, start: Date(timeIntervalSince1970: 0),
            end: Date(timeIntervalSince1970: 100_000), step: 60)
        XCTAssertEqual(whole.prefix(2).map(\.date.timeIntervalSince1970), [0, 120])
        XCTAssertEqual(whole.prefix(2).map(\.value), [1, 2], "00:02 belongs to the 00:02 bin, not to 00:01's")
        // Panned past the first sample: the same bin keeps the same time and count.
        let panned = NativeChartSampling.bins(points: points, start: Date(timeIntervalSince1970: 130),
            end: Date(timeIntervalSince1970: 100_130), step: 60)
        XCTAssertEqual(panned.first?.date.timeIntervalSince1970, 120)
        XCTAssertEqual(panned.first?.value, 2)
    }

    func testChartBinningBoundsWorkWithoutLosingCounts() {
        let points = (0..<10000).map { NativeTimePoint(date: Date(timeIntervalSince1970: Double($0) * 60), value: 1) }
        let bins = NativeChartSampling.bins(points: points, start: Date(timeIntervalSince1970: 0),
            end: Date(timeIntervalSince1970: 600000), step: 60)
        XCTAssertLessThanOrEqual(bins.count, 1201)
        XCTAssertEqual(bins.reduce(0) { $0 + $1.value }, 10000)
        let narrow = NativeChartSampling.bins(points: points, start: Date(timeIntervalSince1970: 300000),
            end: Date(timeIntervalSince1970: 300600), step: 60)
        XCTAssertEqual(narrow.count, 10)
        XCTAssertEqual(narrow.reduce(0) { $0 + $1.value }, 10)
    }

    func testExampleStatisticsHaveConsistentTotalsAndRecentDataWithoutStorage() {
        let example = ClickyStatistics.example(now: date(23, 30), calendar: calendar)
        XCTAssertEqual(example.keys.values.reduce(0, +), example.presses)
        XCTAssertEqual(example.days.values.reduce(0) { $0 + $1.presses }, example.presses)
        let recentHours = example.hours.filter { $0.key >= example.minutes.keys.min()! / 60 }
        XCTAssertEqual(example.minutes.values.reduce(0) { $0 + $1.presses }, recentHours.values.reduce(0) { $0 + $1.presses })
        XCTAssertGreaterThan(example.days.count, 700, "the sample fills the long ranges")
        XCTAssertGreaterThan(example.performanceHours.count, 5000)
        let recent = Int(date(23).timeIntervalSince1970 / 60)
        XCTAssertGreaterThan(example.minutes.filter { $0.key >= recent }.values.reduce(0) { $0 + $1.presses }, 0)
    }

    func testCivilTimeHeatmapAndDailyChartHandleRepeatedDSTHour() {
        let parser = ISO8601DateFormatter()
        var statistics = ClickyStatistics()
        statistics.record(keyCode: 0, release: false, at: parser.date(from: "2026-10-25T00:15:00Z")!, calendar: calendar)
        statistics.record(keyCode: 0, release: false, at: parser.date(from: "2026-10-25T01:15:00Z")!, calendar: calendar)
        XCTAssertEqual(statistics.hours.count, 2)
        XCTAssertEqual(statistics.days.count, 1)
        let heat = statistics.weekdayHeatmap(calendar: calendar)
        XCTAssertEqual(heat.first { $0.row == 6 && $0.column == 2 }?.value, 2)
        let start = calendar.startOfDay(for: parser.date(from: "2026-10-25T00:15:00Z")!)
        let end = calendar.date(byAdding: .day, value: 2, to: start)!
        let bins = NativeChartSampling.bins(points: statistics.timeline(.day), start: start, end: end,
            step: 86400, calendar: calendar)
        XCTAssertEqual(bins.count, 2)
        XCTAssertEqual(bins[1].date.timeIntervalSince(bins[0].date), 25 * 3600)
        XCTAssertEqual(bins.reduce(0) { $0 + $1.value }, 2)
    }

    @MainActor
    func testAnalyticsPublisherCoalescesInputWithoutCopyingEachEventSnapshot() {
        let store = ClickyAnalyticsStore()
        var reads = 0
        var statistics = ClickyStatistics()
        for _ in 0..<100 {
            statistics.record(keyCode: 1, release: false, at: date(13), calendar: calendar)
            store.stage { reads += 1; return statistics }
        }
        XCTAssertEqual(reads, 0, "The input callback must not build a chart snapshot for every key")
        store.flush(statistics)
        XCTAssertEqual(store.snapshot.presses, 100)
        XCTAssertEqual(store.snapshot.keys[1], 100)
    }

    @MainActor
    func testAnalyticsPublishOnlyWhileADashboardIsOpen() {
        let store = ClickyAnalyticsStore()
        var statistics = ClickyStatistics()
        statistics.record(keyCode: 2, release: false, at: date(13), calendar: calendar)
        store.stage { statistics }
        XCTAssertEqual(store.revision, 0, "No dashboard is open, so nothing shares the statistics' storage")
        store.attach()
        XCTAssertEqual(store.revision, 1)
        XCTAssertEqual(store.snapshot.keys[2], 1, "The first viewer gets the latest staged statistics at once")
        store.detach()
        statistics.record(keyCode: 2, release: false, at: date(13), calendar: calendar)
        store.stage { statistics }
        XCTAssertEqual(store.revision, 1)
    }

    func testQuietHoursCrossMidnightAndEndIsExclusive() {
        var preferences = ClickyPreferences()
        preferences.quietHours = true
        XCTAssertFalse(preferences.isQuiet(at: date(21, 59), calendar: calendar))
        XCTAssertTrue(preferences.isQuiet(at: date(22), calendar: calendar))
        XCTAssertTrue(preferences.isQuiet(at: date(0), calendar: calendar))
        XCTAssertTrue(preferences.isQuiet(at: date(7, 59), calendar: calendar))
        XCTAssertFalse(preferences.isQuiet(at: date(8), calendar: calendar))
    }

    func testDaytimeAndDisabledQuietHours() {
        var preferences = ClickyPreferences()
        preferences.quietHours = true
        preferences.quietStart = 9 * 60
        preferences.quietEnd = 17 * 60
        XCTAssertFalse(preferences.isQuiet(at: date(8, 59), calendar: calendar))
        XCTAssertTrue(preferences.isQuiet(at: date(9), calendar: calendar))
        XCTAssertFalse(preferences.isQuiet(at: date(17), calendar: calendar))
        preferences.quietEnd = preferences.quietStart
        XCTAssertFalse(preferences.isQuiet(at: date(9), calendar: calendar))
        XCTAssertNil(preferences.nextQuietBoundary(after: date(9), calendar: calendar))
        preferences.quietEnd = 17 * 60
        preferences.quietHours = false
        XCTAssertFalse(preferences.isQuiet(at: date(10), calendar: calendar))
    }

    func testBoundarySchedulesAtActualNextChange() {
        var preferences = ClickyPreferences()
        preferences.quietHours = true
        XCTAssertEqual(preferences.nextQuietBoundary(after: date(21), calendar: calendar), date(22))
        XCTAssertEqual(preferences.nextQuietBoundary(after: date(7), calendar: calendar), date(8))
        let next = preferences.nextQuietBoundary(after: date(23), calendar: calendar)!
        XCTAssertEqual(calendar.component(.day, from: next), 9)
        XCTAssertEqual(calendar.component(.hour, from: next), 8)
    }

    func testEveryMuteGateSuppressesAndNormalInputPasses() {
        func accepts(
            enabled: Bool = true, secure: Bool = false, sleeping: Bool = false,
            quiet: Bool = false, excluded: Bool = false, repeated: Bool = false,
            repeats: Bool = false
        ) -> Bool {
            ClickyEventPolicy.accepts(
                enabled: enabled, secureInput: secure, sleeping: sleeping,
                quiet: quiet, excluded: excluded, repeated: repeated, repeatSounds: repeats)
        }
        XCTAssertTrue(accepts())
        XCTAssertFalse(accepts(enabled: false))
        XCTAssertFalse(accepts(secure: true))
        XCTAssertFalse(accepts(sleeping: true))
        XCTAssertFalse(accepts(quiet: true))
        XCTAssertFalse(accepts(excluded: true))
        XCTAssertFalse(accepts(repeated: true))
        XCTAssertTrue(accepts(repeated: true, repeats: true))
        XCTAssertFalse(accepts(secure: true, repeated: true, repeats: true))
    }

    func testPhysicalKeyboardPanningAndUnknownKeys() {
        XCTAssertLessThan(ClickyEventPolicy.pan(keyCode: 0), 0)
        XCTAssertGreaterThan(ClickyEventPolicy.pan(keyCode: 37), 0)
        XCTAssertEqual(ClickyEventPolicy.pan(keyCode: 49), 0)
        XCTAssertEqual(ClickyEventPolicy.pan(keyCode: UInt16.max), 0)
    }

    func testOriginalSoundsAreDeterministicDistinctFiniteAndBounded() {
        var signatures: Set<[Float]> = []
        for profile in ClickySwitch.allCases {
            let down = ClickySynthesis.samples(profile: profile, release: false, variant: 1)
            let up = ClickySynthesis.samples(profile: profile, release: true, variant: 1)
            XCTAssertEqual(down, ClickySynthesis.samples(profile: profile, release: false, variant: 1))
            XCTAssertNotEqual(down, up)
            XCTAssertNotEqual(down, ClickySynthesis.samples(profile: profile, release: false, variant: 2))
            XCTAssertTrue(down.allSatisfy { $0.isFinite && abs($0) <= 1 })
            XCTAssertTrue(up.allSatisfy { $0.isFinite && abs($0) <= 1 })
            XCTAssertGreaterThan(down.map(abs).max() ?? 0, 0.05)
            XCTAssertLessThan(abs(down.last ?? 1), 0.03)
            signatures.insert(Array(down.prefix(100)))
        }
        XCTAssertEqual(signatures.count, 7)
    }

    func testBuiltInVariantsKeepTheSameTonalPitch() {
        let profile = ClickySwitch.basalt
        func tonalSignal(_ variant: Int) -> [Double] {
            let samples = ClickySynthesis.samples(profile: profile, release: false, variant: variant)
            var state = UInt64(variant + 1) &* 7919 &+ UInt64(ClickySwitch.allCases.firstIndex(of: profile)! + 1) * 104729
            var lowNoise = 0.0
            return samples.prefix(1_000).enumerated().map { frame, sample in
                state = state &* 6_364_136_223_846_793_005 &+ 1_442_695_040_888_963_407
                let noise = Double(state >> 33) / Double(UInt32.max >> 1) * 2 - 1
                lowNoise = lowNoise * 0.68 + noise * 0.32
                let t = Double(frame) / ClickySynthesis.sampleRate
                let attack = min(1, t / 0.0007)
                let texture = lowNoise * exp(-t / (profile.decay * 0.5))
                let click = noise * exp(-t / 0.0017)
                return atanh(Double(sample) / 0.65) - (texture * 0.52 + click * 0.23) * attack
            }
        }
        let center = tonalSignal(1)
        for variant in [0, 2] {
            for (actual, expected) in zip(tonalSignal(variant), center) {
                XCTAssertEqual(actual, expected, accuracy: 0.000001)
            }
        }
    }

    /// The sounds are computed at the output's own rate: same length in time, and on a 44.1 kHz output the same power as
    /// the 48 kHz sound the mixer used to resample (the old path, built here by hand), with no resampler on the way.
    @MainActor
    func testSoundsRenderAtTheOutputRateAndMatchTheResampledSound() throws {
        for rate in [24_000.0, 44_100.0] {
            let down = ClickySynthesis.samples(profile: .basalt, release: false, variant: 1, sampleRate: rate)
            XCTAssertEqual(down.count, Int(rate * 0.11))
            XCTAssertTrue(down.allSatisfy { $0.isFinite && abs($0) <= 1 })
        }
        let rate = 44_100.0
        let output = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: rate, channels: 2))
        func power(_ engine: AVAudioEngine) throws -> Double {
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: output, frameCapacity: 8192))
            XCTAssertEqual(try engine.renderOffline(8192, to: buffer), .success)
            let left = UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength))
            return left.prefix(Int(rate * 0.11)).reduce(0) { $0 + Double($1 * $1) }
        }
        let engine = AVAudioEngine()
        try engine.enableManualRenderingMode(.offline, format: output, maximumFrameCount: 8192)
        let audio = ClickyAudio(engine: engine)
        defer { audio.stop() }
        var preferences = ClickyPreferences()
        preferences.volume = 1
        preferences.randomizedPitch = false
        preferences.spatialAudio = false
        try audio.play(profile: .basalt, release: false, preferences: preferences, pan: 0)
        let native = try power(engine)

        let old = AVAudioEngine()
        try old.enableManualRenderingMode(.offline, format: output, maximumFrameCount: 8192)
        let source = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: ClickySynthesis.sampleRate, channels: 1))
        let player = AVAudioPlayerNode()
        let varispeed = AVAudioUnitVarispeed()
        old.attach(player)
        old.attach(varispeed)
        old.connect(player, to: varispeed, format: source)
        old.connect(varispeed, to: old.mainMixerNode, format: source)
        try old.start()
        let samples = ClickySynthesis.samples(profile: .basalt, release: false, variant: 1)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(samples.count)))
        buffer.frameLength = buffer.frameCapacity
        samples.withUnsafeBufferPointer { buffer.floatChannelData![0].update(from: $0.baseAddress!, count: samples.count) }
        player.scheduleBuffer(buffer)
        player.play()
        let resampled = try power(old)
        old.stop()
        XCTAssertGreaterThan(native, 0)
        XCTAssertEqual(native, resampled, accuracy: resampled * 0.03)
    }

    @MainActor
    func testRenderedAudioActuallyPansAndRespectsVolume() throws {
        func render(pan: Float, volume: Double, spatial: Bool = true) throws -> (Double, Double) {
            let engine = AVAudioEngine()
            let format = AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)!
            try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 8192)
            let audio = ClickyAudio(engine: engine)
            defer { audio.stop() }
            var preferences = ClickyPreferences()
            preferences.volume = volume
            preferences.randomizedPitch = false
            preferences.spatialAudio = spatial
            try audio.play(profile: .basalt, release: false, preferences: preferences, pan: pan)
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 8192)!
            let status = try engine.renderOffline(8192, to: buffer)
            XCTAssertEqual(status, .success)
            let left = UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength))
            let right = UnsafeBufferPointer(start: buffer.floatChannelData![1], count: Int(buffer.frameLength))
            return (left.reduce(0) { $0 + Double($1 * $1) }, right.reduce(0) { $0 + Double($1 * $1) })
        }
        let left = try render(pan: -0.75, volume: 1)
        let right = try render(pan: 0.75, volume: 1)
        let quiet = try render(pan: -0.75, volume: 0.25)
        let centered = try render(pan: -0.75, volume: 1, spatial: false)
        XCTAssertGreaterThan(left.0, left.1 * 3)
        XCTAssertGreaterThan(right.1, right.0 * 3)
        XCTAssertGreaterThan(left.0, quiet.0 * 10)
        XCTAssertGreaterThan(centered.0, 0)
        XCTAssertEqual(centered.0, centered.1, accuracy: 0.00001)
    }

    func testPhysicalTransitionsRejectUnmatchedAndDuplicateEvents() {
        var input = ClickyInputState()
        XCTAssertNil(input.transition(keyCode: 56, release: true, repeated: false, repeatSounds: true))
        XCTAssertEqual(
            input.transition(keyCode: 56, release: false, repeated: false, repeatSounds: true),
            ClickyKeyTransition(release: false, countsPress: true))
        XCTAssertNil(input.transition(keyCode: 56, release: false, repeated: false, repeatSounds: true))
        XCTAssertNotNil(input.transition(keyCode: 60, release: false, repeated: false, repeatSounds: true))
        XCTAssertNotNil(input.transition(keyCode: 56, release: true, repeated: false, repeatSounds: true))
        XCTAssertNotNil(input.transition(keyCode: 60, release: true, repeated: false, repeatSounds: true))
        XCTAssertNil(input.transition(keyCode: 60, release: true, repeated: false, repeatSounds: true))
    }

    func testSuppressedRepeatsPreserveThePhysicalReleaseAndDoNotInflateCounts() {
        var input = ClickyInputState()
        XCTAssertNil(input.transition(keyCode: 0, release: false, repeated: true, repeatSounds: true))
        XCTAssertNotNil(input.transition(keyCode: 0, release: false, repeated: false, repeatSounds: false))
        XCTAssertNil(input.transition(keyCode: 0, release: false, repeated: true, repeatSounds: false))
        XCTAssertEqual(
            input.transition(keyCode: 0, release: false, repeated: true, repeatSounds: true),
            ClickyKeyTransition(release: false, countsPress: false))
        XCTAssertEqual(
            input.transition(keyCode: 0, release: true, repeated: false, repeatSounds: false),
            ClickyKeyTransition(release: true, countsPress: false))
    }

    func testClearingAtAMuteBoundaryDiscardsOldReleasesAndRepeats() {
        var input = ClickyInputState()
        XCTAssertNotNil(input.transition(keyCode: 0, release: false, repeated: false, repeatSounds: true))
        input.clear()
        XCTAssertNil(input.transition(keyCode: 0, release: true, repeated: false, repeatSounds: true))
        XCTAssertNil(input.transition(keyCode: 0, release: false, repeated: true, repeatSounds: true))
        XCTAssertNotNil(input.transition(keyCode: 0, release: false, repeated: false, repeatSounds: true))
    }

    func testQuietHourClockUsesWallTimeAcrossDaylightSavingChanges() {
        for components in [
            DateComponents(year: 2026, month: 3, day: 29, hour: 12),
            DateComponents(year: 2026, month: 10, day: 25, hour: 12),
        ] {
            let day = calendar.date(from: components)!
            let clock = ClickyPreferences.clockTime(minute: 22 * 60 + 15, on: day, calendar: calendar)
            XCTAssertEqual(calendar.component(.hour, from: clock), 22)
            XCTAssertEqual(calendar.component(.minute, from: clock), 15)
        }
    }

    @MainActor
    func testUnreadablePreferencesDoNotEraseValidTypingHistory() throws {
        let suite = "dev.genesis.clicky.persistence.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        var saved = ClickyStatistics()
        saved.record(keyCode: 0, release: false, at: date(12))
        defaults.set(Data("{invalid preferences".utf8), forKey: "clicky.preferences.v1")
        defaults.set(try JSONEncoder().encode(saved), forKey: "clicky.statistics.v1")
        let monitor = InputMonitorStub()
        monitor.granted = true
        let model = ClickyModel(defaults: defaults, inputMonitor: monitor, observeSystemEvents: false)
        defer { model.shutdown() }
        XCTAssertEqual(model.statistics, saved)
        model.activate()
        model.deactivate()
        let restored = try JSONDecoder().decode(ClickyStatistics.self,
            from: XCTUnwrap(defaults.data(forKey: "clicky.statistics.v1")))
        XCTAssertEqual(restored.presses, saved.presses)
        XCTAssertEqual(restored.minutes, saved.minutes)
        XCTAssertEqual(restored.keys, saved.keys)
        XCTAssertEqual(restored.sessions, 1)
    }

    @MainActor
    func testUndecodablePreferencesAreKeptBeforeTheFirstSaveReplacesThem() throws {
        let suite = "dev.genesis.clicky.persistence.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let stored = Data("{\"releaseSounds\": false, \"notifications\": tru".utf8)
        defaults.set(stored, forKey: "clicky.preferences.v1")
        let model = ClickyModel(defaults: defaults, previewOnly: true, observeSystemEvents: false)
        defer { model.shutdown() }
        model.preferences.releaseSounds.toggle()
        let recovery = defaults.dictionaryRepresentation().keys.filter {
            $0.hasPrefix("clicky.preferences.v1.undecodable.")
        }
        XCTAssertEqual(recovery.count, 1)
        XCTAssertEqual(defaults.data(forKey: try XCTUnwrap(recovery.first)), stored)
        XCTAssertNotEqual(defaults.data(forKey: "clicky.preferences.v1"), stored)
    }

    @MainActor
    func testUndecodableLibraryListIsKeptBeforeAnAddedFolderReplacesIt() throws {
        let suite = "dev.genesis.clicky.persistence.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let stored = Data("[{\"id\": \"work\", \"displayName\": \"Work sou".utf8)
        defaults.set(stored, forKey: "clicky.libraries.v1")
        let library = ClickySoundLibrary(defaults: defaults, bundled: nil)
        defer { library.stop() }
        XCTAssertTrue(library.records.isEmpty)
        let recovery = defaults.dictionaryRepresentation().keys.filter { $0.hasPrefix("clicky.libraries.v1.undecodable.") }
        XCTAssertEqual(recovery.count, 1)
        XCTAssertEqual(defaults.data(forKey: try XCTUnwrap(recovery.first)), stored)

        disposeIntegrationDefaults(defaults, suite: suite)
        let reopened = ClickySoundLibrary(defaults: defaults, bundled: nil)
        defer { reopened.stop() }
        XCTAssertTrue(defaults.dictionaryRepresentation().keys.allSatisfy { !$0.contains(".undecodable.") })
    }

    @MainActor
    func testDecodablePreferencesLeaveNoRecoveryCopy() throws {
        let suite = "dev.genesis.clicky.persistence.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        var saved = ClickyPreferences()
        saved.releaseSounds = false
        defaults.set(try JSONEncoder().encode(saved), forKey: "clicky.preferences.v1")
        let model = ClickyModel(defaults: defaults, previewOnly: true, observeSystemEvents: false)
        defer { model.shutdown() }
        XCTAssertFalse(model.preferences.releaseSounds)
        model.preferences.releaseSounds.toggle()
        XCTAssertTrue(defaults.dictionaryRepresentation().keys.allSatisfy { !$0.contains(".undecodable.") })
    }

    @MainActor
    func testUnreadableHistoryIsNeverOverwrittenByActivationOrShutdown() throws {
        let suite = "dev.genesis.clicky.persistence.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let original = Data("{\"presses\":12000,\"minutes\":\"unreadable\"}".utf8)
        defaults.set(original, forKey: "clicky.statistics.v1")
        let monitor = InputMonitorStub()
        monitor.granted = true
        let model = ClickyModel(defaults: defaults, inputMonitor: monitor, observeSystemEvents: false)
        XCTAssertNotNil(model.statisticsLoadError)
        model.activate()
        XCTAssertTrue(model.enabled, "Sound feedback remains available while statistics are protected")
        XCTAssertEqual(model.statistics.sessions, 0)
        model.deactivate()
        model.shutdown()
        XCTAssertEqual(defaults.data(forKey: "clicky.statistics.v1"), original)
        model.dismissError()
        XCTAssertNotNil(model.statisticsLoadError, "The recovery warning survives transient-error dismissal")
        model.resetStatistics()
        XCTAssertNil(model.statisticsLoadError)
        let backups = defaults.dictionaryRepresentation().filter { $0.key.hasPrefix("clicky.statistics.recovery.") }
        XCTAssertEqual(backups.count, 1)
        XCTAssertEqual(backups.values.first as? Data, original)
        model.activate()
        model.deactivate()
        let fresh = try JSONDecoder().decode(ClickyStatistics.self,
            from: XCTUnwrap(defaults.data(forKey: "clicky.statistics.v1")))
        XCTAssertEqual(fresh.sessions, 1, "Explicit reset restores normal collection")
        XCTAssertEqual(fresh.presses, 0)
    }

    @MainActor
    func testRepeatedResetsKeepOnlyTheNewestRecoveryCopies() throws {
        let suite = "dev.genesis.clicky.persistence.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let prefix = "clicky.statistics.recovery."
        defaults.set(Data("from an older build".utf8), forKey: prefix + UUID().uuidString)
        for round in 1...5 {
            defaults.set(Data("unreadable \(round)".utf8), forKey: "clicky.statistics.v1")
            let model = ClickyModel(defaults: defaults, previewOnly: true, observeSystemEvents: false)
            XCTAssertNotNil(model.statisticsLoadError, "round \(round)")
            model.resetStatistics()
            model.shutdown()
        }
        let copies = defaults.dictionaryRepresentation().filter { $0.key.hasPrefix(prefix) }
        let kept = copies.compactMap { $0.value as? Data }.map { String(decoding: $0, as: UTF8.self) }.sorted()
        XCTAssertEqual(kept, ["unreadable 3", "unreadable 4", "unreadable 5"])
    }

    @MainActor
    func testHistoryRetryReopensRestoredDataWithoutResettingOrWritingIt() throws {
        let suite = "dev.genesis.clicky.persistence.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let original = Data("unreadable".utf8)
        defaults.set(original, forKey: "clicky.statistics.v1")
        let model = ClickyModel(defaults: defaults, previewOnly: true, observeSystemEvents: false)
        defer { model.shutdown() }
        model.retryStatisticsLoad()
        XCTAssertNotNil(model.statisticsLoadError)
        XCTAssertEqual(defaults.data(forKey: "clicky.statistics.v1"), original)
        var restored = ClickyStatistics()
        restored.record(keyCode: 0, release: false, at: date(12))
        let data = try JSONEncoder().encode(restored)
        defaults.set(data, forKey: "clicky.statistics.v1")
        model.retryStatisticsLoad()
        XCTAssertNil(model.statisticsLoadError)
        XCTAssertEqual(model.statistics, restored)
        XCTAssertEqual(model.analytics.snapshot, restored)
        XCTAssertEqual(defaults.data(forKey: "clicky.statistics.v1"), data)
        XCTAssertTrue(defaults.dictionaryRepresentation().keys.filter {
            $0.hasPrefix("clicky.statistics.recovery.")
        }.isEmpty)
    }

    @MainActor
    func testInteractiveActivationUsesExistingGrantAndDisablesTheMonitor() {
        let monitor = InputMonitorStub()
        monitor.granted = true
        let (model, defaults, suite) = monitorFixture(monitor)
        defer {
            model.shutdown()
            disposeIntegrationDefaults(defaults, suite: suite)
        }
        XCTAssertFalse(model.enabled)
        model.activate()
        XCTAssertTrue(model.enabled)
        XCTAssertNil(model.error)
        XCTAssertEqual(model.status, "Listening for key presses")
        XCTAssertEqual(monitor.permissionDialogs, 0)
        XCTAssertEqual(monitor.starts, 1)
        XCTAssertEqual(model.statistics.sessions, 1)
        model.activate()
        XCTAssertEqual(monitor.starts, 1)
        model.deactivate()
        XCTAssertFalse(model.enabled)
        XCTAssertEqual(monitor.stops, 1)
        XCTAssertEqual(model.status, "Clicky is off")
    }

    @MainActor
    func testDeniedActivationDoesNotStartAndCanRecoverAfterPermissionIsGranted() {
        let monitor = InputMonitorStub()
        let (model, defaults, suite) = monitorFixture(monitor)
        defer {
            model.shutdown()
            disposeIntegrationDefaults(defaults, suite: suite)
        }
        model.activate()
        XCTAssertFalse(model.enabled)
        XCTAssertEqual(monitor.permissionDialogs, 1, "the permission dialog asks; Clicky shows no second macOS prompt")
        XCTAssertEqual(monitor.lastNeed?.kind, .inputMonitoring)
        XCTAssertEqual(monitor.starts, 0)
        XCTAssertEqual(model.statistics.sessions, 0)
        XCTAssertEqual(model.status, "Input Monitoring permission needed")
        XCTAssertTrue(model.error?.contains(model.applicationName) == true)
        // The dialog sees the grant arrive and retries the activation that needed it.
        monitor.granted = true
        monitor.lastNeed?.onGranted?()
        XCTAssertTrue(model.enabled)
        XCTAssertNil(model.error)
        XCTAssertEqual(monitor.permissionDialogs, 1)
        XCTAssertEqual(monitor.starts, 1)
    }

    @MainActor
    func testReviewingTheInputPermissionNeverTurnsClickyOn() {
        let monitor = InputMonitorStub()
        let (model, defaults, suite) = monitorFixture(monitor)
        defer {
            model.shutdown()
            disposeIntegrationDefaults(defaults, suite: suite)
        }
        // "Allow Input Monitoring…" in the privacy note, with Clicky off.
        model.openInputSettings()
        XCTAssertEqual(monitor.permissionDialogs, 1)
        XCTAssertEqual(monitor.lastNeed?.kind, .inputMonitoring)
        monitor.granted = true
        monitor.lastNeed?.onGranted?()
        XCTAssertFalse(model.enabled, "the grant alone does not start key feedback; enabling it is the user's choice")
        XCTAssertEqual(monitor.starts, 0)
    }

    @MainActor
    func testTheGrantNamesThePaneThatListsIt() {
        let monitor = InputMonitorStub()
        let (model, defaults, suite) = monitorFixture(monitor)
        defer {
            model.shutdown()
            disposeIntegrationDefaults(defaults, suite: suite)
        }
        XCTAssertNil(model.inputPermissionPane)
        XCTAssertEqual(ClickyModel.inputPermissionTitle(nil), "Input Monitoring is required")
        monitor.granted = true
        XCTAssertEqual(model.inputPermissionPane, .inputMonitoring)
        XCTAssertEqual(ClickyModel.inputPermissionTitle(.inputMonitoring), "Input Monitoring is allowed")
        // Accessibility lets the tap read keys with no Input Monitoring row, so the note points there.
        monitor.throughAccessibility = true
        XCTAssertEqual(model.inputPermissionPane, .accessibility)
        XCTAssertEqual(ClickyModel.inputPermissionTitle(.accessibility), "Key presses are allowed through Accessibility")
    }

    /// The production monitor picks the pane from the system grants, and the settings button opens that pane: the stub
    /// above reimplements the pick, so it alone would pass with either half of the fix reverted.
    @MainActor
    func testTheSystemMonitorPicksThePaneAndTheSettingsButtonOpensIt() {
        let system = PermissionTests.FakePermissionSystem()
        let suite = "dev.genesis.clicky.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let appearance = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        var dialogs: [PermissionKind] = []
        let model = ClickyModel(
            defaults: defaults, appearance: appearance, observeSystemEvents: false,
            presentPermission: { dialogs.append($0.kind) }, permissionAccess: PermissionAccess(system: system))
        defer {
            model.shutdown()
            disposeIntegrationDefaults(defaults, suite: suite)
        }

        XCTAssertNil(model.inputPermissionPane)
        model.openInputSettings()
        XCTAssertEqual(dialogs, [.inputMonitoring], "a missing grant shows the permission dialog")
        XCTAssertEqual(system.opened, [])

        system.statuses[.inputMonitoring] = .granted
        XCTAssertEqual(model.inputPermissionPane, .inputMonitoring)
        model.openInputSettings()
        XCTAssertEqual(system.opened, [.inputMonitoring])

        // Accessibility lets the tap read keys and lists the app there only, so the button opens that pane.
        system.statuses[.accessibility] = .granted
        XCTAssertEqual(model.inputPermissionPane, .accessibility)
        model.openInputSettings()
        XCTAssertEqual(system.opened, [.inputMonitoring, .accessibility])
        XCTAssertEqual(dialogs, [.inputMonitoring], "a granted key-press permission never shows the dialog again")
    }

    @MainActor
    func testTapFailureAndPermissionRevocationNeverClaimListening() {
        for result in [ClickyInputStartResult.unavailable, .permissionRequired] {
            let monitor = InputMonitorStub()
            monitor.granted = true
            monitor.result = result
            let (model, defaults, suite) = monitorFixture(monitor)
            model.activate()
            XCTAssertFalse(model.enabled)
            XCTAssertNotEqual(model.status, "Listening for key presses")
            XCTAssertNotNil(model.error)
            XCTAssertEqual(model.statistics.sessions, 0)
            // A grant revoked between the check and the tap opens the permission dialog; a tap that failed
            // for another reason is not a permission problem.
            XCTAssertEqual(monitor.permissionDialogs, result == .permissionRequired ? 1 : 0)
            XCTAssertEqual(monitor.starts, 1)
            model.shutdown()
            disposeIntegrationDefaults(defaults, suite: suite)
        }
    }

    @MainActor
    func testSnapshotActivationCannotReachThePermissionOrMonitorPrimitives() {
        let monitor = InputMonitorStub()
        monitor.granted = true
        let (model, defaults, suite) = monitorFixture(monitor, snapshot: true)
        defer {
            model.shutdown()
            disposeIntegrationDefaults(defaults, suite: suite)
        }
        model.activate()
        XCTAssertFalse(model.enabled)
        XCTAssertEqual(monitor.permissionChecks, 0)
        XCTAssertEqual(monitor.permissionDialogs, 0)
        XCTAssertEqual(monitor.starts, 0)
    }

    @MainActor
    func testUserInputDisablingTheEventTapStopsAndReportsTheFailure() throws {
        let monitor = InputMonitorStub()
        monitor.granted = true
        let (model, defaults, suite) = monitorFixture(monitor)
        defer {
            model.shutdown()
            disposeIntegrationDefaults(defaults, suite: suite)
        }
        model.activate()
        let event = try XCTUnwrap(CGEvent(source: nil))
        monitor.handler?(.tapDisabledByUserInput, event)
        XCTAssertFalse(model.enabled)
        XCTAssertEqual(monitor.stops, 1)
        XCTAssertEqual(monitor.reenables, 0)
        XCTAssertTrue(model.error?.contains("macOS paused input monitoring") == true)
    }

    @MainActor
    func testTimedOutEventTapIsTurnedBackOnAndClickyStaysEnabled() throws {
        let monitor = InputMonitorStub()
        monitor.granted = true
        let (model, defaults, suite) = monitorFixture(monitor)
        defer {
            model.shutdown()
            disposeIntegrationDefaults(defaults, suite: suite)
        }
        model.activate()
        let event = try XCTUnwrap(CGEvent(source: nil))
        monitor.handler?(.tapDisabledByTimeout, event)
        XCTAssertTrue(model.enabled)
        XCTAssertEqual(monitor.reenables, 1)
        XCTAssertEqual(monitor.stops, 0)
        XCTAssertNil(model.error)
    }

    @MainActor
    private func settingsSection(_ id: String, pages: [String], order: Int = 50) -> NativeSettingsSection {
        NativeSettingsSection(
            id: id, title: id,
            pages: pages.map { page in
                NativeSettingsPage(id: page, title: page, symbol: "gearshape", tint: .gray) { Text(page) }
            }, order: order)
    }

    @MainActor
    func testSettingsRegistrationPreservesPendingRequestsAndPersistsSelection() {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let appearance = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        let initial = settingsSection("general", pages: ["general"], order: 0)
        let store = NativeSettingsStore(sections: [initial], defaults: defaults, appearance: appearance)
        XCTAssertFalse(store.select(pageID: "widgets.general"))
        XCTAssertEqual(store.pendingPageID, "widgets.general")
        XCTAssertEqual(store.selectedPageID, "general")
        XCTAssertTrue(store.register(section: settingsSection("widgets", pages: ["widgets.general"], order: 30)))
        XCTAssertEqual(store.selectedPageID, "widgets.general")
        XCTAssertNil(store.pendingPageID)
        let restored = NativeSettingsStore(sections: [initial], defaults: defaults, appearance: appearance)
        XCTAssertEqual(restored.pendingPageID, "widgets.general")
        XCTAssertTrue(restored.register(section: settingsSection("widgets", pages: ["widgets.general"], order: 30)))
        XCTAssertEqual(restored.selectedPageID, "widgets.general")
    }

    /// `--features --headless` opens the page an agent asked for; the user's saved page stays as it was.
    @MainActor
    func testAStoreThatDoesNotRememberShowsTheRequestedPageAndKeepsTheSavedOne() {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let appearance = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        defaults.set("general", forKey: "featureSettings.selectedPage")
        let initial = settingsSection("general", pages: ["general", "about"], order: 0)
        let store = NativeSettingsStore(
            sections: [initial], defaults: defaults, appearance: appearance, remembersSelection: false)
        XCTAssertTrue(store.select(pageID: "about"))
        XCTAssertEqual(store.selectedPageID, "about")
        XCTAssertFalse(store.select(pageID: "widgets.general"))
        XCTAssertTrue(store.register(section: settingsSection("widgets", pages: ["widgets.general"], order: 30)))
        XCTAssertEqual(store.selectedPageID, "widgets.general", "a pending page still opens once its part registers")
        XCTAssertEqual(defaults.string(forKey: "featureSettings.selectedPage"), "general")
    }

    @MainActor
    func testSettingsRejectDuplicatePageIDsWithoutChangingTheCatalog() {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let appearance = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        let store = NativeSettingsStore(
            sections: [settingsSection("first", pages: ["general"])],
            defaults: defaults, appearance: appearance)
        XCTAssertFalse(store.register(section: settingsSection("second", pages: ["general"])))
        XCTAssertEqual(store.catalogError, .duplicatePageID("general"))
        XCTAssertEqual(store.sections.map(\.id), ["first"])
        XCTAssertEqual(store.selectedPageID, "general")
        XCTAssertTrue(store.register(section: settingsSection("first", pages: ["replacement"])))
        XCTAssertEqual(store.selectedPageID, "replacement")
        XCTAssertNil(store.catalogError)
        XCTAssertEqual(
            NativeSettingsStore.validate([settingsSection("same", pages: []), settingsSection("same", pages: [])]),
            .duplicateSectionID("same"))
        XCTAssertEqual(NativeSettingsStore.validate([settingsSection("", pages: [])]), .emptySectionID)
        XCTAssertEqual(NativeSettingsStore.validate([settingsSection("section", pages: [""])]), .emptyPageID)
    }

    @MainActor
    func testSettingsOrderPlacesLateRegisteredFeaturesBeforeAbout() {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let appearance = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        let store = NativeSettingsStore(
            sections: [
                settingsSection("about", pages: ["about"], order: 90),
                settingsSection("general", pages: ["general"], order: 0),
            ],
            defaults: defaults, appearance: appearance)
        XCTAssertEqual(store.sections.map(\.id), ["general", "about"])
        XCTAssertTrue(store.register(section: settingsSection("widgets", pages: ["widgets.general"], order: 30)))
        XCTAssertEqual(store.sections.map(\.id), ["general", "widgets", "about"])
    }

    @MainActor
    func testSharedAppearanceIsDurableIndependentAndMigrationDoesNotOverwrite() {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let first = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        first.migrateIfNeeded(reduceMotion: true, reduceTransparency: false)
        XCTAssertTrue(first.reduceMotion)
        XCTAssertFalse(first.reduceTransparency)
        first.reduceTransparency = true
        XCTAssertTrue(first.reduceMotion)
        first.migrateIfNeeded(reduceMotion: false, reduceTransparency: false)
        XCTAssertTrue(first.reduceMotion)
        XCTAssertTrue(first.reduceTransparency)
        let second = NativeSettingsAppearance(
            defaults: UserDefaults(suiteName: suite)!, notificationNamespace: suite,
            observeExternalChanges: false)
        XCTAssertTrue(second.reduceMotion)
        XCTAssertTrue(second.reduceTransparency)
        first.reduceMotion = false
        second.reloadFromDefaults()
        XCTAssertFalse(second.reduceMotion)
        XCTAssertTrue(second.reduceTransparency)
    }

    @MainActor
    func testThemeChoiceSurvivesIndependentTransparencyOverrides() {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let appearance = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        appearance.theme = .gradient
        appearance.reduceMotion = true
        appearance.reduceTransparency = true
        XCTAssertEqual(appearance.theme, .gradient)
        XCTAssertEqual(appearance.theme.effective(reduceTransparency: true, systemReduceTransparency: false), .solid)
        XCTAssertEqual(appearance.theme.effective(reduceTransparency: false, systemReduceTransparency: true), .solid)
        appearance.reduceTransparency = false
        XCTAssertEqual(
            appearance.theme.effective(reduceTransparency: false, systemReduceTransparency: false), .gradient)
        XCTAssertTrue(appearance.reduceMotion)
        let restored = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        XCTAssertEqual(restored.theme, .gradient)
        XCTAssertFalse(restored.reduceTransparency)
        XCTAssertTrue(restored.reduceMotion)
    }

    @MainActor
    func testIndependentAppearanceWritesDoNotOverwriteAnotherInstancesChanges() {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let first = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        let stale = NativeSettingsAppearance(
            defaults: UserDefaults(suiteName: suite)!, notificationNamespace: suite, observeExternalChanges: false)
        first.theme = .gradient
        first.reduceMotion = true
        stale.reduceTransparency = true
        first.reloadFromDefaults()
        stale.reloadFromDefaults()
        XCTAssertEqual(stale.theme, .gradient)
        XCTAssertTrue(stale.reduceMotion)
        XCTAssertTrue(first.reduceTransparency)
        XCTAssertEqual(first.theme, .gradient)
    }

    @MainActor
    func testSharedAppearanceReceivesDistributedChanges() async {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let writer = NativeSettingsAppearance(defaults: defaults, notificationNamespace: suite)
        let reader = NativeSettingsAppearance(defaults: UserDefaults(suiteName: suite)!, notificationNamespace: suite)
        let changed = expectation(description: "Distributed appearance notification")
        let subscription = reader.$reduceTransparency.dropFirst().filter { $0 }.prefix(1).sink { _ in changed.fulfill()
        }
        writer.reduceTransparency = true
        await fulfillment(of: [changed], timeout: 2)
        XCTAssertTrue(reader.reduceTransparency)
        XCTAssertFalse(reader.reduceMotion)
        withExtendedLifetime(subscription) {}
    }

    @MainActor
    func testClickyLegacyAppearanceAndSharedStoreRemainConnected() async throws {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        var legacy = ClickyPreferences()
        legacy.reduceMotion = true
        defaults.set(try JSONEncoder().encode(legacy), forKey: "clicky.preferences.v1")
        let appearance = NativeSettingsAppearance(
            defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        let model = ClickyModel(defaults: defaults, previewOnly: true, appearance: appearance)
        XCTAssertTrue(appearance.reduceMotion)
        XCTAssertTrue(model.preferences.reduceMotion)
        let changed = expectation(description: "Shared appearance reaches existing Clicky preference")
        let subscription = model.$preferences.filter { !$0.reduceMotion }.prefix(1).sink { _ in changed.fulfill() }
        appearance.reduceMotion = false
        await fulfillment(of: [changed], timeout: 2)
        XCTAssertFalse(model.preferences.reduceMotion)
        model.preferences.reduceTransparency = true
        XCTAssertTrue(appearance.reduceTransparency)
        XCTAssertFalse(appearance.reduceMotion)
        model.shutdown()
        withExtendedLifetime(subscription) {}
    }

    @MainActor
    func testSettingsTaxonomyRetainsOneClickyModelWithoutEnablingInput() {
        let suite = "dev.genesis.settings.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let model = ClickyModel(defaults: defaults, previewOnly: true)
        let sections = ClickySettingsPages.sections(model: model)
        XCTAssertEqual(sections.map(\.id), ["general", "clicky", "about"])
        XCTAssertEqual(sections[1].title, "Clicky")
        XCTAssertEqual(sections[1].pages.map(\.id),
            ["clicky.sound", "clicky.sleep", "clicky.notifications", "clicky.stats", "clicky.performance", "clicky.visualizer"])
        XCTAssertFalse(model.enabled)
        let controller = ClickyWindowController(model: model)
        XCTAssertTrue(controller.model === model)
        XCTAssertTrue(controller.settings.store.appearance === model.appearance)
        XCTAssertNil(controller.window)
        model.shutdown()
    }

    @MainActor
    func testNotificationPermissionRoutesDeniedToSettingsAndRetainsActivationPreference() async {
        let suite = "dev.genesis.clicky.notifications.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        var authorization: UNAuthorizationStatus = .denied
        var requests = 0
        var settingsOpens = 0
        let client = NativeNotificationClient(status: { authorization }, request: {
            requests += 1
            authorization = .authorized
            return true
        }, openSettings: { settingsOpens += 1; return true })
        let model = ClickyModel(defaults: defaults, observeSystemEvents: false, notificationClient: client)
        defer { model.shutdown() }
        await model.refreshNotificationPermission()
        model.setActivationNotifications(true)
        XCTAssertTrue(model.preferences.notifications, "Blocked permission must not silently reset the preference")
        XCTAssertEqual(model.notificationActionTitle, "Open Notification Settings")
        await model.performNotificationAction()
        XCTAssertEqual(requests, 0, "A denied permission cannot display another prompt")
        XCTAssertEqual(settingsOpens, 1)
        XCTAssertTrue(model.preferences.notifications)
        authorization = .authorized
        await model.refreshNotificationPermission()
        XCTAssertEqual(model.notificationStatus, "Allowed")
        model.setActivationNotifications(false)
        XCTAssertFalse(model.preferences.notifications)
        authorization = .notDetermined
        await model.refreshNotificationPermission()
        await model.performNotificationAction()
        XCTAssertEqual(requests, 1, "First-time permission must still be requested")
        XCTAssertEqual(model.notificationStatus, "Allowed")
        XCTAssertFalse(model.preferences.notifications, "Permission alone does not change the activation preference")
        XCTAssertFalse(model.notificationBusy)
    }

    @MainActor
    func testStaleNotificationReadCannotOverwriteCompletedPermissionRequest() async {
        let suite = "dev.genesis.clicky.notifications.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let started = AsyncStream<Void>.makeStream()
        var pending: CheckedContinuation<UNAuthorizationStatus, Never>?
        var first = true
        let client = NativeNotificationClient(status: {
            if first {
                first = false
                return await withCheckedContinuation { continuation in
                    pending = continuation
                    started.continuation.yield(())
                }
            }
            return .notDetermined
        }, request: { true }, openSettings: { false })
        let model = ClickyModel(defaults: defaults, observeSystemEvents: false, notificationClient: client)
        defer { model.shutdown() }
        let oldRead = Task { await model.refreshNotificationPermission() }
        var iterator = started.stream.makeAsyncIterator()
        _ = await iterator.next()
        await model.performNotificationAction()
        XCTAssertEqual(model.notificationAuthorization, .authorized)
        pending?.resume(returning: .denied)
        await oldRead.value
        XCTAssertEqual(model.notificationAuthorization, .authorized)
        XCTAssertFalse(model.notificationBusy)
    }

    @MainActor
    func testNotificationSettingsFailureIsActionable() async {
        let suite = "dev.genesis.clicky.notifications.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let model = ClickyModel(defaults: defaults, observeSystemEvents: false,
            notificationClient: NativeNotificationClient(status: { .denied }, request: {
                XCTFail("Denied authorization must not be requested again")
                return false
            }, openSettings: { false }))
        defer { model.shutdown() }
        await model.performNotificationAction()
        XCTAssertTrue(model.error?.contains("System Settings") == true)
        XCTAssertFalse(model.notificationBusy)
    }

    func testRestoredSettingsGeometryKeepsReachableWindowsAcrossDisplays() {
        let screens = [NSRect(x: 0, y: 0, width: 1440, height: 900),
            NSRect(x: -1920, y: 100, width: 1920, height: 1080)]
        XCTAssertTrue(NativeSettingsWindowGeometry.hasReachableTitlebar(
            frame: NSRect(x: 100, y: 100, width: 960, height: 760), visibleScreens: screens))
        XCTAssertTrue(NativeSettingsWindowGeometry.hasReachableTitlebar(
            frame: NSRect(x: -1600, y: 200, width: 960, height: 760), visibleScreens: screens))
        XCTAssertFalse(NativeSettingsWindowGeometry.hasReachableTitlebar(
            frame: NSRect(x: 3000, y: 100, width: 960, height: 760), visibleScreens: screens))
        XCTAssertFalse(NativeSettingsWindowGeometry.hasReachableTitlebar(
            frame: NSRect(x: 100, y: 850, width: 960, height: 760), visibleScreens: screens))
        XCTAssertFalse(NativeSettingsWindowGeometry.hasReachableTitlebar(
            frame: .zero, visibleScreens: screens))
    }

    func testPreferenceSanitizationAndRoundTrip() throws {
        var preferences = ClickyPreferences()
        preferences.volume = .nan
        preferences.quietStart = -1
        preferences.quietEnd = 2000
        preferences.excludedApplications = ["com.example.editor", "", "com.example.editor"]
        preferences.normalize()
        XCTAssertEqual(preferences.volume, 0.45)
        XCTAssertEqual(preferences.quietStart, 0)
        XCTAssertEqual(preferences.quietEnd, 1439)
        XCTAssertEqual(preferences.excludedApplications, ["com.example.editor"])
        let encoded = try JSONEncoder().encode(preferences)
        XCTAssertEqual(try JSONDecoder().decode(ClickyPreferences.self, from: encoded), preferences)
    }

    func testOutputChangeRestartSurvivesAnotherClickDuringStart() {
        var state = ClickyAudioStartState()
        state.requestClick()
        state.outputChanged()
        state.requestStop()
        state.requestClick()
        state.requestClick()
        XCTAssertEqual(state.complete(), .restart, "clicks cannot cancel a mandatory output restart")
        state.requestClick()
        XCTAssertEqual(state.complete(), .play, "the next start applies the new output once")

        state.requestStop()
        state.requestClick()
        XCTAssertEqual(state.complete(), .play, "a click still cancels an ordinary idle stop")
        state.outputChanged()
        state.requestStop()
        XCTAssertEqual(state.complete(), .stop, "an explicit stop with no later click stays stopped")
        state.requestClick()
        XCTAssertEqual(state.complete(), .play, "a later fresh start can play on the already-updated output")
    }

    @MainActor
    func testRecordingBannerResumesBreakAndCanDisableQuietHours() {
        let monitor = InputMonitorStub()
        monitor.granted = true
        let (model, defaults, suite) = monitorFixture(monitor)
        defer { model.shutdown(); disposeIntegrationDefaults(defaults, suite: suite) }
        model.activate()
        XCTAssertEqual(model.recordingStatus, .recording)
        model.snooze(minutes: 15)
        XCTAssertEqual(model.recordingStatus, .takingBreak)
        model.fixRecording()
        XCTAssertEqual(model.recordingStatus, .recording)
        XCTAssertNil(model.sleepingUntil)
        let parts = Calendar.current.dateComponents([.hour, .minute], from: Date())
        let minute = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
        model.preferences.quietStart = (minute + 1080) % 1440
        model.preferences.quietEnd = (minute + 360) % 1440
        model.preferences.quietHours = true
        XCTAssertEqual(model.recordingStatus, .quietHours)
        model.fixRecording()
        XCTAssertFalse(model.preferences.quietHours)
        XCTAssertEqual(model.recordingStatus, .recording)
    }

    @MainActor
    func testPreviewCannotActivateInputAndStartsOff() {
        let suite = "dev.genesis.clicky.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let model = ClickyModel(defaults: defaults, previewOnly: true)
        XCTAssertFalse(model.enabled)
        model.activate()
        XCTAssertFalse(model.enabled)
        XCTAssertNotNil(model.error)
        model.preferences.selectedSwitch = .paper
        let second = ClickyModel(defaults: defaults, previewOnly: true)
        XCTAssertEqual(second.preferences.selectedSwitch, .paper)
        XCTAssertFalse(second.enabled)
        model.snooze(minutes: 15)
        XCTAssertTrue(model.isPaused)
        model.resume()
        XCTAssertFalse(model.isPaused)
        model.shutdown()
        second.shutdown()
    }
}

final class ClickyPackTests: XCTestCase {
    private struct Fixture {
        let root: URL
        let entry: ClickyPackEntry
        let wav: Data
        var manifest: [String: Any]

        init() throws {
            root = FileManager.default.temporaryDirectory.appendingPathComponent("clicky-pack-tests-\(UUID().uuidString)")
            try FileManager.default.createDirectory(at: root.appendingPathComponent("fixture"), withIntermediateDirectories: true)
            entry = ClickyPackEntry(
                id: "fixture", name: "Fixture", kind: "original-procedural", author: "Example Author",
                licence: "Fixture-Licence", manifest: "fixture/manifest.json", licenceFile: "fixture/LICENCE.txt")
            wav = ClickyPackTests.wav([0, 16_384, -16_384, 32_767, -32_768], oddChunk: true)
            let files = ["press-a.wav", "press-b.wav", "release-a.wav", "release-b.wav"]
            let variants = ["press": ["press-a.wav", "press-b.wav"], "release": ["release-a.wav", "release-b.wav"]]
            let hash = ClickyPackLoader.sha256(wav)
            manifest = [
                "formatVersion": 1, "id": "fixture", "name": "Authoritative fixture",
                "kind": "original-procedural", "author": "Example Author", "licence": "Fixture-Licence",
                "attribution": "Fixture audio by Example Author", "attributionRequired": true,
                "permissions": ["personal": true, "modification": true, "redistribution": true, "commercialRedistribution": false],
                "source": ["generator": "generator.swift", "generatorVersion": "1", "generatorSha256": String(repeating: "a", count: 64),
                           "baseSeed": 42, "externalSamples": false, "qualityNote": "Synthetic fixture", "repository": "https://example.com/audio"],
                "audio": ["sampleRate": 48_000, "channels": 1, "bitsPerSample": 16],
                "playback": ["defaultCategory": "letter", "categories": Dictionary(uniqueKeysWithValues: ClickyPackPlayback.categoryNames.map { ($0, variants) }),
                             "keyCodes": ["KeyA": "letter", "Digit1": "digit", "Numpad1": "digit", "Space": "space", "Enter": "enter",
                                          "NumpadEnter": "enter", "Backspace": "backspace", "Delete": "backspace", "ShiftLeft": "modifier"],
                             "gain": 0.65, "keyupGain": 0.75, "pitchVariation": 0],
                "files": files.map { ["filename": $0, "sha256": hash, "frames": 5] as [String: Any] },
            ]
            for name in files {
                try wav.write(to: root.appendingPathComponent("fixture/\(name)"))
            }
            try Data("Fixture licence. Permission granted to use these synthetic test samples.\n".utf8)
                .write(to: root.appendingPathComponent("fixture/LICENCE.txt"))
            try writeManifest()
            try writeRegistry([entry])
        }

        func writeManifest() throws {
            try JSONSerialization.data(withJSONObject: manifest).write(to: root.appendingPathComponent("fixture/manifest.json"))
        }

        func writeRegistry(_ entries: [ClickyPackEntry], version: Int = 1) throws {
            struct Registry: Encodable {
                let formatVersion: Int
                let sets: [ClickyPackEntry]
            }
            try JSONEncoder().encode(Registry(formatVersion: version, sets: entries)).write(to: root.appendingPathComponent("registry.json"))
        }

        func dispose() { try? FileManager.default.removeItem(at: root) }
    }

    private static func wav(_ samples: [Int16], oddChunk: Bool = false) -> Data {
        func le16(_ value: UInt16) -> [UInt8] { [UInt8(truncatingIfNeeded: value), UInt8(truncatingIfNeeded: value >> 8)] }
        func le32(_ value: Int) -> [UInt8] { le16(UInt16(truncatingIfNeeded: value)) + le16(UInt16(truncatingIfNeeded: value >> 16)) }
        var chunks = [UInt8]()
        if oddChunk {
            chunks += Array("JUNK".utf8) + le32(3) + [1, 2, 3, 0]
        }
        chunks += Array("fmt ".utf8) + le32(16) + le16(1) + le16(1) + le32(48_000) + le32(96_000) + le16(2) + le16(16)
        let pcm = samples.flatMap { le16(UInt16(bitPattern: $0)) }
        chunks += Array("data".utf8) + le32(pcm.count) + pcm
        return Data(Array("RIFF".utf8) + le32(chunks.count + 4) + Array("WAVE".utf8) + chunks)
    }

    private func assertPrepareFails(_ fixture: Fixture, file: StaticString = #filePath, line: UInt = #line) async {
        do {
            _ = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
            XCTFail("Malformed pack prepared successfully", file: file, line: line)
        } catch {
            XCTAssertFalse(error.localizedDescription.isEmpty, file: file, line: line)
        }
    }

    func testValidCatalogueAndPreparedPCMKeepMetadataAndDeduplicateVerifiedSamples() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let loader = ClickyPackLoader()
        let entries = try await loader.catalogue(at: fixture.root)
        XCTAssertEqual(entries.map(\.id), ["fixture"])
        XCTAssertNil(entries[0].availabilityError)
        let prepared = try await loader.prepare(at: fixture.root, entry: entries[0])
        XCTAssertEqual(prepared.entry.name, "Authoritative fixture")
        XCTAssertEqual(prepared.samples.count, 4)
        XCTAssertEqual(prepared.decodedFrameCount, 5)
        XCTAssertEqual(prepared.samples["press-a.wav"]?.frames, [0, 0.5, -0.5, Float(32_767) / 32768, -1])
        XCTAssertEqual(prepared.manifestHash.count, 64)
        XCTAssertEqual(prepared.source.baseSeed, 42)
        XCTAssertEqual(prepared.source.sourceURL?.absoluteString, "https://example.com/audio")
        XCTAssertEqual(prepared.source.qualityNote, "Synthetic fixture")
        XCTAssertTrue(prepared.attributionRequired)
        XCTAssertFalse(prepared.permissions.commercialRedistribution)
        XCTAssertTrue(prepared.licenceText.contains("Permission granted"))
        XCTAssertEqual(prepared.playback.gain, 0.65)
        XCTAssertEqual(prepared.playback.keyupGain, 0.75)
    }

    func testDeduplicatedRecordingsKeepTheirOriginalFrameCountAfterTrimming() async throws {
        var fixture = try Fixture()
        defer { fixture.dispose() }
        var frames = [Int16](repeating: 0, count: 4_800)
        for index in 0..<1_200 {
            let angle = Double(index) * 0.3
            let envelope = exp(-Double(index) / 300.0)
            let sample = 16_000.0 * sin(angle) * envelope
            frames[1_200 + index] = Int16(sample)
        }
        let recording = Self.wav(frames)
        let hash = ClickyPackLoader.sha256(recording)
        var files = try XCTUnwrap(fixture.manifest["files"] as? [[String: Any]])
        for index in files.indices {
            let name = try XCTUnwrap(files[index]["filename"] as? String)
            try recording.write(to: fixture.root.appendingPathComponent("fixture/\(name)"))
            files[index]["sha256"] = hash
            files[index]["frames"] = frames.count
        }
        fixture.manifest["files"] = files
        try fixture.writeManifest()
        let prepared = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let first = try XCTUnwrap(prepared.samples["press-a.wav"])
        XCTAssertLessThan(first.frames.count, frames.count)
        XCTAssertEqual(prepared.samples["press-b.wav"]?.frames, first.frames)
        XCTAssertEqual(prepared.decodedFrameCount, first.frames.count)

        files[1]["frames"] = frames.count - 1
        fixture.manifest["files"] = files
        try fixture.writeManifest()
        await assertPrepareFails(fixture)
    }

    func testPhysicalMappingsOverridesAndPairedReleaseVariants() async throws {
        var fixture = try Fixture()
        defer { fixture.dispose() }
        var playback = try XCTUnwrap(fixture.manifest["playback"] as? [String: Any])
        var codes = try XCTUnwrap(playback["keyCodes"] as? [String: String])
        codes["KeyA"] = "space"
        playback["keyCodes"] = codes
        fixture.manifest["playback"] = playback
        try fixture.writeManifest()
        let prepared = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let mapping: [(UInt16, String)] = [(0, "space"), (18, "digit"), (83, "digit"), (49, "space"), (36, "enter"),
                                          (76, "enter"), (51, "backspace"), (117, "backspace"), (56, "modifier"), (65535, "letter")]
        for (code, category) in mapping {
            XCTAssertEqual(prepared.playback.category(for: code), category)
        }
        var state = ClickyPackSelectionState()
        XCTAssertNil(state.next(playback: prepared.playback, keyCode: 49, release: true))
        XCTAssertEqual(state.next(playback: prepared.playback, keyCode: 49, release: false)?.filename, "press-a.wav")
        XCTAssertEqual(state.next(playback: prepared.playback, keyCode: 0, release: false)?.filename, "press-b.wav")
        XCTAssertEqual(state.next(playback: prepared.playback, keyCode: 49, release: true)?.filename, "release-a.wav")
        XCTAssertEqual(state.next(playback: prepared.playback, keyCode: 0, release: true)?.filename, "release-b.wav")
        _ = state.next(playback: prepared.playback, keyCode: 0, release: false)
        XCTAssertEqual(state.next(playback: prepared.playback, keyCode: 0, release: false)?.filename, "press-b.wav")
        XCTAssertEqual(state.next(playback: prepared.playback, keyCode: 0, release: true)?.filename, "release-b.wav")
        _ = state.next(playback: prepared.playback, keyCode: 0, release: false)
        state.clear()
        XCTAssertNil(state.next(playback: prepared.playback, keyCode: 0, release: true))
        XCTAssertEqual(state.next(playback: prepared.playback, keyCode: 0, release: false)?.variant, 0)
    }

    func testReleaseUsesPressIndexModuloReleaseCount() async throws {
        var fixture = try Fixture()
        defer { fixture.dispose() }
        var playback = try XCTUnwrap(fixture.manifest["playback"] as? [String: Any])
        var categories = try XCTUnwrap(playback["categories"] as? [String: [String: [String]]])
        categories["letter"] = ["press": ["press-a.wav", "press-b.wav"], "release": ["release-a.wav"]]
        playback["categories"] = categories
        fixture.manifest["playback"] = playback
        try fixture.writeManifest()
        let prepared = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        var state = ClickyPackSelectionState()
        _ = state.next(playback: prepared.playback, keyCode: 0, release: false)
        _ = state.next(playback: prepared.playback, keyCode: 0, release: false)
        let release = state.next(playback: prepared.playback, keyCode: 0, release: true)
        XCTAssertEqual(release?.variant, 1)
        XCTAssertEqual(release?.filename, "release-a.wav")
    }

    func testRandomizedPackSelectionNeverRepeatsTheTakeJustPlayedAndReleaseFollowsThePress() async throws {
        var fixture = try Fixture()
        defer { fixture.dispose() }
        var playback = try XCTUnwrap(fixture.manifest["playback"] as? [String: Any])
        var categories = try XCTUnwrap(playback["categories"] as? [String: [String: [String]]])
        categories["letter"] = ["press": ["press-a.wav", "press-b.wav"], "release": ["release-a.wav", "release-b.wav"]]
        playback["categories"] = categories
        fixture.manifest["playback"] = playback
        try fixture.writeManifest()
        let prepared = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        var state = ClickyPackSelectionState()
        var previous: Int?
        for _ in 0..<40 {
            let press = try XCTUnwrap(state.next(playback: prepared.playback, keyCode: 0, release: false, randomize: true))
            XCTAssertNotEqual(press.variant, previous)
            previous = press.variant
        }
        let release = try XCTUnwrap(state.next(playback: prepared.playback, keyCode: 0, release: true, randomize: true))
        XCTAssertEqual(release.variant, previous)
    }

    func testTrimCutsALeadInAndASecondHitAndLeavesACleanSampleAlone() {
        func hit(_ frames: inout [Float], at start: Int, amplitude: Float) {
            for index in 0..<1_200 where start + index < frames.count {
                frames[start + index] += amplitude * sin(Float(index) * 0.3) * exp(-Float(index) / 300)
            }
        }
        var doubled = [Float](repeating: 0, count: 9_600)
        for index in doubled.indices { doubled[index] = 0.01 * sin(Float(index) * 1.7) }
        hit(&doubled, at: 1_920, amplitude: 0.8)
        hit(&doubled, at: 6_000, amplitude: 0.6)
        let trimmed = ClickySampleTrim.trimmed(doubled)
        XCTAssertLessThan(trimmed.count, 6_000 - 1_920 + ClickySampleTrim.leadIn)
        XCTAssertGreaterThan(trimmed.count, 1_200)
        XCTAssertEqual(trimmed.last ?? 1, 0, accuracy: 0.001)

        var louderSecond = [Float](repeating: 0, count: 9_600)
        for index in louderSecond.indices { louderSecond[index] = 0.01 * sin(Float(index) * 1.7) }
        hit(&louderSecond, at: 1_920, amplitude: 0.6)
        hit(&louderSecond, at: 6_000, amplitude: 0.8)
        let reversed = ClickySampleTrim.trimmed(louderSecond)
        XCTAssertLessThan(reversed.count, 6_000 - 1_920 + ClickySampleTrim.leadIn)
        XCTAssertGreaterThan(reversed.count, 1_200)
        XCTAssertEqual(reversed.last ?? 1, 0, accuracy: 0.001)

        var clean = [Float](repeating: 0, count: 4_800)
        hit(&clean, at: 0, amplitude: 0.8)
        XCTAssertEqual(ClickySampleTrim.trimmed(clean), clean)
    }

    func testCatalogueRejectsAmbiguousIdentityAndVersionsButRetainsUnavailableRows() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let loader = ClickyPackLoader()
        for entries in [[fixture.entry, fixture.entry], [ClickyPackEntry(id: "../escape", name: "Fixture", kind: "fixture", author: "Example", licence: "Fixture", manifest: "../manifest.json", licenceFile: "../LICENCE.txt")]] {
            try fixture.writeRegistry(entries)
            do {
                _ = try await loader.catalogue(at: fixture.root)
                XCTFail("Ambiguous catalogue was accepted")
            } catch {
            XCTAssertFalse(error.localizedDescription.isEmpty)
        }
        }
        try fixture.writeRegistry([fixture.entry], version: 2)
        do {
            _ = try await loader.catalogue(at: fixture.root)
            XCTFail("Unsupported catalogue was accepted")
        } catch {
            XCTAssertFalse(error.localizedDescription.isEmpty)
        }
        let bad = ClickyPackEntry(id: "other", name: "Other", kind: "fixture", author: "Example", licence: "Fixture", manifest: "../manifest.json", licenceFile: "other/LICENCE.txt")
        try fixture.writeRegistry([fixture.entry, bad])
        let entries = try await loader.catalogue(at: fixture.root)
        XCTAssertNil(entries[0].availabilityError)
        XCTAssertNotNil(entries[1].availabilityError)
        _ = try await loader.prepare(at: fixture.root, entry: entries[0])
        let validRow = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(fixture.entry)) as? [String: Any])
        var malformedRow = validRow
        malformedRow["id"] = "broken"
        malformedRow["author"] = false
        try JSONSerialization.data(withJSONObject: ["formatVersion": 1, "sets": [validRow, malformedRow]])
            .write(to: fixture.root.appendingPathComponent("registry.json"))
        let partial = try await loader.catalogue(at: fixture.root)
        XCTAssertEqual(partial.count, 2)
        XCTAssertNil(partial[0].availabilityError)
        XCTAssertNotNil(partial[1].availabilityError)
    }

    func testManifestRejectsMalformedDeclarationsAndPlaybackAlongsideNormalControl() async throws {
        let mutations: [(inout [String: Any]) -> Void] = [
            { $0["formatVersion"] = 2 }, { $0["id"] = "other" },
            { $0["audio"] = ["sampleRate": 44_100, "channels": 1, "bitsPerSample": 16] },
            { $0["files"] = [] },
            { manifest in
                if var files = manifest["files"] as? [[String: Any]] { files.append(files[0]); manifest["files"] = files }
            },
            { manifest in
                if var files = manifest["files"] as? [[String: Any]] { files[0]["frames"] = 12_001; manifest["files"] = files }
            },
            { manifest in
                if var playback = manifest["playback"] as? [String: Any] { playback["gain"] = 1.1; manifest["playback"] = playback }
            },
            { manifest in
                if var playback = manifest["playback"] as? [String: Any] { playback["pitchVariation"] = 0.1; manifest["playback"] = playback }
            },
            { manifest in
                if var playback = manifest["playback"] as? [String: Any] { playback["keyCodes"] = ["UnsupportedKey": "letter"]; manifest["playback"] = playback }
            },
            { manifest in
                if var playback = manifest["playback"] as? [String: Any] { playback["categories"] = ["letter": ["press": ["missing.wav"], "release": []]]; manifest["playback"] = playback }
            },
        ]
        for mutation in mutations {
            var fixture = try Fixture()
            defer { fixture.dispose() }
            mutation(&fixture.manifest)
            try fixture.writeManifest()
            await assertPrepareFails(fixture)
        }
        let normal = try Fixture()
        defer { normal.dispose() }
        _ = try await ClickyPackLoader().prepare(at: normal.root, entry: normal.entry)
    }

    func testTraversalHashMismatchAndDuplicateHashDoNotBypassValidation() async throws {
        for filename in ["../escape.wav", "/escape.wav", "sub/file.wav", "sub\\file.wav", "%2e%2e.wav", "bad\0.wav", "https:sample.wav"] {
            var fixture = try Fixture()
            defer { fixture.dispose() }
            var files = try XCTUnwrap(fixture.manifest["files"] as? [[String: Any]])
            files[0]["filename"] = filename
            fixture.manifest["files"] = files
            try fixture.writeManifest()
            await assertPrepareFails(fixture)
        }
        let fixture = try Fixture()
        defer { fixture.dispose() }
        _ = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        try Data("changed".utf8).write(to: fixture.root.appendingPathComponent("fixture/press-b.wav"))
        await assertPrepareFails(fixture)
    }

    func testSymlinksNonregularFilesMissingLicenceAndPayloadLimits() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        _ = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let licence = fixture.root.appendingPathComponent("fixture/LICENCE.txt")
        let originalLicence = try Data(contentsOf: licence)
        try FileManager.default.removeItem(at: licence)
        await assertPrepareFails(fixture)
        try FileManager.default.createSymbolicLink(at: licence, withDestinationURL: fixture.root.appendingPathComponent("registry.json"))
        await assertPrepareFails(fixture)
        try FileManager.default.removeItem(at: licence)
        try FileManager.default.createDirectory(at: licence, withIntermediateDirectories: false)
        await assertPrepareFails(fixture)
        try FileManager.default.removeItem(at: licence)
        XCTAssertEqual(mkfifo(licence.path, 0o600), 0)
        await assertPrepareFails(fixture)
        try FileManager.default.removeItem(at: licence)
        try Data(repeating: 65, count: 256 * 1024 + 1).write(to: licence)
        await assertPrepareFails(fixture)
        try originalLicence.write(to: licence)
        let wavURL = fixture.root.appendingPathComponent("fixture/press-a.wav")
        try FileManager.default.removeItem(at: wavURL)
        try FileManager.default.createSymbolicLink(at: wavURL, withDestinationURL: fixture.root.appendingPathComponent("fixture/press-b.wav"))
        await assertPrepareFails(fixture)
        try FileManager.default.removeItem(at: wavURL)
        try Data(repeating: 0, count: 64 * 1024 + 1).write(to: wavURL)
        await assertPrepareFails(fixture)
        try fixture.wav.write(to: wavURL)
        _ = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let pack = fixture.root.appendingPathComponent("fixture")
        let moved = fixture.root.appendingPathComponent("moved")
        try FileManager.default.moveItem(at: pack, to: moved)
        try FileManager.default.createSymbolicLink(at: pack, withDestinationURL: moved)
        await assertPrepareFails(fixture)
    }

    func testPCMDecoderRejectsMalformedHeadersChunksFormatAndSilentData() throws {
        let good = Self.wav([16_384, -16_384])
        XCTAssertEqual(try ClickyPackLoader.decodePCM16(good, expectedFrames: 2), [0.5, -0.5])
        var corruptions = [Data(), Data(good.dropLast()), Self.wav([0, 0]), Self.wav([1])]
        for (index, byte): (Int, UInt8) in [(0, 0), (4, 0), (20, 3), (22, 2), (24, 0), (28, 1), (32, 4), (34, 8), (40, 3)] {
            var modified = good
            modified[index] = byte
            corruptions.append(modified)
        }
        for malformed in corruptions {
            XCTAssertThrowsError(try ClickyPackLoader.decodePCM16(malformed, expectedFrames: 2))
        }
        XCTAssertEqual(try ClickyPackLoader.decodePCM16(Self.wav([16_384, -16_384], oddChunk: true), expectedFrames: 2), [0.5, -0.5])
    }

    func testPinnedDirectorySurvivesPathReplacementAndRejectsRootSymlinks() throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let root = try ClickyPackDirectory(root: fixture.root)
        let pinned = try root.child("fixture")
        let expected = try pinned.read("LICENCE.txt", limit: 256 * 1024)
        let pack = fixture.root.appendingPathComponent("fixture")
        let moved = fixture.root.appendingPathComponent("moved")
        try FileManager.default.moveItem(at: pack, to: moved)
        try FileManager.default.createSymbolicLink(at: pack, withDestinationURL: moved)
        XCTAssertEqual(try pinned.read("LICENCE.txt", limit: 256 * 1024), expected)
        XCTAssertThrowsError(try root.child("fixture"))
        XCTAssertThrowsError(try ClickyPackDirectory(root: pack))
        XCTAssertThrowsError(try pinned.read("../registry.json", limit: 256 * 1024))
        XCTAssertEqual(try root.child("moved").read("LICENCE.txt", limit: 256 * 1024), expected)
    }

    func testCatalogueAndManifestSizeLimitsAndCatalogueSymlink() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let loader = ClickyPackLoader()
        let registry = fixture.root.appendingPathComponent("registry.json")
        try Data(repeating: 32, count: 2 * 1024 * 1024 + 1).write(to: registry)
        do {
            _ = try await loader.catalogue(at: fixture.root)
            XCTFail("Oversized catalogue accepted")
        } catch {
            XCTAssertFalse(error.localizedDescription.isEmpty)
        }
        try FileManager.default.removeItem(at: registry)
        try FileManager.default.createSymbolicLink(at: registry, withDestinationURL: fixture.root.appendingPathComponent("fixture/manifest.json"))
        do {
            _ = try await loader.catalogue(at: fixture.root)
            XCTFail("Catalogue symlink accepted")
        } catch {
            XCTAssertFalse(error.localizedDescription.isEmpty)
        }
        try FileManager.default.removeItem(at: registry)
        try fixture.writeRegistry([fixture.entry])
        let entries = try await loader.catalogue(at: fixture.root)
        XCTAssertEqual(entries.count, 1)
        try Data(repeating: 32, count: 256 * 1024 + 1).write(to: fixture.root.appendingPathComponent("fixture/manifest.json"))
        await assertPrepareFails(fixture)
        try fixture.writeManifest()
        _ = try await loader.prepare(at: fixture.root, entry: fixture.entry)
    }

    func testOptionalAttributionAndPreparedSelectionNeedNoFiles() async throws {
        var fixture = try Fixture()
        // The test also disposes on purpose before it checks selection; a second dispose is a no-op.
        defer { fixture.dispose() }
        fixture.manifest["attribution"] = nil
        try fixture.writeManifest()
        let pack = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        XCTAssertEqual(pack.attribution, "")
        XCTAssertTrue(pack.attributionRequired)
        XCTAssertTrue(pack.licenceText.contains("Permission granted"))
        fixture.dispose()
        var state = ClickyPackSelectionState()
        for _ in 0..<100 {
            let press = try XCTUnwrap(state.next(playback: pack.playback, keyCode: 0, release: false))
            let release = try XCTUnwrap(state.next(playback: pack.playback, keyCode: 0, release: true))
            XCTAssertNotNil(pack.samples[press.filename])
            XCTAssertNotNil(pack.samples[release.filename])
            XCTAssertEqual(press.variant, release.variant)
        }
    }

    func testCancelledLoadAndUnsafeSourceLinks() async throws {
        var fixture = try Fixture()
        defer { fixture.dispose() }
        fixture.manifest["source"] = ["repository": "https://user:secret@example.com/audio", "licenceEvidence": "file:///etc/passwd"]
        try fixture.writeManifest()
        let loader = ClickyPackLoader()
        let prepared = try await loader.prepare(at: fixture.root, entry: fixture.entry)
        XCTAssertNil(prepared.source.sourceURL)
        let root = fixture.root
        let entry = fixture.entry
        let task = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return try await loader.prepare(at: root, entry: entry)
        }
        do {
            _ = try await task.value
            XCTFail("Cancelled preparation succeeded")
        } catch is CancellationError {
        } catch {
            XCTFail("Expected CancellationError, got \(error)")
        }
        _ = try await loader.prepare(at: fixture.root, entry: fixture.entry)
    }
}

extension ClickyPackTests {
    private enum IntegrationFailure: LocalizedError, Sendable {
        case corrupt, missingRequest
        var errorDescription: String? {
            switch self {
            case .corrupt: return "Synthetic pack checksum failed"
            case .missingRequest: return "The synthetic request was not pending"
            }
        }
    }

    private actor GatedIntegrationLoader: ClickyPackLoading {
        let entries: [ClickyPackEntry]
        let packs: [String: PreparedClickyPack]
        let catalogueStarted: @Sendable (Int) -> Void
        let prepareStarted: @Sendable (Int) -> Void
        private var catalogueHeld = false
        private var catalogues = 0
        private var prepares = 0
        private var catalogueWaiters: [Int: CheckedContinuation<[ClickyPackEntry], Error>] = [:]
        private var prepareWaiters: [Int: CheckedContinuation<PreparedClickyPack, Error>] = [:]
        private var prepareIDs: [Int: String] = [:]

        init(
            packs: [PreparedClickyPack],
            catalogueStarted: @escaping @Sendable (Int) -> Void = { _ in },
            prepareStarted: @escaping @Sendable (Int) -> Void = { _ in }
        ) {
            entries = packs.map(\.entry)
            self.packs = Dictionary(uniqueKeysWithValues: packs.map { ($0.entry.id, $0) })
            self.catalogueStarted = catalogueStarted
            self.prepareStarted = prepareStarted
        }

        func holdCatalogues() { catalogueHeld = true }
        func counts() -> (catalogue: Int, prepare: Int) { (catalogues, prepares) }

        func catalogue(at root: URL) async throws -> [ClickyPackEntry] {
            catalogues += 1
            let request = catalogues
            if !catalogueHeld {
                catalogueStarted(request)
                return entries
            }
            // Gates intentionally ignore task cancellation so the production generation guard is exercised.
            return try await withCheckedThrowingContinuation { continuation in
                catalogueWaiters[request] = continuation
                catalogueStarted(request)
            }
        }

        func prepare(at root: URL, entry: ClickyPackEntry) async throws -> PreparedClickyPack {
            prepares += 1
            let request = prepares
            prepareIDs[request] = entry.id
            return try await withCheckedThrowingContinuation { continuation in
                prepareWaiters[request] = continuation
                prepareStarted(request)
            }
        }

        func finishCatalogue(_ request: Int, entries: [ClickyPackEntry]? = nil) throws {
            guard let continuation = catalogueWaiters.removeValue(forKey: request) else {
                throw IntegrationFailure.missingRequest
            }
            continuation.resume(returning: entries ?? self.entries)
        }

        func finishPrepare(_ request: Int, failure: Bool = false) throws {
            guard let continuation = prepareWaiters.removeValue(forKey: request),
                let id = prepareIDs.removeValue(forKey: request), let pack = packs[id]
            else { throw IntegrationFailure.missingRequest }
            if failure {
                continuation.resume(throwing: IntegrationFailure.corrupt)
            } else {
                continuation.resume(returning: pack)
            }
        }

        func cancelPending() {
            for continuation in catalogueWaiters.values { continuation.resume(throwing: CancellationError()) }
            for continuation in prepareWaiters.values { continuation.resume(throwing: CancellationError()) }
            catalogueWaiters.removeAll()
            prepareWaiters.removeAll()
            prepareIDs.removeAll()
        }
    }

    private func integrationPack(_ base: PreparedClickyPack, id: String, manifestHash: String? = nil) -> PreparedClickyPack {
        PreparedClickyPack(
            entry: ClickyPackEntry(id: id, name: "Synthetic \(id)", kind: base.entry.kind, author: "Fixture Author",
                                  licence: base.entry.licence, manifest: "\(id)/manifest.json", licenceFile: "\(id)/LICENCE.txt"),
            manifestHash: manifestHash ?? ClickyPackLoader.sha256(Data(id.utf8)), licenceText: base.licenceText,
            source: base.source, permissions: base.permissions, attribution: base.attribution,
            attributionRequired: base.attributionRequired, playback: base.playback, samples: base.samples,
            decodedFrameCount: base.decodedFrameCount)
    }

    @MainActor
    private func integrationDefaults() -> (UserDefaults, String) {
        let suite = "dev.genesis.clicky.integration.\(UUID().uuidString)"
        return (UserDefaults(suiteName: suite)!, suite)
    }


    @MainActor
    private func seedLibrary(_ defaults: UserDefaults, root: URL, count: Int = 1) throws -> [ClickyLibraryRecord] {
        let bookmark = try root.bookmarkData(options: [.withSecurityScope], includingResourceValuesForKeys: nil, relativeTo: nil)
        let records = (0..<count).map {
            ClickyLibraryRecord(id: "fixture-library-\($0)", displayName: "Fixture library \($0)", bookmark: bookmark)
        }
        defaults.set(try JSONEncoder().encode(records), forKey: "clicky.libraries.v1")
        return records
    }

    @MainActor
    func testTheDownloadedPackUsesItsSourceIDInsteadOfAFoldersDisplayName() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let (defaults, suite) = integrationDefaults()
        defer { defaults.removePersistentDomain(forName: suite) }
        let bookmark = try fixture.root.bookmarkData(options: [.withSecurityScope], includingResourceValuesForKeys: nil, relativeTo: nil)
        let ordinary = ClickyLibraryRecord(id: "ordinary", displayName: "GenesisTools sounds", bookmark: bookmark)
        defaults.set(try JSONEncoder().encode([ordinary]), forKey: "clicky.libraries.v1")
        let library = ClickySoundLibrary(defaults: defaults, bundled: nil)
        defer { library.stop() }
        XCTAssertFalse(library.hasGenesisToolsPack)
        await library.registerDownloaded(fixture.root)
        XCTAssertTrue(library.hasGenesisToolsPack)
        XCTAssertEqual(library.records.last?.id, ClickySoundLibrary.downloadedID)
        let restored = ClickySoundLibrary(defaults: defaults, bundled: nil)
        defer { restored.stop() }
        XCTAssertTrue(restored.hasGenesisToolsPack)
        XCTAssertEqual(restored.records.count, 2)
    }

    /// The shipped library is listed first, loads like a folder, is never stored and cannot be removed.
    @MainActor
    func testTheShippedLibraryIsBuiltInNeverStoredAndNeverRemoved() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let library = ClickySoundLibrary(defaults: defaults, bundled: fixture.root)
        defer { library.stop() }
        XCTAssertEqual(library.records.map(\.id), [ClickySoundLibrary.bundledID])
        await library.refresh()
        XCTAssertNil(library.error)
        XCTAssertEqual(library.rows.map(\.reference.libraryID), [ClickySoundLibrary.bundledID])
        XCTAssertEqual(library.rows.first?.entry.id, fixture.entry.id)

        library.remove(ClickySoundLibrary.bundledID)
        XCTAssertEqual(library.records.map(\.id), [ClickySoundLibrary.bundledID], "the shipped library cannot be removed")
        await library.register(fixture.root)
        let stored = try XCTUnwrap(defaults.data(forKey: "clicky.libraries.v1"))
        let saved = try JSONDecoder().decode([ClickyLibraryRecord].self, from: stored)
        XCTAssertEqual(saved.count, 1, "only the added folder is stored")
        XCTAssertFalse(saved.contains { $0.id == ClickySoundLibrary.bundledID })

        let reopened = ClickySoundLibrary(defaults: defaults, bundled: fixture.root)
        defer { reopened.stop() }
        XCTAssertEqual(reopened.records.first?.id, ClickySoundLibrary.bundledID)
        XCTAssertEqual(reopened.records.count, 2)
    }

    @MainActor
    func testIntegrationNewestSelectionWinsWhenCancelledPreparationReturnsLate() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let base = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let a = integrationPack(base, id: "alpha")
        let b = integrationPack(base, id: "beta")
        let starts = [expectation(description: "alpha preparation"), expectation(description: "beta preparation")]
        let committed = expectation(description: "beta installed")
        let staleInstall = expectation(description: "alpha must not install")
        staleInstall.isInverted = true
        let loader = GatedIntegrationLoader(packs: [a, b], prepareStarted: { starts[$0 - 1].fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let record = try XCTUnwrap(seedLibrary(defaults, root: fixture.root).first)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        var installed: [ClickyPackReference] = []
        library.install = { reference, _ in
            installed.append(reference)
            if reference.packID == "alpha" { staleInstall.fulfill() } else { committed.fulfill() }
        }
        await library.refresh()
        let refA = ClickyPackReference(libraryID: record.id, packID: a.entry.id)
        let refB = ClickyPackReference(libraryID: record.id, packID: b.entry.id)
        library.select(refA)
        await fulfillment(of: [starts[0]], timeout: 2)
        library.select(refB)
        await fulfillment(of: [starts[1]], timeout: 2)
        try await loader.finishPrepare(2)
        await fulfillment(of: [committed], timeout: 2)
        try await loader.finishPrepare(1)
        await fulfillment(of: [staleInstall], timeout: 0.05)
        XCTAssertEqual(installed, [refB])
        XCTAssertEqual(library.active?.reference, refB)
        XCTAssertNil(library.loading)
        XCTAssertNil(library.error)
    }

    @MainActor
    func testIntegrationBuiltInAndStopCancelPendingSelectionsWithoutLateInstallation() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let base = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        for stop in [false, true] {
            let started = expectation(description: "preparation started \(stop)")
            let forbidden = expectation(description: "cancelled preparation must not install \(stop)")
            forbidden.isInverted = true
            let loader = GatedIntegrationLoader(packs: [base], prepareStarted: { _ in started.fulfill() })
            addTeardownBlock { await loader.cancelPending() }
            let (defaults, suite) = integrationDefaults()
            defer { disposeIntegrationDefaults(defaults, suite: suite) }
            let record = try XCTUnwrap(seedLibrary(defaults, root: fixture.root).first)
            let library = ClickySoundLibrary(defaults: defaults, loader: loader)
            defer { library.stop() }
            library.install = { _, _ in forbidden.fulfill() }
            await library.refresh()
            library.select(ClickyPackReference(libraryID: record.id, packID: base.entry.id))
            await fulfillment(of: [started], timeout: 2)
            if stop { library.stop() } else { library.useBuiltIn() }
            try await loader.finishPrepare(1)
            await fulfillment(of: [forbidden], timeout: 0.05)
            XCTAssertNil(library.active)
            XCTAssertNil(library.loading)
        }
    }

    @MainActor
    func testIntegrationFailedAndUnavailableSelectionsPreservePreviousPackAndPreference() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let base = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let a = integrationPack(base, id: "valid")
        let b = integrationPack(base, id: "corrupt")
        let starts = [expectation(description: "valid preparation"), expectation(description: "corrupt preparation")]
        let installed = expectation(description: "valid installed")
        let failed = expectation(description: "failed load reported")
        let loader = GatedIntegrationLoader(packs: [a, b], prepareStarted: { starts[$0 - 1].fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let record = try XCTUnwrap(seedLibrary(defaults, root: fixture.root).first)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        var preferences = ClickyPreferences()
        var installationCount = 0
        library.install = { reference, _ in
            installationCount += 1
            preferences.selectedPack = reference
            installed.fulfill()
        }
        let subscription = library.$error.compactMap { $0 }.filter { $0.contains("checksum") }.sink { _ in failed.fulfill() }
        defer { subscription.cancel() }
        await library.refresh()
        let valid = ClickyPackReference(libraryID: record.id, packID: a.entry.id)
        library.select(valid)
        await fulfillment(of: [starts[0]], timeout: 2)
        try await loader.finishPrepare(1)
        await fulfillment(of: [installed], timeout: 2)
        library.select(ClickyPackReference(libraryID: record.id, packID: b.entry.id))
        await fulfillment(of: [starts[1]], timeout: 2)
        try await loader.finishPrepare(2, failure: true)
        await fulfillment(of: [failed], timeout: 2)
        XCTAssertEqual(library.active?.reference, valid)
        XCTAssertEqual(preferences.selectedPack, valid)
        XCTAssertEqual(installationCount, 1)
        // Subscribed before the selection and matched on its own message, so the checksum error still published
        // from the previous step cannot fulfil it.
        let unavailable = expectation(description: "unavailable reported")
        let missingSubscription = library.$error.compactMap { $0 }.filter { $0.contains("unavailable") }
            .sink { _ in unavailable.fulfill() }
        defer { missingSubscription.cancel() }
        library.select(ClickyPackReference(libraryID: "missing-library", packID: "missing"))
        await fulfillment(of: [unavailable], timeout: 2)
        XCTAssertEqual(library.active?.reference, valid)
        XCTAssertEqual(preferences.selectedPack, valid)
        XCTAssertEqual(installationCount, 1)
        let calls = await loader.counts()
        XCTAssertEqual(calls.prepare, 2)
    }

    @MainActor
    func testIntegrationInstallationFailureKeepsTheLastSuccessfulMetadata() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let base = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let a = integrationPack(base, id: "valid")
        let b = integrationPack(base, id: "allocation-failure")
        let starts = [expectation(description: "first prepare"), expectation(description: "second prepare")]
        let installed = expectation(description: "first installed")
        let failed = expectation(description: "installation error")
        let loader = GatedIntegrationLoader(packs: [a, b], prepareStarted: { starts[$0 - 1].fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let record = try XCTUnwrap(seedLibrary(defaults, root: fixture.root).first)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        library.install = { reference, _ in
            if reference.packID == b.entry.id { throw IntegrationFailure.corrupt }
            installed.fulfill()
        }
        let subscription = library.$error.compactMap { $0 }.sink { _ in failed.fulfill() }
        defer { subscription.cancel() }
        await library.refresh()
        let reference = ClickyPackReference(libraryID: record.id, packID: a.entry.id)
        library.select(reference)
        await fulfillment(of: [starts[0]], timeout: 2)
        try await loader.finishPrepare(1)
        await fulfillment(of: [installed], timeout: 2)
        library.select(ClickyPackReference(libraryID: record.id, packID: b.entry.id))
        await fulfillment(of: [starts[1]], timeout: 2)
        try await loader.finishPrepare(2)
        await fulfillment(of: [failed], timeout: 2)
        XCTAssertEqual(library.active?.reference, reference)
        XCTAssertEqual(library.active?.licenceText, base.licenceText)
    }

    @MainActor
    func testIntegrationRemovingLibraryInvalidatesAnOlderRefresh() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let pack = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let started = expectation(description: "refresh catalogue started")
        let loader = GatedIntegrationLoader(packs: [pack], catalogueStarted: { _ in started.fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let record = try XCTUnwrap(seedLibrary(defaults, root: fixture.root).first)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        await loader.holdCatalogues()
        let refresh = Task { @MainActor in await library.refresh() }
        await fulfillment(of: [started], timeout: 2)
        library.remove(record.id)
        try await loader.finishCatalogue(1)
        await refresh.value
        XCTAssertTrue(library.records.isEmpty)
        XCTAssertTrue(library.rows.isEmpty)
        XCTAssertFalse(library.refreshing)
        let persisted = try JSONDecoder().decode([ClickyLibraryRecord].self, from: XCTUnwrap(defaults.data(forKey: "clicky.libraries.v1")))
        XCTAssertTrue(persisted.isEmpty)
    }

    @MainActor
    func testIntegrationNewerRefreshWinsWhenOlderCatalogueReturnsLast() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let base = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let older = integrationPack(base, id: "older")
        let newer = integrationPack(base, id: "newer")
        let starts = [expectation(description: "old refresh"), expectation(description: "new refresh")]
        let loader = GatedIntegrationLoader(packs: [older, newer], catalogueStarted: { starts[$0 - 1].fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        _ = try seedLibrary(defaults, root: fixture.root)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        await loader.holdCatalogues()
        let first = Task { @MainActor in await library.refresh() }
        await fulfillment(of: [starts[0]], timeout: 2)
        let second = Task { @MainActor in await library.refresh() }
        await fulfillment(of: [starts[1]], timeout: 2)
        try await loader.finishCatalogue(2, entries: [newer.entry])
        await second.value
        XCTAssertEqual(library.rows.map { $0.entry.id }, [newer.entry.id])
        try await loader.finishCatalogue(1, entries: [older.entry])
        await first.value
        XCTAssertEqual(library.rows.map { $0.entry.id }, [newer.entry.id])
        XCTAssertFalse(library.refreshing)
    }

    @MainActor
    func testIntegrationImportDuringOlderRefreshRetainsBothLibraries() async throws {
        let firstFixture = try Fixture()
        let secondFixture = try Fixture()
        defer { firstFixture.dispose(); secondFixture.dispose() }
        let pack = try await ClickyPackLoader().prepare(at: firstFixture.root, entry: firstFixture.entry)
        let starts = [expectation(description: "older refresh"), expectation(description: "new import")]
        let loader = GatedIntegrationLoader(packs: [pack], catalogueStarted: { starts[$0 - 1].fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        _ = try seedLibrary(defaults, root: firstFixture.root)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        await loader.holdCatalogues()
        let refreshing = Task { @MainActor in await library.refresh() }
        await fulfillment(of: [starts[0]], timeout: 2)
        let importing = Task { @MainActor in await library.register(secondFixture.root) }
        await fulfillment(of: [starts[1]], timeout: 2)
        try await loader.finishCatalogue(2)
        await importing.value
        XCTAssertEqual(library.records.count, 2)
        try await loader.finishCatalogue(1)
        await refreshing.value
        XCTAssertEqual(Set(library.rows.map { $0.reference.libraryID }), Set(library.records.map(\.id)))
        XCTAssertEqual(library.rows.count, 2)
    }

    @MainActor
    func testIntegrationStopPreventsPendingImportFromMutatingOrPersistingTheCatalogue() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let pack = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let started = expectation(description: "import catalogue started")
        let loader = GatedIntegrationLoader(packs: [pack], catalogueStarted: { _ in started.fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        await loader.holdCatalogues()
        let importing = Task { @MainActor in await library.register(fixture.root) }
        await fulfillment(of: [started], timeout: 2)
        library.stop()
        try await loader.finishCatalogue(1)
        await importing.value
        XCTAssertTrue(library.records.isEmpty)
        XCTAssertTrue(library.rows.isEmpty)
        XCTAssertNil(defaults.data(forKey: "clicky.libraries.v1"))
    }

    @MainActor
    func testIntegrationCancelledCallerImportDoesNotCommitAndNormalImportWorks() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let pack = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let starts = [expectation(description: "cancelled import"), expectation(description: "normal import")]
        let loader = GatedIntegrationLoader(packs: [pack], catalogueStarted: { starts[$0 - 1].fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        await loader.holdCatalogues()
        let cancelled = Task { @MainActor in await library.register(fixture.root) }
        await fulfillment(of: [starts[0]], timeout: 2)
        cancelled.cancel()
        try await loader.finishCatalogue(1)
        await cancelled.value
        XCTAssertTrue(library.records.isEmpty)
        let normal = Task { @MainActor in await library.register(fixture.root) }
        await fulfillment(of: [starts[1]], timeout: 2)
        try await loader.finishCatalogue(2)
        await normal.value
        XCTAssertEqual(library.records.count, 1)
        XCTAssertEqual(library.rows.count, 1)
        XCTAssertNil(library.error)
    }

    @MainActor
    func testIntegrationConcurrentImportsCannotExceedTheLibraryLimit() async throws {
        let firstFixture = try Fixture()
        let secondFixture = try Fixture()
        defer { firstFixture.dispose(); secondFixture.dispose() }
        let pack = try await ClickyPackLoader().prepare(at: firstFixture.root, entry: firstFixture.entry)
        let starts = [expectation(description: "first import at limit"), expectation(description: "second import at limit")]
        let loader = GatedIntegrationLoader(packs: [pack], catalogueStarted: { starts[$0 - 1].fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        _ = try seedLibrary(defaults, root: firstFixture.root, count: 31)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        await loader.holdCatalogues()
        let first = Task { @MainActor in await library.register(firstFixture.root) }
        await fulfillment(of: [starts[0]], timeout: 2)
        let second = Task { @MainActor in await library.register(secondFixture.root) }
        await fulfillment(of: [starts[1]], timeout: 2)
        try await loader.finishCatalogue(1)
        await first.value
        try await loader.finishCatalogue(2)
        await second.value
        XCTAssertEqual(library.records.count, 32)
        let persisted = try JSONDecoder().decode([ClickyLibraryRecord].self, from: XCTUnwrap(defaults.data(forKey: "clicky.libraries.v1")))
        XCTAssertEqual(persisted.count, 32)
        XCTAssertNotNil(library.error)
    }

    @MainActor
    func testRatePreparationRetriesWhenBanksChangeAndNeverAdoptsAnEvictedSnapshot() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let base = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let started = expectation(description: "first bank conversion starts off the main thread")
        let finished = expectation(description: "current bank generation is adopted")
        let gate = DispatchSemaphore(value: 0)
        defer { gate.signal() }
        var conversions = 0 // Only the serial start queue touches this variable.
        let audio = ClickyAudio(bankConverter: { samples, format in
            XCTAssertFalse(Thread.isMainThread)
            conversions += 1
            let first = conversions == 1
            if first {
                started.fulfill()
                XCTAssertEqual(gate.wait(timeout: .now() + 5), .success)
            }
            let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 1)!
            buffer.frameLength = 1
            buffer.floatChannelData![0][0] = first ? -1 : 1
            return Dictionary(uniqueKeysWithValues: samples.keys.map { ($0, buffer) })
        })
        defer { audio.stop() }
        func reference(_ id: String) -> ClickyPackReference {
            ClickyPackReference(libraryID: "fixture-library", packID: id)
        }
        for id in ["alpha", "beta", "gamma"] {
            try audio.install(reference: reference(id), pack: integrationPack(base, id: id))
        }
        let next = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1))
        audio.prepareRate(next, synthesized: nil) { error in
            XCTAssertNil(error)
            finished.fulfill()
        }
        await fulfillment(of: [started], timeout: 2)
        try audio.install(reference: reference("delta"), pack: integrationPack(base, id: "delta"))
        try audio.install(reference: reference("gamma"),
                          pack: integrationPack(base, id: "gamma", manifestHash: String(repeating: "d", count: 64)))
        gate.signal()
        await fulfillment(of: [finished], timeout: 5)
        XCTAssertNil(audio.cachedBuffer(reference: reference("alpha"), filename: "press-a.wav"))
        for id in ["beta", "gamma", "delta"] {
            let buffer = try XCTUnwrap(audio.cachedBuffer(reference: reference(id), filename: "press-a.wav"))
            XCTAssertEqual(buffer.format.sampleRate, 44_100)
            XCTAssertEqual(buffer.floatChannelData![0][0], 1, "a result from the old generation must not be adopted")
        }
    }

    @MainActor
    func testRatePreparationFailureKeepsOldBuffersAndNormalRetryAdoptsTheNewRate() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let base = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let references = ["alpha", "beta"].map { ClickyPackReference(libraryID: "fixture-library", packID: $0) }
        var attempts = 0 // Only the serial start queue touches this variable.
        let audio = ClickyAudio(bankConverter: { samples, format in
            XCTAssertFalse(Thread.isMainThread)
            attempts += 1
            if attempts == 2 { throw ClickyPackError.invalid("fixture conversion failure") }
            return try ClickyAudio.buffers(samples, format: format)
        })
        defer { audio.stop() }
        for reference in references {
            try audio.install(reference: reference, pack: integrationPack(base, id: reference.packID))
        }
        let next = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 44_100, channels: 1))
        let failed = expectation(description: "conversion failure is reported")
        audio.prepareRate(next, synthesized: nil) { error in
            XCTAssertNotNil(error)
            failed.fulfill()
        }
        await fulfillment(of: [failed], timeout: 5)
        for reference in references {
            XCTAssertEqual(audio.cachedBuffer(reference: reference, filename: "press-a.wav")?.format.sampleRate, 48_000)
        }
        let finished = expectation(description: "normal retry adopts converted buffers")
        audio.prepareRate(next, synthesized: nil) { error in
            XCTAssertNil(error)
            finished.fulfill()
        }
        await fulfillment(of: [finished], timeout: 5)
        for reference in references {
            XCTAssertEqual(audio.cachedBuffer(reference: reference, filename: "press-a.wav")?.format.sampleRate, 44_100)
        }
    }

    @MainActor
    func testIntegrationBankCacheStaysAtThreeDeduplicatesAndReplacesSameReference() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let base = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let engine = AVAudioEngine()
        try engine.enableManualRenderingMode(.offline, format: XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2)), maximumFrameCount: 8192)
        let audio = ClickyAudio(engine: engine)
        defer { audio.stop() }
        for id in ["alpha", "beta", "gamma", "delta"] {
            let pack = integrationPack(base, id: id)
            let reference = ClickyPackReference(libraryID: "fixture-library", packID: id)
            try audio.install(reference: reference, pack: pack)
            XCTAssertLessThanOrEqual(audio.cachedPackCount, 3)
            XCTAssertLessThanOrEqual(audio.cachedPackFrames, 3 * ClickyPackLoader.maximumFrames)
        }
        XCTAssertEqual(audio.cachedPackCount, 3)
        XCTAssertEqual(audio.cachedPackFrames, 15)
        let reference = ClickyPackReference(libraryID: "fixture-library", packID: "delta")
        let replacement = integrationPack(base, id: "delta", manifestHash: String(repeating: "d", count: 64))
        try audio.install(reference: reference, pack: replacement)
        try audio.install(reference: reference, pack: replacement)
        XCTAssertEqual(audio.cachedPackCount, 3)
        XCTAssertEqual(audio.cachedPackFrames, 15)
        XCTAssertEqual(audio.selectedPackReference, reference)
        audio.useBuiltIn()
        XCTAssertNil(audio.selectedPackReference)
        XCTAssertEqual(audio.cachedPackCount, 3)
    }

    @MainActor
    func testIntegrationPreparedPlaybackRendersAfterSourcesDisappearAndNeverCallsLoaderAgain() async throws {
        var fixture = try Fixture()
        let frameCount = 960
        let waves: [(String, Double, Double)] = [("press-a.wav", 400, 0.25), ("press-b.wav", 800, 0.08),
                                              ("release-a.wav", 1200, 0.10), ("release-b.wav", 1600, 0.06)]
        var declarations: [[String: Any]] = []
        for (name, frequency, amplitude) in waves {
            let samples = (0..<frameCount).map { index in
                Int16((sin(2 * Double.pi * frequency * Double(index) / 48_000) * amplitude * 32767).rounded())
            }
            let bytes = Self.wav(samples)
            try bytes.write(to: fixture.root.appendingPathComponent("fixture/\(name)"))
            declarations.append(["filename": name, "sha256": ClickyPackLoader.sha256(bytes), "frames": frameCount])
        }
        fixture.manifest["files"] = declarations
        try fixture.writeManifest()
        let pack = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let started = expectation(description: "one preparation")
        let installed = expectation(description: "one installation")
        let loader = GatedIntegrationLoader(packs: [pack], prepareStarted: { _ in started.fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let record = try XCTUnwrap(seedLibrary(defaults, root: fixture.root).first)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        let engine = AVAudioEngine()
        let stereo = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 2))
        try engine.enableManualRenderingMode(.offline, format: stereo, maximumFrameCount: 8192)
        let audio = ClickyAudio(engine: engine)
        defer { audio.stop() }
        library.install = { reference, prepared in
            try audio.install(reference: reference, pack: prepared)
            installed.fulfill()
        }
        await library.refresh()
        library.select(ClickyPackReference(libraryID: record.id, packID: pack.entry.id))
        await fulfillment(of: [started], timeout: 2)
        try await loader.finishPrepare(1)
        await fulfillment(of: [installed], timeout: 2)
        fixture.dispose()
        XCTAssertFalse(FileManager.default.fileExists(atPath: fixture.root.path))
        var preferences = ClickyPreferences()
        preferences.volume = 1
        // Takes in turn: randomized pitch also shuffles a pack's takes, and this test names each take by its loudness.
        preferences.randomizedPitch = false
        preferences.spatialAudio = false
        func render(_ key: UInt16, release: Bool) throws -> Double {
            XCTAssertTrue(try audio.playSelected(keyCode: key, release: release, preview: false, preferences: preferences, pan: 0))
            let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: stereo, frameCapacity: 8192))
            XCTAssertEqual(try engine.renderOffline(8192, to: buffer), .success)
            let channel = try XCTUnwrap(buffer.floatChannelData?[0])
            return (0..<Int(buffer.frameLength)).reduce(0) { $0 + Double(channel[$1] * channel[$1]) }
        }
        let pressA = try render(0, release: false)
        let pressB = try render(1, release: false)
        let releaseB = try render(1, release: true)
        let releaseA = try render(0, release: true)
        XCTAssertGreaterThan(pressA, 0)
        XCTAssertGreaterThan(releaseA, 0)
        XCTAssertGreaterThan(pressA, pressB * 5)
        XCTAssertGreaterThan(releaseA, releaseB * 1.8)
        XCTAssertLessThan(releaseA, pressA)
        preferences.releaseSounds = false
        _ = try render(0, release: false)
        XCTAssertEqual(try render(0, release: true), 0, accuracy: 0.000001)
        preferences.releaseSounds = true
        audio.clearHeldKeys()
        XCTAssertEqual(try render(0, release: true), 0, accuracy: 0.000001)
        let calls = await loader.counts()
        XCTAssertEqual(calls.prepare, 1)
        XCTAssertEqual(calls.catalogue, 1)
        XCTAssertEqual(audio.cachedPackCount, 1)
        XCTAssertEqual(audio.cachedPackFrames, 4 * frameCount)
    }
}

extension ClickyTests {
    /// Clicky left on comes back on at the next launch, silently; turned off it stays off; a shutdown is not "off".
    @MainActor
    func testClickyLeftOnComesBackOnAfterARelaunch() {
        let monitor = InputMonitorStub()
        monitor.granted = true
        let (model, defaults, suite) = monitorFixture(monitor)
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        model.activate()
        XCTAssertTrue(model.enabled)
        model.shutdown()
        XCTAssertTrue(defaults.bool(forKey: ClickyModel.enabledKey), "a shutdown keeps the user's choice")

        let appearance = NativeSettingsAppearance(defaults: defaults, notificationNamespace: suite, observeExternalChanges: false)
        func relaunch() -> ClickyModel {
            ClickyModel(
                defaults: defaults, appearance: appearance, inputMonitor: monitor, observeSystemEvents: false,
                presentPermission: { _ in monitor.permissionDialogs += 1 })
        }
        let again = relaunch()
        again.restoreEnabled()
        XCTAssertTrue(again.enabled, "left on, it comes back on")
        again.deactivate()
        again.shutdown()

        let off = relaunch()
        off.restoreEnabled()
        XCTAssertFalse(off.enabled, "turned off, it stays off")
        off.shutdown()

        defaults.set(true, forKey: ClickyModel.enabledKey)
        monitor.granted = false
        let denied = relaunch()
        denied.restoreEnabled()
        XCTAssertFalse(denied.enabled)
        XCTAssertEqual(monitor.permissionDialogs, 0, "a launch never asks for the permission")
        XCTAssertEqual(denied.status, "Input Monitoring permission needed")
        denied.shutdown()
    }

    @MainActor
    func testIntegrationLegacyPreferencesRestoreEveryExistingFieldWithoutExternalSelection() throws {
        var original = ClickyPreferences()
        original.selectedSwitch = .paper
        original.volume = 0.73
        original.releaseSounds = false
        original.repeatSounds = true
        original.collectStats = false
        original.excludedApplications = ["com.example.fixture"]
        var legacy = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(original)) as? [String: Any])
        legacy.removeValue(forKey: "selectedPack")
        let data = try JSONSerialization.data(withJSONObject: legacy)
        let decoded = try JSONDecoder().decode(ClickyPreferences.self, from: data)
        XCTAssertEqual(decoded, original)
        XCTAssertNil(decoded.selectedPack)
        let monitor = InputMonitorStub()
        let (model, defaults, suite) = monitorFixture(monitor, snapshot: true)
        model.shutdown()
        defaults.set(data, forKey: "clicky.preferences.v1")
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let restored = ClickyModel(defaults: defaults, previewOnly: true, inputMonitor: monitor, observeSystemEvents: false)
        defer { restored.shutdown() }
        XCTAssertEqual(restored.preferences, original)
        XCTAssertEqual(restored.selectedSoundName, "Paper")
        XCTAssertFalse(restored.enabled)
        XCTAssertEqual(monitor.permissionDialogs, 0)
        XCTAssertEqual(monitor.starts, 0)
    }

    func testIntegrationExternalPreferencesNamespaceLibraryIDsAndRoundTrip() throws {
        let first = ClickyPackReference(libraryID: "fixture-library-one", packID: "same-pack")
        let second = ClickyPackReference(libraryID: "fixture-library-two", packID: "same-pack")
        XCTAssertNotEqual(first, second)
        var preferences = ClickyPreferences()
        preferences.selectedSwitch = .honey
        preferences.selectedPack = first
        let decoded = try JSONDecoder().decode(ClickyPreferences.self, from: JSONEncoder().encode(preferences))
        XCTAssertEqual(decoded, preferences)
        XCTAssertEqual(decoded.selectedPack, first)
        XCTAssertEqual(decoded.selectedSwitch, .honey)
    }

    @MainActor
    func testIntegrationMissingRestoredLibraryKeepsExternalPreferenceAndBuiltInFallbackWithoutInput() async throws {
        let monitor = InputMonitorStub()
        let suite = "dev.genesis.clicky.missing-library.\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        var saved = ClickyPreferences()
        saved.selectedSwitch = .honey
        saved.selectedPack = ClickyPackReference(libraryID: "missing-library", packID: "fixture")
        defaults.set(try JSONEncoder().encode(saved), forKey: "clicky.preferences.v1")
        let model = ClickyModel(defaults: defaults, previewOnly: true, inputMonitor: monitor, observeSystemEvents: false)
        defer { model.shutdown() }
        let unavailable = expectation(description: "restore unavailable")
        let subscription = model.soundLibrary.$error.compactMap { $0 }.sink { _ in unavailable.fulfill() }
        defer { subscription.cancel() }
        await fulfillment(of: [unavailable], timeout: 2)
        XCTAssertEqual(model.preferences.selectedPack, saved.selectedPack)
        XCTAssertEqual(model.selectedSoundName, "Honey")
        XCTAssertNil(model.soundLibrary.active)
        XCTAssertFalse(model.enabled)
        XCTAssertEqual(monitor.permissionDialogs, 0)
        XCTAssertEqual(monitor.starts, 0)
        model.selectBuiltIn(.violet)
        XCTAssertNil(model.preferences.selectedPack)
        XCTAssertEqual(model.selectedSoundName, "Violet")
        XCTAssertNil(model.soundLibrary.error)
    }
}

extension ClickyPackTests {
    @MainActor
    func testIntegrationRemovingLibraryCancelsItsPendingSelection() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let pack = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let started = expectation(description: "selection before removal")
        let forbidden = expectation(description: "removed library must not install")
        forbidden.isInverted = true
        let loader = GatedIntegrationLoader(packs: [pack], prepareStarted: { _ in started.fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let record = try XCTUnwrap(seedLibrary(defaults, root: fixture.root).first)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        library.install = { _, _ in forbidden.fulfill() }
        await library.refresh()
        library.select(ClickyPackReference(libraryID: record.id, packID: pack.entry.id))
        await fulfillment(of: [started], timeout: 2)
        library.remove(record.id)
        try await loader.finishPrepare(1)
        await fulfillment(of: [forbidden], timeout: 0.05)
        XCTAssertNil(library.active)
        XCTAssertNil(library.loading)
        XCTAssertTrue(library.records.isEmpty)
        XCTAssertTrue(library.rows.isEmpty)
    }

    @MainActor
    func testIntegrationRestoreCannotReapplySavedPackAfterBuiltInChoiceDuringRefresh() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let pack = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let started = expectation(description: "restore refresh")
        let forbidden = expectation(description: "stale restore must not prepare")
        forbidden.isInverted = true
        let loader = GatedIntegrationLoader(packs: [pack], catalogueStarted: { _ in started.fulfill() },
                                            prepareStarted: { _ in forbidden.fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        let record = try XCTUnwrap(seedLibrary(defaults, root: fixture.root).first)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        await loader.holdCatalogues()
        library.restore(ClickyPackReference(libraryID: record.id, packID: pack.entry.id))
        await fulfillment(of: [started], timeout: 2)
        library.useBuiltIn()
        try await loader.finishCatalogue(1)
        await fulfillment(of: [forbidden], timeout: 0.05)
        XCTAssertNil(library.active)
        XCTAssertNil(library.loading)
        let calls = await loader.counts()
        XCTAssertEqual(calls.prepare, 0)
    }

    @MainActor
    func testIntegrationRestoringCatalogueWithoutSelectionDoesNotPrepareAudio() async throws {
        let fixture = try Fixture()
        defer { fixture.dispose() }
        let pack = try await ClickyPackLoader().prepare(at: fixture.root, entry: fixture.entry)
        let catalogue = expectation(description: "restored catalogue")
        let forbidden = expectation(description: "metadata browsing must not prepare")
        forbidden.isInverted = true
        let loader = GatedIntegrationLoader(packs: [pack], catalogueStarted: { _ in catalogue.fulfill() },
                                            prepareStarted: { _ in forbidden.fulfill() })
        addTeardownBlock { await loader.cancelPending() }
        let (defaults, suite) = integrationDefaults()
        defer { disposeIntegrationDefaults(defaults, suite: suite) }
        _ = try seedLibrary(defaults, root: fixture.root)
        let library = ClickySoundLibrary(defaults: defaults, loader: loader)
        defer { library.stop() }
        library.restore(nil)
        await fulfillment(of: [catalogue], timeout: 2)
        await fulfillment(of: [forbidden], timeout: 0.05)
        XCTAssertEqual(library.rows.count, 1)
        XCTAssertNil(library.active)
        let calls = await loader.counts()
        XCTAssertEqual(calls.catalogue, 1)
        XCTAssertEqual(calls.prepare, 0)
    }
}

extension ClickyTests {
    func testPerformanceUsesEventTimeInsteadOfDelayedCallbackArrival() {
        let now = date(12)
        let first = ClickyInputTime.date(timestampNanoseconds: 990_000_000_000, now: now, uptime: 1000)
        let second = ClickyInputTime.date(timestampNanoseconds: 990_250_000_000, now: now, uptime: 1000)
        XCTAssertEqual(second.timeIntervalSince(first), 0.25)
        XCTAssertEqual(now.timeIntervalSince(first), 10)
        XCTAssertEqual(ClickyInputTime.date(timestampNanoseconds: 0, now: now, uptime: 1000), now)
        XCTAssertEqual(ClickyInputTime.date(timestampNanoseconds: 1001_000_000_000, now: now, uptime: 1000), now)
    }

    func testPerformanceFiveSecondStopBoundaryExcludesLongPausesAndReleases() {
        var stats = ClickyStatistics()
        let start = date(12)
        for offset in [0.0, 1.0, 6.0, 11.001, 12.001] {
            stats.record(keyCode: 0, release: false, at: start.addingTimeInterval(offset))
        }
        stats.record(keyCode: 0, release: true, at: start.addingTimeInterval(14))
        let bucket = stats.performanceMinutes.values.first!
        XCTAssertEqual(bucket.presses, 5)
        XCTAssertEqual(bucket.characters, 5)
        XCTAssertEqual(bucket.bursts, 2)
        XCTAssertEqual(bucket.activeSeconds, 7, accuracy: 0.0001)
        XCTAssertEqual(bucket.estimatedWords, 1)
    }

    func testPerformanceShortcutsAndNavigationStopBurstsWhileModifiersDoNotAddWords() {
        var stats = ClickyStatistics()
        let start = date(12)
        stats.record(keyCode: 0, release: false, at: start)
        stats.record(keyCode: 56, release: false, at: start.addingTimeInterval(0.5))
        stats.record(keyCode: 1, release: false, at: start.addingTimeInterval(1))
        stats.record(keyCode: 8, release: false, at: start.addingTimeInterval(2), shortcut: true)
        stats.record(keyCode: 0, release: false, at: start.addingTimeInterval(3))
        stats.record(keyCode: 123, release: false, at: start.addingTimeInterval(4))
        stats.record(keyCode: 51, release: false, at: start.addingTimeInterval(5))
        let bucket = stats.performanceMinutes.values.first!
        XCTAssertEqual(bucket.presses, 7)
        XCTAssertEqual(bucket.characters, 3)
        XCTAssertEqual(bucket.corrections, 1)
        XCTAssertEqual(bucket.activeSeconds, 1)
        XCTAssertEqual(bucket.bursts, 3)
    }

    func testPerformancePauseAndReloadNeverBridgeTypingTime() throws {
        var stats = ClickyStatistics()
        stats.record(keyCode: 0, release: false, at: date(12))
        stats.breakTypingBurst()
        stats.record(keyCode: 0, release: false, at: date(12).addingTimeInterval(1))
        let encoded = try JSONEncoder().encode(stats)
        XCTAssertFalse(String(decoding: encoded, as: UTF8.self).contains("lastTypingAt"))
        var restored = try JSONDecoder().decode(ClickyStatistics.self, from: encoded)
        restored.record(keyCode: 0, release: false, at: date(12).addingTimeInterval(2))
        XCTAssertEqual(restored.performanceMinutes.values.first?.activeSeconds, 0)
        XCTAssertEqual(restored.performanceMinutes.values.first?.bursts, 3)
        XCTAssertEqual(stats.performanceMinutes, try JSONDecoder().decode(ClickyStatistics.self, from: encoded).performanceMinutes)
    }

    func testPerformanceSplitsMidnightAndCountsCarriedBurstInsideFilteredDay() {
        var stats = ClickyStatistics()
        let start = date(23, 59).addingTimeInterval(58)
        stats.record(keyCode: 0, release: false, at: start)
        stats.record(keyCode: 0, release: false, at: start.addingTimeInterval(4))
        let midnight = calendar.startOfDay(for: start.addingTimeInterval(4))
        let filter = ClickyPerformanceFilter(start: midnight, end: midnight.addingTimeInterval(3600))
        let report = ClickyPerformanceReport(statistics: stats, filter: filter, grouping: .day, calendar: calendar)
        XCTAssertEqual(stats.performanceMinutes.values.reduce(0) { $0 + $1.activeSeconds }, 4)
        XCTAssertEqual(report.total.activeSeconds, 2)
        XCTAssertEqual(report.total.bursts, 1)
        XCTAssertEqual(report.total.characters, 1)
        XCTAssertEqual(report.hours[0].activeSeconds, 2)
        XCTAssertEqual(report.weekdays[4].activeSeconds, 2)
    }

    func testPerformanceCountsACarriedBurstWhenThePressLandsExactlyOnMidnight() {
        var stats = ClickyStatistics()
        let start = date(23, 59).addingTimeInterval(58)
        stats.record(keyCode: 0, release: false, at: start)
        let midnight = start.addingTimeInterval(2)
        stats.record(keyCode: 0, release: false, at: midnight)
        let day = calendar.startOfDay(for: midnight)
        let filter = ClickyPerformanceFilter(start: day, end: day.addingTimeInterval(3600))
        let report = ClickyPerformanceReport(statistics: stats, filter: filter, grouping: .day, calendar: calendar)
        XCTAssertEqual(report.total.characters, 1)
        XCTAssertEqual(report.total.bursts, 1, "the press at 00:00:00 continues a burst, so the new day counts it")
    }

    func testPerformanceFiltersWeightedRatesAndGroupingKeepTotals() {
        var stats = ClickyStatistics()
        var fast = ClickyPerformanceBucket()
        fast.characters = 10; fast.activeSeconds = 1; fast.presses = 10
        var slow = ClickyPerformanceBucket()
        slow.characters = 100; slow.activeSeconds = 100; slow.presses = 100
        stats.performanceMinutes[Int(date(12).timeIntervalSince1970 / 60)] = fast
        stats.performanceMinutes[Int(date(12, 5).timeIntervalSince1970 / 60)] = slow
        let all = ClickyPerformanceFilter(start: date(0), end: date(23, 59))
        let report = ClickyPerformanceReport(statistics: stats, filter: all, grouping: .fifteenMinutes, calendar: calendar)
        XCTAssertEqual(report.timeline.count, 1)
        XCTAssertEqual(report.total.wordsPerMinute!, 22 * 60 / 101, accuracy: 0.0001)
        XCTAssertEqual(report.hours[12].wordsPerMinute, report.total.wordsPerMinute)
        var excluded = all
        excluded.weekdays = [0]
        XCTAssertEqual(ClickyPerformanceReport(statistics: stats, filter: excluded, grouping: .minute, calendar: calendar).total.presses, 0)
        excluded.weekdays = Set(0..<7)
        excluded.fromHour = 22; excluded.untilHour = 8
        XCTAssertEqual(ClickyPerformanceReport(statistics: stats, filter: excluded, grouping: .minute, calendar: calendar).total.presses, 0)
    }

    func testDictationEstimateUsesRetainedWordConventionAndCanFavorTyping() {
        var totals = ClickyPerformanceBucket()
        totals.characters = 750; totals.corrections = 50; totals.activeSeconds = 180; totals.bursts = 9; totals.sessions = 2
        let estimate = ClickyDictationEstimate(totals: totals, wordsPerMinute: 140, setupPerSession: 3)
        XCTAssertEqual(totals.estimatedWords, 150)
        XCTAssertEqual(totals.estimatedRetainedWords, 140)
        XCTAssertEqual(estimate.speakingSeconds, 60)
        XCTAssertEqual(estimate.setupSeconds, 6)
        XCTAssertEqual(estimate.differenceSeconds, 114)
        totals.activeSeconds = 20
        XCTAssertEqual(ClickyDictationEstimate(totals: totals, wordsPerMinute: 140, setupPerSession: 3).differenceSeconds, -46)
    }

    /// A session starts after a minute without text; minutes past 30 days roll into hours that the long ranges still count.
    func testOldMinutesRollIntoHoursAndLongRangesCountThemOnce() {
        var stats = ClickyStatistics()
        func put(_ minute: Int, characters: Int, seconds: Double) {
            var bucket = ClickyPerformanceBucket()
            bucket.presses = characters; bucket.characters = characters; bucket.activeSeconds = seconds; bucket.bursts = 1
            stats.performanceMinutes[minute] = bucket
        }
        let base = 29_000_000 // a whole hour: 483,333 h 20 min, so use an hour-aligned start below
        let hourStart = (base / 60) * 60
        put(hourStart, characters: 50, seconds: 20)      // starts a session
        put(hourStart + 1, characters: 40, seconds: 15)  // same session
        put(hourStart + 5, characters: 30, seconds: 10)  // a new session after 3 empty minutes
        let recent = hourStart + 40 * 24 * 60
        put(recent, characters: 25, seconds: 9)
        stats.rollUpPerformance(olderThan: recent - 30 * 24 * 60)
        XCTAssertEqual(stats.performanceMinutes.keys.sorted(), [recent], "only minutes inside 30 days stay")
        let hour = stats.performanceHours[hourStart / 60]
        XCTAssertEqual(hour?.characters, 120)
        XCTAssertEqual(hour?.sessions, 2)
        let all = ClickyPerformanceFilter(start: Date(timeIntervalSince1970: 0), end: Date(timeIntervalSince1970: Double(recent + 60) * 60))
        let report = ClickyPerformanceReport(statistics: stats, filter: all, grouping: .week, calendar: calendar)
        XCTAssertEqual(report.total.characters, 145, "hours and minutes are disjoint")
        XCTAssertEqual(report.total.sessions, 3, "two rolled-up sessions and the recent minute's own")
        XCTAssertEqual(report.total.activeSeconds, 54, accuracy: 0.001)
    }

    func testHourlyPerformanceExpiresFromRecordingTimeEvenWithoutOldMinutes() {
        var stats = ClickyStatistics()
        let nowMinute = 30_000_000
        let oldestHour = nowMinute / 60 - 730 * 24
        var bucket = ClickyPerformanceBucket()
        bucket.characters = 5
        stats.performanceHours = [oldestHour - 1: bucket, oldestHour: bucket]
        stats.performanceMinutes[nowMinute] = bucket
        stats.rollUpPerformance(olderThan: nowMinute - 30 * 24 * 60)
        XCTAssertEqual(stats.performanceHours.keys.sorted(), [oldestHour])
        XCTAssertEqual(stats.performanceMinutes.keys.sorted(), [nowMinute])
    }

    func testSessionContinuitySurvivesRollingBoundaryAndReload() throws {
        var stats = ClickyStatistics()
        let horizon = 29_000_000
        var bucket = ClickyPerformanceBucket()
        bucket.characters = 5
        for minute in (horizon - 1)...(horizon + 1) { stats.performanceMinutes[minute] = bucket }
        let filter = ClickyPerformanceFilter(start: Date(timeIntervalSince1970: Double(horizon - 120) * 60),
            end: Date(timeIntervalSince1970: Double(horizon + 120) * 60))
        func sessions(_ statistics: ClickyStatistics) -> Int {
            ClickyPerformanceReport(statistics: statistics, filter: filter, grouping: .hour, calendar: calendar).total.sessions
        }
        XCTAssertEqual(sessions(stats), 1)
        stats.rollUpPerformance(olderThan: horizon)
        XCTAssertEqual(sessions(stats), 1)
        stats = try JSONDecoder().decode(ClickyStatistics.self, from: JSONEncoder().encode(stats))
        XCTAssertEqual(sessions(stats), 1, "the boundary survives saving and loading")
        stats.rollUpPerformance(olderThan: horizon + 1)
        XCTAssertEqual(sessions(stats), 1)
        stats.rollUpPerformance(olderThan: horizon + 2)
        XCTAssertEqual(sessions(stats), 1, "advancing the cutoff never invents another setup")
    }

    func testEachRangeOpensWithAGroupingThatKeepsTheTimelineReadable() {
        XCTAssertEqual(ClickyPerformanceView.grouping(for: "Today"), .fifteenMinutes)
        XCTAssertEqual(ClickyPerformanceView.grouping(for: "7 days"), .hour)
        XCTAssertEqual(ClickyPerformanceView.grouping(for: "90 days"), .day)
        XCTAssertEqual(ClickyPerformanceView.grouping(for: "All kept data"), .week)
        XCTAssertEqual(ClickyRanges.known("All time", allowed: ClickyPerformanceView.ranges), "All kept data",
            "a range saved under the old name still opens")
        XCTAssertTrue(ClickyPerformanceView.ranges.contains("1 year"))
    }

    func testABucketSavedBeforeSessionsLoads() throws {
        let old = #"{"presses":3,"characters":2,"corrections":0,"activeSeconds":1.5,"bursts":1,"carriedBurst":false}"#
        let bucket = try JSONDecoder().decode(ClickyPerformanceBucket.self, from: Data(old.utf8))
        XCTAssertEqual(bucket.characters, 2)
        XCTAssertEqual(bucket.sessions, 0)
    }

    func testPreparedPerformanceReportPreservesTotalsAndRejectsCancellation() async {
        var stats = ClickyStatistics()
        stats.record(keyCode: 0, release: false, at: date(12))
        stats.record(keyCode: 0, release: false, at: date(12).addingTimeInterval(2))
        let filter = ClickyPerformanceFilter(start: date(0), end: date(23, 59))
        let calendar = self.calendar
        let expected = ClickyPerformanceReport(statistics: stats, filter: filter, grouping: .minute, calendar: calendar)
        let prepared = await ClickyPerformanceReport.prepare(statistics: stats, filter: filter, grouping: .minute, calendar: calendar)
        XCTAssertEqual(prepared?.total, expected.total)
        XCTAssertEqual(prepared?.hours, expected.hours)
        XCTAssertEqual(prepared?.weekdays, expected.weekdays)
        XCTAssertEqual(prepared?.timeline.map(\.date), expected.timeline.map(\.date))
        XCTAssertEqual(prepared?.timeline.map(\.totals), expected.timeline.map(\.totals))
        let cancelled = Task {
            withUnsafeCurrentTask { $0?.cancel() }
            return await ClickyPerformanceReport.prepare(statistics: stats, filter: filter, grouping: .minute, calendar: calendar)
        }
        let stale = await cancelled.value
        XCTAssertNil(stale)
    }

    func testPreparedPerformanceReportIsDroppedWhenCancelledWhileTheWorkerRuns() async {
        var stats = ClickyStatistics()
        stats.record(keyCode: 0, release: false, at: date(12))
        let filter = ClickyPerformanceFilter(start: date(0), end: date(23, 59))
        let calendar = self.calendar
        let started = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        let request = Task {
            await ClickyPerformanceReport.prepare(statistics: stats, filter: filter, grouping: .minute, calendar: calendar,
                                                  beforeBuild: {
                started.signal()
                _ = release.wait(timeout: .now() + 5)
            })
        }
        let entered = await withCheckedContinuation { continuation in
            DispatchQueue.global().async {
                continuation.resume(returning: started.wait(timeout: .now() + 5))
            }
        }
        XCTAssertEqual(entered, .success, "the worker must have started before cancellation")
        request.cancel()
        release.signal()
        let stale = await request.value
        XCTAssertNil(stale, "a request cancelled after its worker started must not publish the report")
    }

    func testPerformanceRetentionDoesNotInventLegacyTiming() throws {
        var stats = try JSONDecoder().decode(ClickyStatistics.self, from: Data("{\"presses\":12000}".utf8))
        XCTAssertTrue(stats.performanceMinutes.isEmpty)
        XCTAssertNil(stats.performanceStartedAt)
        let first = date(12)
        stats.record(keyCode: 0, release: false, at: first)
        stats.record(keyCode: 0, release: false, at: first.addingTimeInterval(31 * 86400))
        XCTAssertEqual(stats.performanceMinutes.count, 1)
        XCTAssertEqual(stats.presses, 12002)
    }
}

/// `removePersistentDomain` empties a suite but leaves its plist in ~/Library/Preferences, so every run of these
/// tests used to leave one file per test behind (1,541 by 2026-10-14). Remove the file too.
@MainActor
func disposeIntegrationDefaults(_ defaults: UserDefaults, suite: String) {
    defaults.removePersistentDomain(forName: suite)
    let plist = FileManager.default.homeDirectoryForCurrentUser
        .appendingPathComponent("Library/Preferences/\(suite).plist")
    try? FileManager.default.removeItem(at: plist)
}
