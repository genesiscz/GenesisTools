import Foundation

/// What a sound looks like: how loud each band is, fifty times a second. It is enough to find the sound again and not to
/// play it.
struct SoundPrint {
    static let bands = 24
    static let shortestSec = 0.3, longestSec = 4.0
    private static let lowHz = 180.0, highHz = 7200.0
    /// The bytes of a print: the mean level is 128, and a step is half a dB.
    private static let stepsPerDb = 2.0

    let id: String
    let frames: Int
    /// Frame after frame, `bands` values each, in dB against the mean of the whole print.
    let cells: [Float]

    /// The bands of one frame, in dB.
    static func bandLevels(_ frame: SoundFrame) -> [Float] {
        (0..<bands).map { band in
            let edge = { (index: Int) in lowHz * pow(highHz / lowHz, Double(index) / Double(bands)) }
            let from = Int(edge(band) / SoundFrames.lineHz), to = max(from + 1, Int(edge(band + 1) / SoundFrames.lineHz))
            let power = frame.power[from..<min(to, frame.power.count)].reduce(0) { $0 + Double($1) }
            return Float(10 * log10(max(1e-7, power)))
        }
    }

    /// Makes a print of a stretch of sound.
    init(id: String, levels: [[Float]]) {
        self.id = id
        frames = levels.count
        let all = levels.flatMap { $0 }, mean = all.reduce(0, +) / Float(max(1, all.count))
        cells = all.map { $0 - mean }
    }

    /// The usual level of each band. What a band has all the time (a hum, the room) says nothing about the sound.
    var middles: [Float] {
        (0..<Self.bands).map { band in stride(from: band, to: cells.count, by: Self.bands).map { cells[$0] }.sorted()[frames / 2] }
    }

    init?(id: String, text: String) {
        guard let data = Data(base64Encoded: text), !data.isEmpty, data.count % Self.bands == 0 else { return nil }
        self.id = id
        frames = data.count / Self.bands
        cells = data.map { Float((Double($0) - 128) / Self.stepsPerDb) }
    }

    var text: String {
        Data(cells.map { UInt8(clamping: Int((Double($0) * Self.stepsPerDb).rounded()) + 128) }).base64EncodedString()
    }
}

/// Listens for sounds that a game always plays the same way.
struct KnownSounds {
    /// The parts of a print that stand out are compared; what is quiet in it is filled by voices and music.
    private static let loudestShare = 0.4
    private static let everyFrames = 2

    private struct Wanted {
        let print: SoundPrint
        /// The usual level of each band in the print, which is taken off both sides.
        let middles: [Float]
        /// The cells that are compared, and their values without their mean, scaled to a length of one.
        let places: [Int]
        let shape: [Float]
    }

    private let wanted: [Wanted]
    private let longest: Int
    private var past: [[Float]] = []
    private var count = 0
    private var best: [Double?]
    private var columns: [[Double?]]

    init(_ prints: [SoundPrint]) {
        wanted = prints.map { sound in
            let middles = sound.middles
            let cells = sound.cells.enumerated().map { $1 - middles[$0 % SoundPrint.bands] }
            let count = max(SoundPrint.bands, Int(Double(cells.count) * Self.loudestShare))
            let places = Array(cells.indices.sorted { cells[$0] > cells[$1] }.prefix(count)).sorted()
            return Wanted(print: sound, middles: middles, places: places, shape: Self.unit(places.map { cells[$0] }))
        }
        longest = prints.map(\.frames).max() ?? 0
        best = Array(repeating: nil, count: prints.count)
        columns = Array(repeating: [], count: prints.count)
    }

    private static func unit(_ values: [Float]) -> [Float] {
        let mean = values.reduce(0, +) / Float(max(1, values.count))
        let centred = values.map { $0 - mean }
        let length = centred.reduce(0) { $0 + $1 * $1 }.squareRoot()
        return length > 0 ? centred.map { $0 / length } : centred
    }

    mutating func add(_ frame: SoundFrame) {
        guard !wanted.isEmpty else { return }
        past.append(SoundPrint.bandLevels(frame))
        if past.count > longest { past.removeFirst() }
        count += 1
        if count % Self.everyFrames == 0 {
            for (index, sound) in wanted.enumerated() where past.count >= sound.print.frames {
                let start = past.count - sound.print.frames
                let own = Self.unit(sound.places.map { place in
                    let band = place % SoundPrint.bands
                    return past[start + place / SoundPrint.bands][band] - sound.middles[band]
                })
                let likeness = zip(own, sound.shape).reduce(Float(0)) { $0 + $1.0 * $1.1 }
                best[index] = max(best[index] ?? 0, Double(max(0, likeness)))
            }
        }
        guard count % Int(SoundMeasures.stepSec * SoundFrames.perSecond) == 0 else { return }
        for index in wanted.indices {
            columns[index].append(best[index])
            best[index] = nil
        }
    }

    /// A sound is recognised when it is over, so its track starts by its length earlier.
    var tracks: [MeasureTrack] {
        zip(wanted, columns).map { sound, values in
            MeasureTrack(name: "known.\(sound.print.id)", fromSec: -Double(sound.print.frames) / SoundFrames.perSecond,
                         stepSec: SoundMeasures.stepSec, values: values)
        }
    }
}
