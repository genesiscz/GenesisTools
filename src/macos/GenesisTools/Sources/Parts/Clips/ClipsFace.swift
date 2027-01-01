import Foundation
import GenesisToolsHost

// GenesisTools --clips-scan --movie <file> [--sensors webcam,head,text,sound,beat] [--fps <n>] [--text-every <s>]
//   [--languages cs-CZ,en-US] [--webcam-box x,y,width,height] [--max-load <percent>]
//   [--sensors matte --matte <file.json> --matte-spans from,to,x,y,width,height;...]
//   [--sensors cutout --cutout <dir> [--cutout-at <sec>] [--webcam-box x,y,width,height]]
//   [--sensors track --track-at x,y,sec [--track-size <share of the height>] [--track-for <seconds>]]
//   Reads one short movie with Apple's on-device models and prints JSON lines: a "movie" line, one "fact" line per
//   finding (the facts of src/clips/lib/facts.ts), "progress" lines and a "done" line, or one "error" line and exit 1.
//   [--sensors voice --voice <file.m4a>]
//   The sensor "voice" writes the voice of the clip without its music as a sound file, only when it is named. A sound
//   file as --movie answers its beats.
//   The sensor "cutout" runs only when it is named: without --cutout-at it prints a "reading" line for each sampled
//   face, with it it writes the person of that frame as a transparent PNG per model into <dir>.
//   The sensor "track" runs only when it is named: it follows the thing under that point.
//   [--sensors listen [--sounds <file.json>]] [--sensors print --print-of id,from,to]
//   [--sensors watch --measures face,hand,stir,words,zones,sheet [--windows x,y,w,h;...] [--zones id:x,y,w,h;...] [--faces-per-sec <n>]]
//   The sensors "listen" and "watch" run only when they are named: they read a part of a whole recording and answer
//   numbers and no facts, "track" lines and "frame" lines (Sensors/Measure).
//   The sensor "matte" runs only when it is named: it writes the person of the clip as a grey movie beside <file.json>.
//   No window, and one model request at a time.
package func runClipsScan(_ args: [String]) -> Never {
    let lines = ScanLines()
    guard let request = ScanRequest(args) else {
        lines.write(["type": "error", "error": "--clips-scan needs --movie <file>; sensors: \(ScanRequest.Sensor.names)"])
        exit(64)
    }

    Task.detached(priority: .utility) {
        do {
            try await ClipsScan(request: request, lines: lines).run()
            exit(0)
        } catch {
            HubPerf.log("clips.scan failed: \(error.localizedDescription)")
            lines.write(["type": "error", "error": error.localizedDescription])
            exit(1)
        }
    }
    dispatchMain()
}

struct ScanRequest {
    enum Sensor: String, CaseIterable {
        case webcam, head, text, motion, sound, beat, matte, voice, track, listen, watch, print, cutout

        static var names: String { allCases.map(\.rawValue).joined(separator: ", ") }
    }

    var movie: URL
    var sensors = Set(Sensor.allCases).subtracting([.matte, .voice, .track, .listen, .watch, .print, .cutout])
    var fps = 5.0
    var textEverySec = 1.0
    var languages = ["cs-CZ", "en-US"]
    /// The streamer's webcam box from an earlier clip, 0...1 from the top left.
    var knownBox: CGRect?
    var matte: URL?
    var matteSpans: [MatteSensor.Span] = []
    var voice: URL?
    var cutout: URL?
    var cutoutAt: Double?
    var seed: ObjectSensor.Seed?
    var watch = WatchRequest()
    /// For "listen": the sounds to listen for. For "print": the stretch that one is made of.
    var prints: [SoundPrint] = []
    var printOf: (id: String, fromSec: Double, toSec: Double)?
    /// Percent of the time a model or the decoder may work; the rest of it the scan sleeps.
    var maxLoad = 100.0

