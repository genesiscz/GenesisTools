import AVFoundation
import CoreImage
import CryptoKit
import XCTest
@testable import GenesisToolsRecorder

final class RecorderLayersRenderTests: XCTestCase {
    private let side = 64
    private let durationUs: Int64 = 1_000_000

    private func folder() throws -> URL {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("render-layers-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        addTeardownBlock { try FileManager.default.removeItem(at: url) }
        return url
    }

    private func movie(_ url: URL, levels: [UInt8], ticks: [Int]? = nil) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: side, AVVideoHeightKey: side,
            AVVideoCompressionPropertiesKey: [AVVideoAllowFrameReorderingKey: false],
        ])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: nil)
        writer.add(input)
        guard writer.startWriting() else {
            throw writer.error ?? NSError(domain: "RecorderLayersRenderTests", code: 1,
                                           userInfo: [NSLocalizedDescriptionKey: "Could not start writing \(url.lastPathComponent)"])
        }
        writer.startSession(atSourceTime: .zero)
        for (index, level) in levels.enumerated() {
            try await input.waitUntilReady()
            var raw: CVPixelBuffer?
            CVPixelBufferCreate(nil, side, side, kCVPixelFormatType_32BGRA, nil, &raw)
            let buffer = try XCTUnwrap(raw)
            CVPixelBufferLockBaseAddress(buffer, [])
            let base = try XCTUnwrap(CVPixelBufferGetBaseAddress(buffer)).assumingMemoryBound(to: UInt32.self)
            let stride = CVPixelBufferGetBytesPerRow(buffer) / MemoryLayout<UInt32>.stride
            let pixel = 0xff00_0000 | UInt32(level) * 0x01_01_01
            for row in 0..<side {
                for col in 0..<side { base[row * stride + col] = pixel }
            }
            CVPixelBufferUnlockBaseAddress(buffer, [])
            let tick = ticks?[index] ?? index
            XCTAssertTrue(adaptor.append(buffer, withPresentationTime: CMTime(value: Int64(tick), timescale: 10)))
        }
        writer.endSession(atSourceTime: CMTime(value: Int64((ticks?.last ?? levels.count - 1) + 1), timescale: 10))
        input.markAsFinished()
        await writer.finishWriting()
        XCTAssertEqual(writer.status, .completed, writer.error?.localizedDescription ?? "")
    }

    private func tone(_ url: URL, frequencies: [Double]) throws {
        let format = try XCTUnwrap(AVAudioFormat(standardFormatWithSampleRate: 48_000, channels: 1))
        let file = try AVAudioFile(forWriting: url, settings: format.settings)
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 48_000))
        pcm.frameLength = 48_000
        let samples = try XCTUnwrap(pcm.floatChannelData?[0])
        for i in 0..<48_000 {
            let t = 2 * Double.pi * Double(i) / 48_000
            samples[i] = Float(frequencies.reduce(0) { $0 + 0.1 * sin($1 * t) })
        }
        try file.write(from: pcm)
    }

    private func source(in dir: URL, mixed: Bool = false) async throws -> EditProject {
        var url = dir.appendingPathComponent("screen.mov")
        try await movie(url, levels: Array(repeating: 24, count: 10))
        if mixed {
            let wav = dir.appendingPathComponent("mix.wav")
            try tone(wav, frequencies: [220, 660])
            let media = AVMutableComposition()
            let picture = AVURLAsset(url: url), sound = AVURLAsset(url: wav)
            for (asset, kind) in [(picture, AVMediaType.video), (sound, .audio)] {
                let tracks = try await asset.loadTracks(withMediaType: kind)
                let track = try XCTUnwrap(tracks.first)
                let output = try XCTUnwrap(media.addMutableTrack(withMediaType: kind, preferredTrackID: kCMPersistentTrackID_Invalid))
                try output.insertTimeRange(CMTimeRange(start: .zero, duration: EditRenderer.us(durationUs)), of: track, at: .zero)
            }
            url = dir.appendingPathComponent("proxy.mov")
            let export = try XCTUnwrap(AVAssetExportSession(asset: media, presetName: AVAssetExportPresetPassthrough))
            export.outputURL = url
            export.outputFileType = .mov
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                export.exportAsynchronously { done.resume() }
            }
            XCTAssertEqual(export.status, .completed, export.error?.localizedDescription ?? "")
        }
        return .whole(video: url.path, durationUs: durationUs, width: side, height: side, cursor: nil, recording: nil)
    }

    private func render(_ edit: EditProject) async throws -> EditRenderer.Rendered {
        try await EditRenderer.render(project: edit, asset: AVURLAsset(url: URL(fileURLWithPath: edit.source.video)),
                                      zoom: ZoomState(project: edit, cursor: nil), maxHeight: side)
    }

    private func pixels(_ rendered: EditRenderer.Rendered, atUs us: Int64) async throws -> Data {
        let generator = AVAssetImageGenerator(asset: rendered.composition)
        generator.videoComposition = rendered.videoComposition
        generator.requestedTimeToleranceBefore = .zero
        generator.requestedTimeToleranceAfter = .zero
        let (image, _) = try await generator.image(at: EditRenderer.us(us))
        XCTAssertEqual(image.width, side)
        XCTAssertEqual(image.height, side)
        var data = Data(count: image.width * image.height * 4)
        try data.withUnsafeMutableBytes { raw in
            let context = try XCTUnwrap(CGContext(data: raw.baseAddress, width: image.width, height: image.height,
                                                  bitsPerComponent: 8, bytesPerRow: image.width * 4,
                                                  space: CGColorSpaceCreateDeviceRGB(),
                                                  bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        }
        return data
    }

    /// A clip's layout covers the canvas with layers that show parts of the movie; an arrow, a box or a circle of the movie
    /// shows wherever its part of the movie shows (it was drawn only under the layers, so a clip never showed one).
    func testAMarkShowsOnTheLayersThatShowTheMovie() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        var layer = EditProject.MediaLayer(id: "whole", kind: .video, file: URL(fileURLWithPath: edit.source.video).lastPathComponent, startUs: 0, endUs: durationUs)
        layer.source = .movie
        layer.crop = .init(x: 0, y: 0, width: 1, height: 1)
        layer.width = 1
        edit.layers = .init(order: ["whole"], media: [layer])
        edit.shapes = [.init(id: "s", startUs: 0, endUs: durationUs, kind: .box, x1: 0.2, y1: 0.2, x2: 0.8, y2: 0.8, color: "#FF0000", width: 0.08)]
        let rendered = try await render(edit)
        let data = try await pixels(rendered, atUs: 600_000)
        let red = stride(from: 0, to: data.count, by: 4).contains { data[$0] > 150 && data[$0 + 1] < 80 && data[$0 + 2] < 80 }
        XCTAssertTrue(red, "the box is nowhere on the picture")
    }

    /// The frame of a clip with a layout was drawn under the layers that cover the canvas, so its room and background were
    /// never seen, in the editor or in the file.
    func testAFrameGoesRoundTheFinishedLayout() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        var layer = EditProject.MediaLayer(id: "whole", kind: .video, file: URL(fileURLWithPath: edit.source.video).lastPathComponent, startUs: 0, endUs: durationUs)
        layer.source = .movie
        layer.crop = .init(x: 0, y: 0, width: 1, height: 1)
        layer.width = 1
        edit.layers = .init(order: ["whole"], media: [layer])
        var frame = EditProject.Frame(padding: 0.2, cornerRadius: 0, shadow: false)
        frame.fit = .cover
        frame.background = .init(kind: .color, colors: ["#FF0000"])
        edit.frame = frame
        let rendered = try await render(edit)
        let data = try await pixels(rendered, atUs: 600_000)
        XCTAssertGreaterThan(data[0], 150, "the corner is the background of the frame")
        XCTAssertLessThan(data[1], 80)
        let middle = (side * (side / 2) + side / 2) * 4
        XCTAssertLessThan(data[middle], 80, "the layout stays in the middle")
        // The grips of a hidden part stand on the layout where the frame put it.
        for place in Looks.moviePlaces(project: edit, cursor: nil, atOutput: 600_000) {
            XCTAssertEqual(place.shown.minX, 0.2, accuracy: 0.01)
            XCTAssertEqual(place.shown.width, 0.6, accuracy: 0.01)
        }
    }

    private func whiteImage(in dir: URL) throws -> EditProject.MediaLayer {
        let url = dir.appendingPathComponent("logo.png")
        let image = CIImage(color: .white).cropped(to: CGRect(x: 0, y: 0, width: 16, height: 8))
        try CIContext().writePNGRepresentation(of: image, to: url, format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
        return .init(id: "logo", kind: .image, file: url.lastPathComponent, startUs: 200_000, endUs: 800_000)
    }

    func testMixedProxyPlaysOnlyItsTwoFilesAndMutesOnlyTheMicrophone() async throws {
        let dir = try folder()
        var edit = try await source(in: dir, mixed: true)
        try tone(dir.appendingPathComponent("mic.wav"), frequencies: [220])
        try tone(dir.appendingPathComponent("system.wav"), frequencies: [660])
        edit.audio.lanes = [.init(id: "mic", source: .mic, file: "mic.wav", offsetMs: 100, muted: true),
                            .init(id: "system", source: .system, file: "system.wav", offsetMs: -100)]
        edit.clips = [.init(id: "clip", fromUs: 0, toUs: 800_000, speed: 2)]
        let rendered = try await render(edit)
        let tracks = rendered.composition.tracks(withMediaType: .audio)
        XCTAssertEqual(tracks.count, 2)
        let inputs = try XCTUnwrap(rendered.audioMix?.inputParameters)
        XCTAssertEqual(inputs.count, 2)
        var names = Set<String>()
        for track in tracks {
            let segment = try XCTUnwrap(track.segments.first { !$0.isEmpty })
            let name = try XCTUnwrap(segment.sourceURL?.lastPathComponent)
            names.insert(name)
            let mic = name == "mic.wav"
            let mapping = segment.timeMapping
            XCTAssertEqual(mapping.source.start.seconds, mic ? 0 : 0.1, accuracy: 0.001)
            XCTAssertEqual(mapping.target.start.seconds, mic ? 0.05 : 0, accuracy: 0.001)
            XCTAssertEqual(mapping.target.duration.seconds, mic ? 0.35 : 0.4, accuracy: 0.001)
            let parameters = try XCTUnwrap(inputs.first { $0.trackID == track.trackID })
            for time in [0, 100_000, 399_999] {
                var start: Float = -1, end: Float = -1, range = CMTimeRange.zero
                XCTAssertTrue(parameters.getVolumeRamp(for: EditRenderer.us(Int64(time)), startVolume: &start,
                                                       endVolume: &end, timeRange: &range))
                XCTAssertEqual(start, mic ? 0 : 1)
                XCTAssertEqual(end, start)
            }
        }
        XCTAssertEqual(names, ["mic.wav", "system.wav"])

        edit.audio.lanes = nil
        let facts = EditProject.AudioFacts(movieTracks: 1, mixedFrom: [
            .init(source: .mic, file: "mic.wav", offsetMs: 100), .init(source: .system, file: "system.wav", offsetMs: -100),
        ])
        let derived = try await EditRenderer.render(project: edit, asset: AVURLAsset(url: URL(fileURLWithPath: edit.source.video)),
                                                    zoom: ZoomState(project: edit, cursor: nil), maxHeight: side, audioFacts: facts)
        let files = derived.composition.tracks(withMediaType: .audio).compactMap { track in
            track.segments.first { !$0.isEmpty }?.sourceURL?.lastPathComponent
        }
        XCTAssertEqual(Set(files), names)
    }

    func testImageChangesTheCentreOnlyInsideItsSourceSpanAndWhenVisible() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        let plain = try await render(edit)
        var logo = try whiteImage(in: dir)
        edit.layers = .init(media: [logo])
        let visible = try await render(edit)
        for us: Int64 in [0, 200_000, 500_000, 800_000] {
            let expected = try await pixels(plain, atUs: us)
            let actual = try await pixels(visible, atUs: us)
            if (logo.startUs..<logo.endUs).contains(us) {
                XCTAssertGreaterThan(actual[(side / 2 * side + side / 2) * 4], 230)
                XCTAssertNotEqual(actual, expected)
            } else {
                XCTAssertEqual(actual, expected)
            }
        }
        logo.hidden = true
        edit.layers = .init(media: [logo])
        let hidden = try await pixels(render(edit), atUs: 500_000)
        let without = try await pixels(plain, atUs: 500_000)
        XCTAssertEqual(hidden, without)
    }

    private func drawing(_ marks: String, in dir: URL) throws -> EditProject.MediaLayer {
        try Data(#"{"version":1,"marks":[\#(marks)]}"#.utf8).write(to: dir.appendingPathComponent("one.drawing.json"))
        var layer = EditProject.MediaLayer(id: "drawn", kind: .drawing, file: "one.drawing.json", startUs: 0, endUs: durationUs)
        layer.width = 1
        return layer
    }

    private func level(_ data: Data, _ x: Double, _ y: Double) -> UInt8 { data[(Int(y * Double(side)) * side + Int(x * Double(side))) * 4] }

    func testADrawingShowsOnlyInTheClipsThatItBelongsTo() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        edit.clips = [.init(id: "plays", fromUs: 0, toUs: 500_000), .init(id: "again", fromUs: 0, toUs: 500_000)]
        let plain = try await render(edit)
        var layer = try drawing(##"{"kind":"panel","box":[0.25,0.25,0.5,0.5],"corner":0,"color":"#ffffff"}"##, in: dir)
        layer.clips = ["again"]
        edit.layers = .init(media: [layer])
        let drawn = try await render(edit)
        let (before, first) = (try await pixels(plain, atUs: 200_000), try await pixels(drawn, atUs: 200_000))
        XCTAssertEqual(first, before, "the same second of the movie, in the clip that only plays")
        let second = try await pixels(drawn, atUs: 700_000)
        XCTAssertGreaterThan(level(second, 0.5, 0.5), 230)
        XCTAssertLessThan(level(second, 0.1, 0.5), 60, "nothing beside the box")
        XCTAssertTrue(drawn.warnings.isEmpty)
    }

    func testAnOutlineOnThePictureGoesWithTheZoom() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        edit.zooms = [.init(id: "z", startUs: 0, endUs: durationUs, scale: 2, focusX: 0.25, focusY: 0.25, easeInMs: 0, easeOutMs: 0)]
        let line = ##"{"kind":"outline","as":"line","atUs":[0,500000],"points":[[[0.2,0.25],[0.3,0.25]],[[0.2,0.25],[0.3,0.25]]],"color":"#ffffff","line":0.06}"##
        var layer = try drawing(line, in: dir)
        edit.layers = .init(media: [layer])
        let onCanvas = try await pixels(render(edit), atUs: 500_000)
        XCTAssertGreaterThan(level(onCanvas, 0.25, 0.25), 200)
        XCTAssertLessThan(level(onCanvas, 0.5, 0.5), 60)
        layer.on = .picture
        edit.layers = .init(media: [layer])
        let onPicture = try await pixels(render(edit), atUs: 500_000)
        XCTAssertGreaterThan(level(onPicture, 0.5, 0.5), 200)
        XCTAssertLessThan(level(onPicture, 0.25, 0.25), 60)
    }

    func testADrawingOfAnotherVersionSaysSoAndTheMoviePlays() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        let plain = try await pixels(render(edit), atUs: 500_000)
        edit.layers = .init(media: [try drawing("", in: dir)])
        try Data(#"{"version":2,"marks":[]}"#.utf8).write(to: dir.appendingPathComponent("one.drawing.json"))
        let drawn = try await render(edit)
        XCTAssertEqual(drawn.warnings.map(\.message), ["Could not decode one.drawing.json. The drawing is of version 2, and this app draws version 1."])
        let shown = try await pixels(drawn, atUs: 500_000)
        XCTAssertEqual(shown, plain)
    }

    /// The brightest pixel of a frame: a white text over a grey movie, or nothing brighter than the movie.
    private func brightest(_ edit: EditProject, atUs us: Int64) async throws -> UInt8 {
        let data = try await pixels(render(edit), atUs: us)
        return stride(from: 0, to: data.count, by: 4).map { data[$0] }.max() ?? 0
    }

    func testAVideoUnderTheTextsLeavesThemReadableAndAnOlderOneStillCoversThem() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        try await movie(dir.appendingPathComponent("other.mov"), levels: Array(repeating: 90, count: 10))
        var text = EditProject.TextNote(id: "t1", startUs: 0, endUs: durationUs, text: "WORD")
        text.style = .plain
        text.y = 0.5
        text.size = 0.15
        edit.texts = [text]
        var other = EditProject.MediaLayer(id: "other", kind: .video, file: "other.mov", startUs: 0, endUs: durationUs)
        other.width = 1
        edit.layers = .init(media: [other])
        let covered = try await brightest(edit, atUs: 500_000)
        XCTAssertLessThan(covered, 110, "an edit without the field looks as before")
        edit.layers?.media[0].behind = .texts
        let readable = try await brightest(edit, atUs: 500_000)
        XCTAssertGreaterThan(readable, 200)
    }

    func testOneFrameAtTheSlowestSpeedStandsWithoutSound() async throws {
        let dir = try folder()
        var edit = try await source(in: dir, mixed: true)
        try await movie(dir.appendingPathComponent("steps.mov"), levels: [20, 60, 100, 140, 180, 220, 240, 250, 200, 150])
        edit.clips = [.init(id: "a", fromUs: 0, toUs: 500_000), .init(id: "b", fromUs: 500_000, toUs: 516_667, speed: 0.02),
                      .init(id: "c", fromUs: 516_667, toUs: durationUs)]
        try edit.validate()
        let rendered = try await render(edit)
        XCTAssertEqual(rendered.composition.duration.seconds, 1.817, accuracy: 0.01)
        let sound = try XCTUnwrap(rendered.composition.tracks(withMediaType: .audio).first)
        let playing = sound.segments.filter { !$0.isEmpty }.map(\.timeMapping.target)
        XCTAssertFalse(playing.contains { $0.containsTime(EditRenderer.us(900_000)) }, "the held frame is silent")
        XCTAssertTrue(playing.contains { $0.containsTime(EditRenderer.us(1_500_000)) }, "the sound comes back after it")
        edit.source.video = dir.appendingPathComponent("steps.mov").path
        let steps = try await render(edit)
        let early = try await pixels(steps, atUs: 520_000), late = try await pixels(steps, atUs: 1_300_000)
        XCTAssertEqual(early, late, "one frame for the whole hold")
        edit.clips[1].speed = 0.01
        XCTAssertThrowsError(try edit.validate())
    }

    /// A matte whose left half is the person: the word shows on the right and the movie stands in front of it on the left.
    func testTheMovieStandsInFrontOfAWordBehindThePerson() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        try await movie(dir.appendingPathComponent("screen.mov.matte.mov"), levels: Array(repeating: 255, count: 10))
        let matte: [String: Any] = ["version": 1, "movie": "screen.mov.matte.mov", "spans": [
            ["fromUs": 0, "toUs": 600_000, "box": ["x": 0, "y": 0, "width": 0.5, "height": 1]],
        ]]
        try JSONSerialization.data(withJSONObject: matte).write(to: dir.appendingPathComponent("screen.mov.matte.json"))
        var logo = try whiteImage(in: dir)
        logo.startUs = 0
        logo.endUs = durationUs
        logo.width = 1
        logo.behind = .person
        edit.layers = .init(media: [logo])
        edit.matte = "screen.mov.matte.json"
        func sides(_ us: Int64) async throws -> (left: UInt8, right: UInt8) {
            let data = try await pixels(render(edit), atUs: us), row = side / 2 * side
            return (data[(row + 16) * 4], data[(row + 48) * 4])
        }
        let shown = try await sides(300_000)
        XCTAssertLessThan(shown.left, 50, "the person")
        XCTAssertGreaterThan(shown.right, 230, "the picture behind them")
        let nobody = try await sides(800_000)
        XCTAssertGreaterThan(nobody.left, 230, "no person after the matte's last stretch")

        edit.layers = nil
        var text = EditProject.TextNote(id: "t1", startUs: 0, endUs: durationUs, text: "WWWW")
        text.style = .plain
        text.y = 0.5
        text.size = 0.3
        text.behind = .person
        edit.texts = [text]
        let data = try await pixels(render(edit), atUs: 300_000)
        func lightest(_ columns: Range<Int>) -> UInt8 {
            (0..<side).flatMap { y in columns.map { data[(y * side + $0) * 4] } }.max() ?? 0
        }
        XCTAssertLessThan(lightest(0..<30), 60)
        XCTAssertGreaterThan(lightest(34..<side), 200)

        edit.matte = "gone.matte.json"
        let front = try await brightest(edit, atUs: 300_000)
        XCTAssertGreaterThan(front, 200, "without the matte the word stands in front")
    }

    func testTheCutOutTakesTheColourFromEverythingButThePerson() {
        let bounds = CGRect(x: 0, y: 0, width: 200, height: 100)
        let red = CIImage(color: CIColor(red: 0.8, green: 0.1, blue: 0.1)).cropped(to: bounds)
        let person = CIImage(color: .white).cropped(to: CGRect(x: 0, y: 0, width: 80, height: 100))
            .composited(over: CIImage(color: .black).cropped(to: bounds))
        let done = MatteLook.cutOut(red, person: person, amount: 1)
        let context = CIContext(options: [.workingColorSpace: NSNull(), .outputColorSpace: NSNull()])
        func colour(_ x: Int) -> [Int] {
            var pixel = [UInt8](repeating: 0, count: 4)
            context.render(done, toBitmap: &pixel, rowBytes: 4, bounds: CGRect(x: x, y: 50, width: 1, height: 1), format: .RGBA8, colorSpace: nil)
            return pixel.prefix(3).map(Int.init)
        }
        XCTAssertGreaterThan(colour(40)[0] - colour(40)[1], 150, "the person keeps the colour")
        XCTAssertLessThan(abs(colour(180)[0] - colour(180)[1]), 6, "the rest is grey")
    }
    /// The person grows more than the room, and what they hid is filled from the room and not from them.
    func testTheDepthMoveBringsThePersonNearerThanTheRoom() {
        let extent = CGRect(x: 0, y: 0, width: 200, height: 200), body = CGRect(x: 80, y: 60, width: 40, height: 80)
        let room = CIImage(color: .blue).cropped(to: extent)
        let picture = CIImage(color: .red).cropped(to: body).composited(over: room)
        let person = CIImage(color: .white).cropped(to: body).composited(over: CIImage(color: .black).cropped(to: extent))
        let context = CIContext(options: [.workingColorSpace: NSNull()])
        func redWidth(_ share: Double) -> Int {
            let done = MatteLook.depth(picture, person: person, towards: CGPoint(x: 0.5, y: 0.5), share: share)
            var row = [UInt8](repeating: 0, count: 200 * 4)
            context.render(done, toBitmap: &row, rowBytes: 800, bounds: CGRect(x: 0, y: 100, width: 200, height: 1), format: .RGBA8, colorSpace: nil)
            return (0..<200).filter { row[$0 * 4] > 128 }.count
        }
        XCTAssertEqual(redWidth(0), 40)
        XCTAssertEqual(Double(redWidth(1)), 40 * (1 + MatteLook.depthPerson), accuracy: 2)
        XCTAssertLessThan(redWidth(0.5), redWidth(1))
    }

    /// A layer moves evenly between its places, and an arrow keeps its length while its head stays at the edge.
    func testALayerAndAnArrowFollowTheirKeys() throws {
        var layer = EditProject.MediaLayer(id: "l1", kind: .video, file: "a.mov", startUs: 0, endUs: 1_000_000)
        layer.source = .movie
        layer.track = [
            .init(atUs: 200_000, x: 0.2, y: 0.5, width: 1, crop: .init(x: 0, y: 0, width: 0.5, height: 1)),
            .init(atUs: 600_000, x: 0.6, y: 0.5, width: 0.5, crop: .init(x: 0.4, y: 0, width: 0.3, height: 1)),
        ]
        XCTAssertEqual(MotionKeys.placed(layer, atSourceUs: 0).x, 0.2)
        let half = MotionKeys.placed(layer, atSourceUs: 400_000)
        XCTAssertEqual(half.x, 0.4, accuracy: 1e-9)
        XCTAssertEqual(half.width, 0.75, accuracy: 1e-9)
        XCTAssertEqual(try XCTUnwrap(half.crop).x, 0.2, accuracy: 1e-9)
        XCTAssertEqual(MotionKeys.placed(layer, atSourceUs: 900_000).width, 0.5)

        var arrow = EditProject.Shape(id: "s1", startUs: 0, endUs: 1_000_000, kind: .arrow, x1: 0.5, y1: 0.1, x2: 0.5, y2: 0.3)
        arrow.track = [.init(atUs: 0, x: 0.4, y: 0.4, width: 0.2, height: 0.2), .init(atUs: 1_000_000, x: 0.6, y: 0.4, width: 0.2, height: 0.2)]
        let moved = MotionKeys.placed(arrow, atSourceUs: 500_000)
        XCTAssertEqual(moved.x2, 0.6, accuracy: 1e-9)
        XCTAssertEqual(moved.y2, 0.4, accuracy: 1e-9)
        XCTAssertEqual(moved.y2 - moved.y1, 0.2, accuracy: 1e-9)
        arrow.kind = .circle
        XCTAssertEqual(MotionKeys.placed(arrow, atSourceUs: 0).x2, 0.6, accuracy: 1e-9)
    }

    func testMovingImageBehindCameraRestoresLegacyFrameHash() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        try await movie(dir.appendingPathComponent("camera.mov"), levels: Array(repeating: 135, count: 10))
        var camera = EditProject.Camera(file: "camera.mov")
        camera.corner = .custom
        camera.x = 0.5
        camera.y = 0.5
        camera.size = 0.6
        edit.camera = camera
        let old = try await pixels(render(edit), atUs: 500_000)
        func red(_ x: Int, _ y: Int) -> UInt8 { old[(y * side + x) * 4] }
        XCTAssertGreaterThan(red(32, 32), 110, "legacy bubble is centred")
        XCTAssertGreaterThan(red(48, 32), 110, "legacy diameter is 60% of the short side")
        XCTAssertLessThan(red(56, 32), 50, "outside the bubble")
        XCTAssertLessThan(red(48, 48), 50, "legacy circle removes the corner of its bounding square")
        let hash = SHA256.hash(data: old).map { String(format: "%02x", $0) }.joined()
        print("recorder.layers.legacy.sha256 \(hash)")
        if let reference = ProcessInfo.processInfo.environment["RECORDER_LEGACY_FRAME_SHA256"] {
            XCTAssertEqual(hash, reference, "old-format project rendered at the package base")
        }
        var logo = try whiteImage(in: dir)
        logo.width = 0.12 // Fully covered by the opaque centre of the camera when behind it.
        edit.layers = .init(media: [logo])
        let state = ZoomState(project: edit, cursor: nil)
        let preview = try await EditRenderer.render(project: edit, asset: AVURLAsset(url: URL(fileURLWithPath: edit.source.video)),
                                                    zoom: state, maxHeight: side)
        let top = try await pixels(preview, atUs: 500_000)
        let reordered = try edit.movingLayer(logo.id, to: .bottom)
        state.update(reordered)
        let below = try await pixels(preview, atUs: 500_000)
        let centre = (side / 2 * side + side / 2) * 4
        XCTAssertGreaterThan(top[centre], 230)
        XCTAssertLessThan(below[centre], 180)
        XCTAssertEqual(SHA256.hash(data: below), SHA256.hash(data: old))
        let rebuilt = try await pixels(render(reordered), atUs: 500_000)
        XCTAssertEqual(rebuilt, below)
    }

    func testVideoHoldsItsLastPictureOrLoopsFromItsFileClock() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        try await movie(dir.appendingPathComponent("inset.mov"), levels: [80, 120, 160, 220])
        var inset = EditProject.MediaLayer(id: "inset", kind: .video, file: "inset.mov",
                                           startUs: 200_000, endUs: 900_000, videoStartMs: 100)
        let centre = (side / 2 * side + side / 2) * 4
        edit.layers = .init(media: [inset])
        let once = try await render(edit)
        let first = try await pixels(once, atUs: 200_000)[centre]
        let held = try await pixels(once, atUs: 600_000)[centre]
        let outside = try await pixels(once, atUs: 900_000)[centre]
        XCTAssertGreaterThan(first, 90)
        XCTAssertGreaterThan(Int(held), Int(first) + 40)
        XCTAssertLessThan(outside, 60)
        inset.loop = true
        edit.layers = .init(media: [inset])
        let looped = try await pixels(render(edit), atUs: 600_000)
        XCTAssertEqual(looped[centre], first)
    }

    func testVideoSoundFollowsTheLayerSpanOffsetAndLoopAcrossACut() async throws {
        let dir = try folder()
        var edit = try await source(in: dir, mixed: true)
        edit.audio.lanes = []
        edit.clips = [.init(id: "a", fromUs: 0, toUs: 400_000),
                      .init(id: "b", fromUs: 600_000, toUs: durationUs, speed: 2)]
        var inset = EditProject.MediaLayer(id: "inset", kind: .video, file: "proxy.mov",
                                           startUs: 100_000, endUs: 900_000, videoStartMs: 800, loop: true)
        edit.layers = .init(media: [inset])
        let silent = try await render(edit)
        XCTAssertTrue(silent.composition.tracks(withMediaType: .audio).isEmpty)
        inset.videoSound = true
        edit.layers = .init(media: [inset])
        let audible = try await render(edit)
        // The clip at double speed has its sound on a track of its own.
        let tracks = audible.composition.tracks(withMediaType: .audio)
        XCTAssertEqual(tracks.count, 2)
        let segments = tracks.flatMap(\.segments).filter { !$0.isEmpty }.sorted { $0.timeMapping.target.start < $1.timeMapping.target.start }
        XCTAssertEqual(segments.count, 3)
        let expected = [(0.8, 0.1, 0.2), (0, 0.3, 0.1), (0.3, 0.4, 0.15)]
        for (segment, times) in zip(segments, expected) {
            XCTAssertEqual(segment.timeMapping.source.start.seconds, times.0, accuracy: 0.001)
            XCTAssertEqual(segment.timeMapping.target.start.seconds, times.1, accuracy: 0.001)
            XCTAssertEqual(segment.timeMapping.target.duration.seconds, times.2, accuracy: 0.001)
        }
    }

    func testMissingInputUsedByPictureAndSoundLeavesAnExportableComposition() async throws {
        let dir = try folder()
        var edit = try await source(in: dir, mixed: true)
        let file = "removed.mov"
        edit.layers = .init(media: [.init(id: "inset", kind: .video, file: file, startUs: 0, endUs: durationUs, videoSound: true)])
        edit.audio.lanes = [.init(id: "mic", source: .mic, file: file)]
        let rendered = try await render(edit)
        XCTAssertTrue(rendered.composition.tracks(withMediaType: .audio).isEmpty, "the skipped mic must not restore the mixed proxy")
        XCTAssertEqual(rendered.warnings.count, 1)
        XCTAssertEqual(rendered.warnings.first?.file.lastPathComponent, file)
        let url = dir.appendingPathComponent("edited.mp4")
        let exported = try await EditExporter.export(project: edit, to: url) { _ in }
        XCTAssertEqual(exported.warnings, rendered.warnings.map(\.message))
        XCTAssertEqual(RecorderRenders.exportAnswer(exported)["warnings"] as? [String], exported.warnings)
        let result = AVURLAsset(url: url)
        let picture = try await result.loadTracks(withMediaType: .video)
        let sound = try await result.loadTracks(withMediaType: .audio)
        XCTAssertEqual(picture.count, 1)
        XCTAssertTrue(sound.isEmpty)
    }

    /// A lane's muted part leaves a gap in its track, so it plays silent as the TypeScript lane mix does; the other
    /// lane keeps its whole sound.
    func testMutedPartOfALaneLeavesASilentGapInOnlyThatLane() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        try tone(dir.appendingPathComponent("mic.wav"), frequencies: [220])
        try tone(dir.appendingPathComponent("system.wav"), frequencies: [660])
        edit.audio.lanes = [.init(id: "mic", source: .mic, file: "mic.wav",
                                  mutedRanges: [.init(id: "u1", startUs: 200_000, endUs: 400_000)]),
                            .init(id: "system", source: .system, file: "system.wav")]
        let rendered = try await render(edit)
        var played: [String: [(Double, Double, Double)]] = [:]
        for track in rendered.composition.tracks(withMediaType: .audio) {
            let segments = track.segments.filter { !$0.isEmpty }
            let name = try XCTUnwrap(segments.first?.sourceURL?.lastPathComponent)
            played[name] = segments.map {
                ($0.timeMapping.source.start.seconds, $0.timeMapping.target.start.seconds, $0.timeMapping.target.duration.seconds)
            }
        }
        let mic = try XCTUnwrap(played["mic.wav"]), system = try XCTUnwrap(played["system.wav"])
        XCTAssertEqual(mic.count, 2)
        for (segment, expected) in zip(mic, [(0.0, 0.0, 0.2), (0.4, 0.4, 0.6)]) {
            XCTAssertEqual(segment.0, expected.0, accuracy: 0.001)
            XCTAssertEqual(segment.1, expected.1, accuracy: 0.001)
            XCTAssertEqual(segment.2, expected.2, accuracy: 0.001)
        }
        XCTAssertEqual(system.count, 1)
        XCTAssertEqual(system.first?.2 ?? 0, 1, accuracy: 0.001)
    }

    func testAudibleLeavesOutEveryMutedRangeInOrder() {
        XCTAssertEqual(EditRenderer.audible(0..<10, muted: []), [0..<10])
        XCTAssertEqual(EditRenderer.audible(0..<10, muted: [6..<8, 2..<3]), [0..<2, 3..<6, 8..<10])
        XCTAssertEqual(EditRenderer.audible(2..<10, muted: [0..<4, 3..<5, 9..<12]), [5..<9])
        XCTAssertEqual(EditRenderer.audible(2..<5, muted: [0..<6]), [])
        XCTAssertEqual(EditRenderer.audible(2..<5, muted: [5..<6, 0..<2]), [2..<5])
    }

    func testRepeatedMovieTrackPlaysOnceAtTheFirstLanesGain() async throws {
        var edit = try await source(in: folder(), mixed: true)
        edit.audio.lanes = [.init(id: "first", source: .movie, track: 0, volume: 0.6),
                            .init(id: "second", source: .movie, track: 0)]
        let rendered = try await render(edit)
        XCTAssertEqual(rendered.composition.tracks(withMediaType: .audio).count, 1)
        let parameters = try XCTUnwrap(rendered.audioMix?.inputParameters.first)
        var start: Float = 0, end: Float = 0, range = CMTimeRange.zero
        XCTAssertTrue(parameters.getVolumeRamp(for: .zero, startVolume: &start, endVolume: &end, timeRange: &range))
        XCTAssertEqual(start, 0.6, accuracy: 0.001)
    }

    func testSeekWithoutASampleCursorShowsThePrecedingVariableRateFrame() async throws {
        let url = try folder().appendingPathComponent("variable.mov")
        try await movie(url, levels: [24, 90, 190, 240], ticks: [0, 1, 7, 8])
        let asset = AVURLAsset(url: url)
        let tracks = try await asset.loadTracks(withMediaType: .video)
        let warnings = RenderWarnings()
        let feed = MediaFeed(asset: asset, track: try XCTUnwrap(tracks.first), durationUs: 900_000, warnings: warnings)
        let context = CIContext()
        func level(_ us: Int64) throws -> Int {
            let frame = try XCTUnwrap(feed.frame(at: us))
            var pixel = [UInt8](repeating: 0, count: 4)
            context.render(frame, toBitmap: &pixel, rowBytes: 4, bounds: CGRect(x: 8, y: 8, width: 1, height: 1),
                           format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
            return Int(pixel[0])
        }
        XCTAssertEqual(try level(500_000), 90, accuracy: 15)
        XCTAssertEqual(try level(760_000), 190, accuracy: 15)
        XCTAssertEqual(try level(850_000), 240, accuracy: 15)
        XCTAssertEqual(try level(250_000), 90, accuracy: 15)
        XCTAssertTrue(warnings.entries.isEmpty)
    }

    func testUnreadableStillReportsOneWarningWhenItsFirstFrameIsDrawn() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        let image = try whiteImage(in: dir)
        let url = dir.appendingPathComponent(image.file)
        // A PNG signature and IHDR advertise an image, but there's no compressed pixel data to decode.
        try Data(contentsOf: url).prefix(33).write(to: url, options: .atomic)
        edit.layers = .init(media: [image])
        let rendered = try await render(edit)
        XCTAssertTrue(rendered.warnings.isEmpty, "the header advertised a readable container")
        _ = try await pixels(rendered, atUs: 400_000)
        _ = try await pixels(rendered, atUs: 500_000)
        XCTAssertEqual(rendered.warnings.map(\.file.lastPathComponent), [image.file])
        XCTAssertTrue(rendered.warnings.first?.message.hasPrefix("Could not decode") == true)
    }

    func testMusicAndVoiceoverUseTheirOwnLevelMultipliedByTheirLane() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        try tone(dir.appendingPathComponent("bed.wav"), frequencies: [110])
        try tone(dir.appendingPathComponent("voice.wav"), frequencies: [440])
        edit.audio.music = .init(file: dir.appendingPathComponent("bed.wav").path, volume: 0.6, duck: 0, fadeMs: 0)
        edit.audio.voiceovers = [.init(id: "voice", atUs: 0, file: dir.appendingPathComponent("voice.wav").path, durationUs: durationUs)]
        edit.audio.lanes = [.init(id: "music", source: .music, volume: 0.5), .init(id: "voice", source: .voiceover, muted: true)]
        let result = try await render(edit)
        let inputs = try XCTUnwrap(result.audioMix?.inputParameters)
        XCTAssertEqual(inputs.count, 2)
        for input in inputs {
            let track = try XCTUnwrap(result.composition.track(withTrackID: input.trackID))
            let file = try XCTUnwrap(track.segments.first { !$0.isEmpty }?.sourceURL?.lastPathComponent)
            var start: Float = -1, end: Float = -1, range = CMTimeRange.zero
            XCTAssertTrue(input.getVolumeRamp(for: .zero, startVolume: &start, endVolume: &end, timeRange: &range))
            XCTAssertEqual(start, file == "bed.wav" ? 0.3 : 0, accuracy: 0.001)
        }
    }

    func testEditorRebuildsForLayerFilesPlacementAndSoundLaneChanges() throws {
        var edit = EditProject.whole(video: "/tmp/screen.mov", durationUs: durationUs, width: side, height: side,
                                     cursor: nil, recording: nil)
        edit.camera = .init(file: "camera.mov")
        edit.layers = .init(media: [.init(id: "inset", kind: .video, file: "inset.mov", startUs: 0, endUs: durationUs)])
        edit.audio.lanes = [.init(id: "mic", source: .mic, file: "mic.wav")]
        func rebuild(_ change: (inout EditProject) -> Void) -> Bool {
            var next = edit
            change(&next)
            return EditorModel.needsNewMovie(edit, next)
        }
        XCTAssertTrue(rebuild { $0.layers?.media[0].file = "replacement.mov" })
        XCTAssertTrue(rebuild { $0.layers?.media[0].x = 0.25 })
        XCTAssertTrue(rebuild { $0.layers?.media[0].y = 0.75 })
        XCTAssertTrue(rebuild { $0.layers?.media[0].startUs = 100_000 })
        XCTAssertTrue(EditorModel.needsNewMovie(edit, try edit.movingLayer("inset", to: .bottom)))
        XCTAssertTrue(rebuild { $0.layers?.media[0].videoSound = true })
        XCTAssertTrue(rebuild { $0.audio.lanes?[0].muted = true })
        XCTAssertTrue(rebuild { $0.audio.lanes?[0].volume = 0.5 })
        XCTAssertFalse(rebuild { $0.layers?.media[0].name = "Inset" })
        XCTAssertFalse(EditorModel.needsNewMovie(edit, edit))
    }

    @MainActor
    func testEditorChangeFeedReportsAMissingFileOnceAcrossRebuilds() async throws {
        let dir = try folder()
        var edit = try await source(in: dir)
        edit.layers = .init(media: [.init(id: "logo", kind: .image, file: "missing.png", startUs: 0, endUs: durationUs)])
        let model = EditorModel(project: edit, store: ProjectStore(url: dir.appendingPathComponent("edit.json")), link: { nil })
        @MainActor func waitForItem(rebuild: Bool) async {
            if !rebuild, model.player.currentItem != nil { return }
            let installed = expectation(description: "the preview installs the rendered composition")
            let watch = model.player.observe(\.currentItem, options: [.new]) { player, _ in
                if player.currentItem != nil { installed.fulfill() }
            }
            if rebuild { model.rebuild() }
            await fulfillment(of: [installed], timeout: 10)
            watch.invalidate()
        }
        await waitForItem(rebuild: false)
        let change = try XCTUnwrap(model.changes.first)
        XCTAssertEqual(change.lines.count, 1)
        XCTAssertTrue(change.lines[0].text.contains("missing.png"))
        model.holdBanner(change.id, hovering: true)
        await waitForItem(rebuild: true)
        XCTAssertEqual(model.changes.map(\.id), [change.id])
        model.holdBanner(change.id, hovering: false)
    }
}
