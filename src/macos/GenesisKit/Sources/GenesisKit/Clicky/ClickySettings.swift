import Foundation

public enum ClickySwitch: String, CaseIterable, Codable, Identifiable {
    case basalt, violet, pebble, paper, honey, ember, cloud
    public var id: String { rawValue }
    public var name: String { rawValue.capitalized }
    public var detail: String {
        switch self {
        case .basalt: return "Deep · firm · resonant"
        case .violet: return "Bright · crisp · tactile"
        case .pebble: return "Rounded · hollow · playful"
        case .paper: return "Dry · soft · textured"
        case .honey: return "Warm · smooth · mellow"
        case .ember: return "Sharp · light · quick"
        case .cloud: return "Gentle · muted · airy"
        }
    }
    var frequency: Double {
        switch self {
        case .basalt: return 190
        case .violet: return 720
        case .pebble: return 380
        case .paper: return 1400
        case .honey: return 280
        case .ember: return 980
        case .cloud: return 460
        }
    }
    var decay: Double {
        switch self {
        case .basalt: return 0.027
        case .violet: return 0.014
        case .pebble: return 0.035
        case .paper: return 0.010
        case .honey: return 0.022
        case .ember: return 0.008
        case .cloud: return 0.019
        }
    }
}

public struct ClickyPreferences: Codable, Equatable {
    public var selectedSwitch: ClickySwitch = .basalt
    public var selectedPack: ClickyPackReference?
    public var volume: Double = 0.45
    public var releaseSounds = true
    public var randomizedPitch = true
    /// How far Randomized pitch moves each sound, as a fraction either way (0.04 = ±4%), for the built-in sounds and
    /// packs alike. 4% sits between the old 5% of the built-in sounds and the 3% packs got first.
    public var pitchRange: Double = 0.04
    public static let pitchRangeLimits: ClosedRange<Double> = 0.005...0.15
    public var spatialAudio = true
    public var repeatSounds = false
    /// F1 to F20 and the fn (Globe) key make no sound and count in no statistics: they start shortcuts and dictation
    /// (Wispr Flow holds fn), they are not typing (Martin, 2026-10-28).
    public var ignoreFunctionKeys = true
    public var quietHours = false
    public var quietStart = 22 * 60
    public var quietEnd = 8 * 60
    public var excludedApplications: [String] = []
    public var visualizer = true
    public var notifications = false
    public var collectStats = true
    public var reduceMotion = false
    public var reduceTransparency = false
    /// The output Clicky plays on; nil follows the system output (and its rules).
    public var outputDeviceUID: String?
    public var outputDeviceName: String?
    public var outputRules: [ClickyOutputRule] = []
    /// Offer another output when the one Clicky plays on is late by more than `delayWarningMilliseconds`.
    public var delayWarning = true
    public var delayWarningMilliseconds = 150
    /// Zero keeps the prompt visible until dismissed.
    public var delayPromptSeconds = 45
    /// Outputs the user chose to keep although they are late: never offered again.
    public var delayAcceptedUIDs: [String] = []
    /// No click sound while Clicky's output is Bluetooth: each start of the sound claims the headphones for this Mac in
    /// Smart Routing ("Hijack" in audioaccessoryd), which can pull AirPods away from an iPhone while you type. Off by
    /// default: the engine pauses instead of stopping, so it claims the route about once per 10 min, not per burst.
    /// (Named `muteOnBluetooth` so the `silentOnBluetooth: true` that one build saved as its default is not read back.)
    public var muteOnBluetooth = false
    /// Seconds the paused sound engine keeps the output after the last click before it stops and gives it back; 0 never
    /// stops it. Never is the default: paused, the engine used 0.007% CPU over 60 s, held no sleep assertion and no
    /// Smart Routing session (running: 2.2% CPU, a coreaudiod PreventUserIdleSystemSleep, and a session), 2026-10-27.
    public var releaseOutputSeconds = 0
    /// Seconds the engine keeps running after the last click before it pauses. 30 s by default: a pause in typing
    /// shorter than that no longer claims Bluetooth headphones again on the next key.
    public var pauseAfterSeconds = 30
    /// The wake word (Flow/Wake). Off by default.
    public var wakeWord = WakeSettings()

    public init() {}