    init?(_ args: [String]) {
        var movie: String?
        var size: Double?, forSec: Double?
        var index = 0
        while index + 1 < args.count {
            let value = args[index + 1]
            switch args[index] {
            case "--movie": movie = value
            case "--sensors":
                let asked = value.split(separator: ",").map { Sensor(rawValue: String($0)) }
                guard !asked.isEmpty, asked.allSatisfy({ $0 != nil }) else { return nil }
                sensors = Set(asked.compactMap { $0 })
            case "--fps": fps = min(30, max(0.5, Double(value) ?? fps))
            case "--text-every": textEverySec = max(0.2, Double(value) ?? textEverySec)
            case "--languages": languages = value.split(separator: ",").map(String.init)
            case "--max-load": maxLoad = min(100, max(5, Double(value) ?? maxLoad))
            case "--webcam-box":
                guard let sides = numberFields(Substring(value), count: 4) else { return nil }
                knownBox = CGRect(x: sides[0], y: sides[1], width: sides[2], height: sides[3])
            case "--track-at":
                guard let numbers = numberFields(Substring(value), count: 3), (0...1).contains(numbers[0]), (0...1).contains(numbers[1]), numbers[2] >= 0 else { return nil }
                seed = .init(x: numbers[0], y: numbers[1], atSec: numbers[2])
            case "--sounds":
                // A file, because a print has some thousand letters: {"<id>": "<print>"}.
                guard let data = try? Data(contentsOf: URL(fileURLWithPath: value)),
                      let texts = try? JSONDecoder().decode([String: String].self, from: data) else { return nil }
                prints = texts.sorted { $0.key < $1.key }.compactMap { SoundPrint(id: $0.key, text: $0.value) }
                guard prints.count == texts.count else { return nil }
            case "--print-of":
                let parts = value.split(separator: ",")
                guard parts.count == 3, let from = Double(parts[1]), let to = Double(parts[2]), to > from else { return nil }
                printOf = (String(parts[0]), from, to)
            case "--measures": watch.measures = value.split(separator: ",").map(String.init)
            // One that does not read fails the request: a scan of fewer regions would look like one of all of them.
            case "--windows":
                let parts = value.split(separator: ";")
                watch.windows = parts.compactMap { CGRect(sides: $0) }
                guard watch.windows.count == parts.count else { return nil }
            case "--zones":
                let parts = value.split(separator: ";")
                watch.zones = parts.compactMap(Zone.init)
                guard watch.zones.count == parts.count else { return nil }
            case "--faces-per-sec": watch.facesPerSec = min(30, max(0.1, Double(value) ?? watch.facesPerSec))
            case "--track-size": size = Double(value)
            case "--track-for": forSec = Double(value)
            case "--matte": matte = URL(fileURLWithPath: value)
            case "--voice": voice = URL(fileURLWithPath: value)
            case "--cutout": cutout = URL(fileURLWithPath: value)
            case "--cutout-at":
                guard let at = Double(value), at >= 0 else { return nil }
                cutoutAt = at
            case "--matte-spans":
                for part in value.split(separator: ";") {
                    guard let numbers = numberFields(part, count: 6), numbers[1] > numbers[0] else { return nil }
                    matteSpans.append(.init(fromSec: numbers[0], toSec: numbers[1],
                                            box: CGRect(x: numbers[2], y: numbers[3], width: numbers[4], height: numbers[5])))
                }
            default: return nil
            }
            index += 2
        }
        guard index == args.count, let movie, !sensors.contains(.matte) || matte != nil,
              !sensors.contains(.voice) || voice != nil,
              !sensors.contains(.cutout) || cutout != nil,
              !sensors.contains(.track) || seed != nil,
              !sensors.contains(.print) || printOf != nil else { return nil }
        if let size { seed?.size = min(0.9, max(0.02, size)) }
        if let forSec { seed?.forSec = min(60, max(0.5, forSec)) }
        self.movie = URL(fileURLWithPath: movie)
    }
}

/// JSON lines on stdout, each written whole.
final class ScanLines: @unchecked Sendable {
    private let lock = NSLock()

    func write(_ line: [String: Any]) {
        guard var data = try? JSONSerialization.data(withJSONObject: line, options: [.sortedKeys, .withoutEscapingSlashes]) else { return }
        data.append(0x0A)
        lock.withLock { AnswerPipe.write(data) }
    }

    func fact(_ kind: String, _ fields: [String: Any]) {
        write(["type": "fact", "fact": fields.merging(["kind": kind]) { own, _ in own }])
    }
}

/// Keeps the scan under its share of the machine: after `busy` seconds of work it sleeps for the rest of the share. It
/// also counts where the time went.
final class Pace {
    let maxLoad: Double
    private(set) var spent: [String: Double] = [:]

    init(maxLoad: Double) { self.maxLoad = maxLoad }

    func restSeconds(afterBusy busy: Double, isFirst: Bool = false) -> Double {
        guard maxLoad < 100 else { return 0 }
        let share = busy * (100 / maxLoad - 1)
        // The first call of a model loads it for up to a minute; a rest of that length would only look like a hang.
        return isFirst ? min(2, share) : share
    }

    func work<T>(_ stage: String, _ body: () throws -> T) rethrows -> T {
        let start = ContinuousClock.now
        let result = try body()
        let busy = (ContinuousClock.now - start) / .seconds(1)
        let isFirst = spent[stage] == nil
        spent[stage, default: 0] += busy
        let rest = restSeconds(afterBusy: busy, isFirst: isFirst)
        if rest > 0 { Thread.sleep(forTimeInterval: rest) }
        return result
    }
}

/// Exactly `count` finite numbers between commas; a field that is empty or no number spoils them all.
private func numberFields(_ text: Substring, count: Int) -> [Double]? {
    let fields = text.split(separator: ",", omittingEmptySubsequences: false)
    let numbers = fields.compactMap { Double($0) }.filter(\.isFinite)
    return fields.count == count && numbers.count == count ? numbers : nil
}

extension CGRect {
    /// "x,y,width,height" as the options write it.
    init?(sides text: Substring) {
        guard let sides = numberFields(text, count: 4), sides[2] > 0, sides[3] > 0 else { return nil }
        self.init(x: sides[0], y: sides[1], width: sides[2], height: sides[3])
    }

    /// The facts' JSON shape: 0...1 from the top left, kept inside the picture.
    var boxFields: [String: Double] {
        let inside = intersection(CGRect(x: 0, y: 0, width: 1, height: 1))
        guard !inside.isNull else { return ["x": 0, "y": 0, "width": 0, "height": 0] }
        let round = { (value: CGFloat) in (Double(value) * 10_000).rounded() / 10_000 }
        return ["x": round(inside.minX), "y": round(inside.minY), "width": round(inside.width), "height": round(inside.height)]
    }

    /// A Vision box (y from the bottom) counted from the top.
    var fromTop: CGRect { CGRect(x: minX, y: 1 - maxY, width: width, height: height) }

    func overlap(_ other: CGRect) -> Double {
        let shared = intersection(other)
        guard !shared.isNull else { return 0 }
        let both = width * height + other.width * other.height - shared.width * shared.height
        return both > 0 ? shared.width * shared.height / both : 0
    }
}

func seconds(_ value: Double) -> Double { (max(0, value) * 1000).rounded() / 1000 }
