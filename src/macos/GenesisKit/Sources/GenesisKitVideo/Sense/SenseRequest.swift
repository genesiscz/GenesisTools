import AVFoundation
import Foundation
import GenesisKit

/// A part of a movie and the passes that read it into numbers over time, as the command line of a program writes them.
public struct SenseRequest {
    enum Pass: String, CaseIterable {
        case voice, sounds, face, points

        static var names: String { allCases.map(\.rawValue).joined(separator: ",") }
    }

    let movie: URL
    var passes: [Pass] = []
    var fromSec = 0.0
    var toSec = Double.infinity
    var sample: Int?
    var maxLoad = 100.0
    var points: [NamedPoint] = []
    var area: CGRect?

    public static var passNames: String { Pass.names }

    public init?(_ args: [String]) {
        guard let path = args.first, !path.hasPrefix("--"), args.count % 2 == 1 else { return nil }
        movie = URL(fileURLWithPath: path)
        for index in stride(from: 1, to: args.count, by: 2) {
            let value = args[index + 1]
            switch args[index] {
            case "--passes":
                let asked = value.split(separator: ",").map { Pass(rawValue: String($0)) }
                guard asked.allSatisfy({ $0 != nil }) else { return nil }
                passes = asked.compactMap { $0 }
            case "--from":
                guard let sec = Double(value), sec >= 0 else { return nil }
                fromSec = sec
            case "--to":
                guard let sec = Double(value) else { return nil }
                toSec = sec
            case "--sample":
                guard let count = Int(value), (1...100).contains(count) else { return nil }
                sample = count
            case "--points":
                let asked = value.split(separator: ";").map { NamedPoint(String($0)) }
                guard asked.allSatisfy({ $0 != nil }) else { return nil }
                points = asked.compactMap { $0 }
            case "--area":
                let sides = value.split(separator: ",").compactMap { Double($0) }
                guard sides.count == 4, sides[2] > 0, sides[3] > 0 else { return nil }
                area = CGRect(x: sides[0], y: sides[1], width: sides[2], height: sides[3])
            case "--max-load":
                guard let load = Double(value) else { return nil }
                maxLoad = min(100, max(5, load))
            default: return nil
            }
        }
        guard !passes.isEmpty, toSec > fromSec, !passes.contains(.points) || !points.isEmpty else { return nil }
    }

    public func run(_ lines: ScanLines) async throws {
        let started = ContinuousClock.now
        guard FileManager.default.fileExists(atPath: movie.path) else { throw ScanError("there is no movie at \(movie.path)") }
        let asset = AVURLAsset(url: movie), pace = Pace(maxLoad: maxLoad)
        let durationSec = try await asset.load(.duration).seconds
        let size = try await asset.loadTracks(withMediaType: .video).first?.load(.naturalSize) ?? .zero
        guard fromSec < durationSec else { throw ScanError("the movie ends at \(seconds(durationSec)) s") }
        let range = CMTimeRange(start: CMTime(seconds: fromSec, preferredTimescale: 90_000),
                                end: CMTime(seconds: min(toSec, durationSec), preferredTimescale: 90_000))
        lines.write(["type": "movie", "durationSec": seconds(durationSec), "width": Int(size.width), "height": Int(size.height)])
        for pass in passes {
            switch pass {
            // A part that the file lost is filled with silence, else all sound after it stands too early.
            case .voice: try await VoicePass(range: range, lines: lines, pace: pace).run(asset: try await SoundHoles.filled(asset))
            case .sounds: try await SoundsPass(range: range, lines: lines, pace: pace).run(asset: try await SoundHoles.filled(asset))
            case .face:
                let faces = FacePass(range: range, lines: lines, pace: pace)
                _ = if let sample { try await faces.sample(asset: asset, count: sample) } else { try await faces.run(asset: asset) }
            case .points:
                try await PointsPass(named: points, area: area, range: range, lines: lines, pace: pace).run(asset: asset)
            }
        }
        lines.write(["type": "done", "seconds": seconds((ContinuousClock.now - started) / .seconds(1)), "work": pace.spent.mapValues { seconds($0) }])
    }
}
