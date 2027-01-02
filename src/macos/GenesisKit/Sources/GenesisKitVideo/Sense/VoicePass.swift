import AVFoundation
import Foundation

/// The sound of a part of a movie as numbers, 50 times a second: the level, the pitch and how sure the pitch is.
struct VoicePass {
    private static let pieceCount = 500

    let range: CMTimeRange
    let lines: ScanLines
    let pace: Pace

    func run(asset: AVAsset) async throws {
        guard let track = try await asset.loadTracks(withMediaType: .audio).first else { throw ScanError("the movie has no sound") }
        guard let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: SoundFrames.rate, channels: 1, interleaved: false) else {
            throw ScanError("no sound format")
        }
        let frames = try SoundFrames(pitch: .speech)
        var startSec: Double?, sent = 0
        var piece: [SoundFrame] = []
        func send() {
            guard let startSec, !piece.isEmpty else { return }
            lines.write([
                "type": "voice", "stepSec": 1 / SoundFrames.perSecond, "windowSec": SoundFrames.windowSec,
                "fromSec": micro(startSec + Double(sent) / SoundFrames.perSecond + SoundFrames.windowSec / 2),
                "level": piece.map { short($0.db) }, "pitch": piece.map { $0.pitch.map(short) ?? NSNull() as Any }, "sure": piece.map { short($0.voicing) },
            ])
            sent += piece.count
            piece.removeAll(keepingCapacity: true)
        }
        try SoundBlocks.read(asset: asset, track: track, format: format, range: range) { buffer, fromSec in
            startSec = fromSec
            guard let samples = buffer.floatChannelData?[0] else { return }
            pace.work("voice") {
                frames.add(UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength))) { piece.append($0) }
            }
            if piece.count >= Self.pieceCount { send() }
        }
        send()
    }
}