    /// Every key is optional, so preferences saved by an older build keep their values and take the new defaults.
    public init(from decoder: Decoder) throws {
        self.init()
        let values = try decoder.container(keyedBy: CodingKeys.self)
        func read<T: Decodable>(_ key: CodingKeys, into field: inout T) throws {
            if let value = try values.decodeIfPresent(T.self, forKey: key) { field = value }
        }
        try read(.selectedSwitch, into: &selectedSwitch)
        selectedPack = try values.decodeIfPresent(ClickyPackReference.self, forKey: .selectedPack)
        try read(.volume, into: &volume)
        try read(.releaseSounds, into: &releaseSounds)
        try read(.randomizedPitch, into: &randomizedPitch)
        try read(.pitchRange, into: &pitchRange)
        pitchRange = min(max(pitchRange, Self.pitchRangeLimits.lowerBound), Self.pitchRangeLimits.upperBound)
        try read(.spatialAudio, into: &spatialAudio)
        try read(.repeatSounds, into: &repeatSounds)
        try read(.ignoreFunctionKeys, into: &ignoreFunctionKeys)
        try read(.quietHours, into: &quietHours)
        try read(.quietStart, into: &quietStart)
        try read(.quietEnd, into: &quietEnd)
        try read(.excludedApplications, into: &excludedApplications)
        try read(.visualizer, into: &visualizer)
        try read(.notifications, into: &notifications)
        try read(.collectStats, into: &collectStats)
        try read(.reduceMotion, into: &reduceMotion)
        try read(.reduceTransparency, into: &reduceTransparency)
        outputDeviceUID = try values.decodeIfPresent(String.self, forKey: .outputDeviceUID)
        outputDeviceName = try values.decodeIfPresent(String.self, forKey: .outputDeviceName)
        try read(.outputRules, into: &outputRules)
        try read(.delayWarning, into: &delayWarning)
        try read(.delayWarningMilliseconds, into: &delayWarningMilliseconds)
        try read(.delayPromptSeconds, into: &delayPromptSeconds)
        try read(.delayAcceptedUIDs, into: &delayAcceptedUIDs)
        try read(.muteOnBluetooth, into: &muteOnBluetooth)
        try read(.releaseOutputSeconds, into: &releaseOutputSeconds)
        try read(.pauseAfterSeconds, into: &pauseAfterSeconds)
        try read(.wakeWord, into: &wakeWord)
    }

    public mutating func normalize() {
        volume = volume.isFinite ? min(1, max(0, volume)) : 0.45
        quietStart = min(1439, max(0, quietStart))
        quietEnd = min(1439, max(0, quietEnd))
        excludedApplications = Array(Set(excludedApplications.filter { !$0.isEmpty })).sorted()
        delayWarningMilliseconds = min(5000, max(20, delayWarningMilliseconds))
        delayPromptSeconds = min(300, max(0, delayPromptSeconds))
        releaseOutputSeconds = releaseOutputSeconds <= 0 ? 0 : min(3600, max(3, releaseOutputSeconds))
        pauseAfterSeconds = min(600, max(1, pauseAfterSeconds))
        wakeWord.normalize()
    }

    public func isQuiet(at date: Date, calendar: Calendar = .current) -> Bool {
        guard quietHours, quietStart != quietEnd else { return false }
        let parts = calendar.dateComponents([.hour, .minute], from: date)
        let minute = (parts.hour ?? 0) * 60 + (parts.minute ?? 0)
        if quietStart < quietEnd {
            return minute >= quietStart && minute < quietEnd
        }
        return minute >= quietStart || minute < quietEnd
    }

    public static func clockTime(minute: Int, on date: Date = Date(), calendar: Calendar = .current) -> Date {
        calendar.date(bySettingHour: minute / 60, minute: minute % 60, second: 0, of: date) ?? date
    }

    public func nextQuietBoundary(after date: Date, calendar: Calendar = .current) -> Date? {
        guard quietHours, quietStart != quietEnd else { return nil }
        return [quietStart, quietEnd].compactMap { minute in
            calendar.nextDate(
                after: date, matching: DateComponents(hour: minute / 60, minute: minute % 60),
                matchingPolicy: .nextTime)
        }.min()
    }
}

public struct ClickyStatistics: Codable, Equatable, Sendable {
    public var presses: Int = 0
    public var releases: Int = 0
    public var sessions: Int = 0
    public var startedAt: Date = Date()
    public var historyStartedAt: Date?
    public var minutes: [Int: ClickyActivityBucket] = [:]
    public var hours: [Int: ClickyActivityBucket] = [:]
    public var days: [Int: ClickyActivityBucket] = [:]
    public var keys: [Int: Int] = [:]
    public var performanceMinutes: [Int: ClickyPerformanceBucket] = [:]
    /// Hourly totals of the minutes older than `performanceMinuteDays`, kept for `performanceHourDays`.
    public var performanceHours: [Int: ClickyPerformanceBucket] = [:]
    public var performanceStartedAt: Date?
    var lastTypingAt: Date?
    private var latestMinute = 0
    private var prunedHour: Int?
    public init() {}

    private enum CodingKeys: String, CodingKey {
        case presses, releases, sessions, startedAt, historyStartedAt, minutes, hours, days, keys
        case performanceMinutes, performanceHours, performanceStartedAt
    }

