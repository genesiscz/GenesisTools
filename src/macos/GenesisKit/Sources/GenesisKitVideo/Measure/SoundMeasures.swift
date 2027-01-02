import Foundation

/// Numbers read from the sound, one row every half second. A new measure is one type here and one row in `all`.
protocol SoundMeasure {
    static var names: [String] { get }
    init()
    mutating func add(_ frame: SoundFrame)
    /// The values since the last row, in the order of `names`.
    mutating func row() -> [Double?]
}

enum SoundMeasures {
    static let stepSec = 0.5
    static let all: [any SoundMeasure.Type] = [LevelMeasure.self, PitchMeasure.self, BrightnessMeasure.self, PaceMeasure.self, RepeatMeasure.self]
}

private func middle(_ values: [Double], _ share: Double = 0.5) -> Double? {
    values.isEmpty ? nil : values.sorted()[min(values.count - 1, Int(share * Double(values.count)))]
}

/// How loud it is, and how fast it became loud.
struct LevelMeasure: SoundMeasure {
    static let names = ["db", "peakDb", "onset"]
    private static let riseFrames = 5
    private var levels: [Double] = []
    private var before: [Double] = []

    mutating func add(_ frame: SoundFrame) { levels.append(frame.db) }

    mutating func row() -> [Double?] {
        defer {
            before = Array(levels.suffix(Self.riseFrames))
            levels = []
        }
        guard !levels.isEmpty else { return [nil, nil, nil] }
        let power = levels.reduce(0) { $0 + pow(10, $1 / 10) } / Double(levels.count)
        let line = before + levels
        let rise = line.indices.dropFirst(Self.riseFrames).map { line[$0] - line[$0 - Self.riseFrames] }.max()
        return [10 * log10(max(power, 1e-9)), levels.max(), rise]
    }
}

/// The pitch of the voice: its middle and its top. A shout and a laugh jump up, also when the sound is held at one level.
struct PitchMeasure: SoundMeasure {
    static let names = ["pitch", "pitchTop", "voiced"]
    private var pitches: [Double] = []
    private var count = 0

    mutating func add(_ frame: SoundFrame) {
        count += 1
        if let pitch = frame.pitch { pitches.append(pitch) }
    }

    mutating func row() -> [Double?] {
        defer { (pitches, count) = ([], 0) }
        guard pitches.count >= 4 else { return [nil, nil, count == 0 ? nil : Double(pitches.count) / Double(count)] }
        return [middle(pitches), middle(pitches, 0.9), Double(pitches.count) / Double(count)]
    }
}

/// How bright the voice sounds: its centre, and its upper half against its lower one. Raised effort makes a voice brighter,
/// and no limiter of a stream takes that away as it does with the level.
struct BrightnessMeasure: SoundMeasure {
    static let names = ["bright", "tilt"]
    private var centres: [Double] = [], tilts: [Double] = []

    mutating func add(_ frame: SoundFrame) {
        guard frame.pitch != nil else { return }
        let line = { (hz: Double) in Int(hz / SoundFrames.lineHz) }
        var sum = 0.0, weighted = 0.0, low = 0.0, high = 0.0
        for index in line(100)..<line(5000) {
            let power = Double(frame.power[index]), hz = Double(index) * SoundFrames.lineHz
            sum += power
            weighted += power * hz
            if hz < 1000 { low += power } else { high += power }
        }
        guard sum > 0, low > 0, high > 0 else { return }
        centres.append(weighted / sum)
        tilts.append(10 * log10(high / low))
    }

    mutating func row() -> [Double?] {
        defer { (centres, tilts) = ([], []) }
        return centres.count >= 4 ? [middle(centres), middle(tilts)] : [nil, nil]
    }
}

/// How many syllables begin: the voice band rises by some dB and falls again with each one.
struct PaceMeasure: SoundMeasure {
    static let names = ["syllables"]
    private static let swingDb = 3.0
    private var last: [Double] = []
    private var valley = 0.0, peak = -200.0, rising = false
    private var count = 0

    mutating func add(_ frame: SoundFrame) {
        let from = Int(300 / SoundFrames.lineHz), to = Int(3000 / SoundFrames.lineHz)
        let power = frame.power[from..<to].reduce(0) { $0 + Double($1) }
        last = (last + [10 * log10(max(power, 1e-9))]).suffix(3)
        let level = last.reduce(0, +) / Double(last.count)
        if rising {
            peak = max(peak, level)
            if level < peak - Self.swingDb { (rising, valley) = (false, level) }
        } else {
            valley = min(valley, level)
            if level > valley + Self.swingDb {
                (rising, peak) = (true, level)
                if frame.db > -50, frame.voicing > 0.4 { count += 1 }
            }
        }
    }

    mutating func row() -> [Double?] {
        defer { count = 0 }
        return [Double(count)]
    }
}

/// How much the last three seconds repeat themselves, 0...1, and after how long: "ne ne ne ne", a chant, a rhythmic laugh.
struct RepeatMeasure: SoundMeasure {
    static let names = ["again", "againSec"]
    private static let bands = 16, frames = 150, shortest = 11, longest = 60
    private var past: [[Double]] = []
    private var loud: [Bool] = []

    mutating func add(_ frame: SoundFrame) {
        let edges = (0...Self.bands).map { 150 * pow(4000 / 150, Double($0) / Double(Self.bands)) }
        past.append((0..<Self.bands).map { band in
            let from = Int(edges[band] / SoundFrames.lineHz), to = max(from + 1, Int(edges[band + 1] / SoundFrames.lineHz))
            return 10 * log10(max(1e-7, frame.power[from..<to].reduce(0) { $0 + Double($1) }))
        })
        loud.append(frame.db > -50)
        if past.count > Self.frames {
            past.removeFirst()
            loud.removeFirst()
        }
    }

    mutating func row() -> [Double?] {
        guard past.count == Self.frames, loud.filter({ $0 }).count > Self.frames / 3 else { return [nil, nil] }
        let mean = (0..<Self.bands).map { band in past.reduce(0) { $0 + $1[band] } / Double(Self.frames) }
        let flat = past.map { row in zip(row, mean).map { $0 - $1 } }
        let energy = flat.map { row in row.reduce(0) { $0 + $1 * $1 } }
        let likeness = { (lag: Int) -> Double in
            var shared = 0.0, first = 0.0, second = 0.0
            for index in 0..<(Self.frames - lag) {
                for band in 0..<Self.bands { shared += flat[index][band] * flat[index + lag][band] }
                first += energy[index]
                second += energy[index + lag]
            }
            return shared / max(1e-9, (first * second).squareRoot())
        }
        // The slope down from lag 0 is likeness too, so only a real peak after it counts.
        let all = (Self.shortest - 1...Self.longest + 1).map(likeness)
        let best = all.indices.dropFirst().dropLast().filter { all[$0] > all[$0 - 1] && all[$0] >= all[$0 + 1] }.max { all[$0] < all[$1] }
        guard let best else { return [0, nil] }
        return [max(0, all[best]), Double(best + Self.shortest - 1) / SoundFrames.perSecond]
    }
}