    public init(from decoder: Decoder) throws {
        let values = try decoder.container(keyedBy: CodingKeys.self)
        presses = try values.decodeIfPresent(Int.self, forKey: .presses) ?? 0
        releases = try values.decodeIfPresent(Int.self, forKey: .releases) ?? 0
        sessions = try values.decodeIfPresent(Int.self, forKey: .sessions) ?? 0
        startedAt = try values.decodeIfPresent(Date.self, forKey: .startedAt) ?? Date()
        historyStartedAt = try values.decodeIfPresent(Date.self, forKey: .historyStartedAt)
        minutes = try values.decodeIfPresent([Int: ClickyActivityBucket].self, forKey: .minutes) ?? [:]
        hours = try values.decodeIfPresent([Int: ClickyActivityBucket].self, forKey: .hours) ?? [:]
        days = try values.decodeIfPresent([Int: ClickyActivityBucket].self, forKey: .days) ?? [:]
        keys = try values.decodeIfPresent([Int: Int].self, forKey: .keys) ?? [:]
        performanceMinutes = try values.decodeIfPresent([Int: ClickyPerformanceBucket].self, forKey: .performanceMinutes) ?? [:]
        performanceHours = try values.decodeIfPresent([Int: ClickyPerformanceBucket].self, forKey: .performanceHours) ?? [:]
        performanceStartedAt = try values.decodeIfPresent(Date.self, forKey: .performanceStartedAt)
        latestMinute = minutes.keys.max() ?? 0
    }

    public static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.presses == rhs.presses && lhs.releases == rhs.releases && lhs.sessions == rhs.sessions
            && lhs.startedAt == rhs.startedAt && lhs.historyStartedAt == rhs.historyStartedAt
            && lhs.minutes == rhs.minutes && lhs.hours == rhs.hours && lhs.days == rhs.days && lhs.keys == rhs.keys
            && lhs.performanceMinutes == rhs.performanceMinutes && lhs.performanceHours == rhs.performanceHours
            && lhs.performanceStartedAt == rhs.performanceStartedAt
    }

    public mutating func record(keyCode: UInt16, release: Bool, at date: Date = Date(), calendar: Calendar = .current,
        shortcut: Bool = false) {
        let minute = Int(floor(date.timeIntervalSince1970 / 60))
        let hour = Int(floor(date.timeIntervalSince1970 / 3600))
        let day = Int(calendar.startOfDay(for: date).timeIntervalSince1970)
        if historyStartedAt == nil { historyStartedAt = date }
        if release { releases += 1 } else { presses += 1; keys[Int(keyCode), default: 0] += 1 }
        if !release { recordPerformance(keyCode: keyCode, shortcut: shortcut, at: date) }
        minutes[minute, default: ClickyActivityBucket()].record(release: release)
        hours[hour, default: ClickyActivityBucket()].record(release: release)
        days[day, default: ClickyActivityBucket()].record(release: release)
        latestMinute = max(latestMinute, minute)
        let retentionHour = latestMinute / 60
        if prunedHour != retentionHour {
            minutes = minutes.filter { $0.key >= latestMinute - 30 * 24 * 60 }
            rollUpPerformance(olderThan: latestMinute - Self.performanceMinuteDays * 24 * 60)
            hours = hours.filter { $0.key >= retentionHour - 366 * 24 }
            let oldestDay = calendar.date(byAdding: .day, value: -730, to: date) ?? date
            days = days.filter { $0.key >= Int(oldestDay.timeIntervalSince1970) }
            prunedHour = retentionHour
        }
    }
}

public enum ClickyEventPolicy {
    public static func accepts(
        enabled: Bool, secureInput: Bool, sleeping: Bool, quiet: Bool,
        excluded: Bool, repeated: Bool, repeatSounds: Bool
    ) -> Bool {
        enabled && !secureInput && !sleeping && !quiet && !excluded && (!repeated || repeatSounds)
    }

    /// F1 to F20 (kVK_F1 … kVK_F20), fn (kVK_Function, 63) and the Globe key of newer Apple keyboards (179).
    public static let functionKeyCodes: Set<UInt16> = [
        122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80, 90, 63, 179,
    ]

    public static func isFunctionKey(_ keyCode: UInt16) -> Bool { functionKeyCodes.contains(keyCode) }

    public static func pan(keyCode: UInt16) -> Float {
        let rows: [[UInt16]] = [
            [50, 18, 19, 20, 21, 23, 22, 26, 28, 25, 29, 27, 24, 51],
            [48, 12, 13, 14, 15, 17, 16, 32, 34, 31, 35, 33, 30, 42],
            [57, 0, 1, 2, 3, 5, 4, 38, 40, 37, 41, 39, 36],
            [56, 6, 7, 8, 9, 11, 45, 46, 43, 47, 44, 60],
        ]
        for row in rows {
            if let index = row.firstIndex(of: keyCode) {
                return Float(index) / Float(row.count - 1) * 1.5 - 0.75
            }
        }
        return 0
    }
}

struct ClickyKeyTransition: Equatable {
    let release: Bool
    let countsPress: Bool
}

struct ClickyInputState {
    private var held: Set<UInt16> = []

    mutating func clear() { held.removeAll() }

    mutating func transition(keyCode: UInt16, release: Bool, repeated: Bool, repeatSounds: Bool) -> ClickyKeyTransition?
    {
        if release {
            guard held.remove(keyCode) != nil else { return nil }
            return ClickyKeyTransition(release: true, countsPress: false)
        }
        if repeated {
            guard repeatSounds, held.contains(keyCode) else { return nil }
            return ClickyKeyTransition(release: false, countsPress: false)
        }
        guard held.insert(keyCode).inserted else { return nil }
        return ClickyKeyTransition(release: false, countsPress: true)
    }
}
