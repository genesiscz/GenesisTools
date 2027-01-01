import AVFoundation
import AppKit

// GenesisTools --recorder --stills
//   One picture after the other of edits of the same movies: a line of JSON on stdin asks for one, and a line on stdout
//   with the same id answers. A control that somebody drags gets its picture without a new process and without opening
//   the movie again. It ends when stdin closes, or after five minutes without a question.

private struct StillQuestion: Decodable {
    var id: Int
    /// The edit file. It is read anew for each question.
    var edit: String
    /// In seconds of the finished movie.
    var atSeconds: Double
    /// A .jpg or a .png.
    var out: String
    /// The width of the picture in pixels.
    var width: Int
}

/// The movies of the last pictures, opened once. A movie that was written anew since is another one.
private actor OpenMovies {
    private static let most = 3
    private var open: [(key: String, asset: AVURLAsset)] = []

    func asset(_ path: String) -> AVURLAsset {
        let facts = try? FileManager.default.attributesOfItem(atPath: path)
        let written = (facts?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        let key = "\(path)|\((facts?[.size] as? Int) ?? 0)|\(written)"
        if let index = open.firstIndex(where: { $0.key == key }) {
            let known = open.remove(at: index)
            open.append(known)
            return known.asset
        }
        let asset = AVURLAsset(url: URL(fileURLWithPath: path))
        open.append((key, asset))
        if open.count > Self.most { open.removeFirst() }
        return asset
    }
}

private enum StillServer {
    static let idleSeconds = 300.0

    static func answer(_ line: String, movies: OpenMovies) async -> [String: Any] {
        guard let question = try? JSONDecoder().decode(StillQuestion.self, from: Data(line.utf8)) else {
            return ["ok": false, "error": "no question: \(line.prefix(200))"]
        }
        guard let atUs = RecorderRequest.microseconds(question.atSeconds) else {
            return ["id": question.id, "ok": false, "error": "atSeconds \(question.atSeconds) is no time of a movie"]
        }
        do {
            let project = try await ProjectStore.load(path: question.edit).project
            let zoom = ZoomState(project: project, cursor: CursorTrack.load(project.source.cursor))
            let image = try await stillFrame(project: project, atOutput: atUs, zoom: zoom,
                                             size: EditProject.OutputSize(width: question.width, height: nil),
                                             asset: await movies.asset(project.source.video))
            try RecorderRenders.writePicture(image, to: URL(fileURLWithPath: question.out), what: "the frame")
            return ["id": question.id, "ok": true, "path": question.out, "width": image.width, "height": image.height]
        } catch {
            return ["id": question.id, "ok": false, "error": explained(error)]
        }
    }
}

func runStills() -> Never {
    // The questions wait on a thread of their own, because readLine blocks until a line comes.
    let (questions, asked) = AsyncStream.makeStream(of: String.self)
    let reader = Thread {
        while let line = readLine(strippingNewline: true) {
            if !line.isEmpty { asked.yield(line) }
        }
        asked.finish()
    }
    reader.name = "stills-stdin"
    reader.start()

    MainActor.assumeIsolated {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        Task.detached(priority: .userInitiated) {
            let movies = OpenMovies()
            var idle = exitLater()
            for await line in questions {
                idle.cancel()
                let answer = await StillServer.answer(line, movies: movies)
                AnswerPipe.write(Data(jsonLine(answer).utf8))
                idle = exitLater()
            }
            exit(0)
        }
        NSApp.run()
    }
    exit(0)
}

/// Ends the process when nobody asks any more. The next question starts a new one.
private func exitLater() -> Task<Void, Never> {
    Task.detached {
        try? await Task.sleep(for: .seconds(StillServer.idleSeconds))
        if !Task.isCancelled { exit(0) }
    }
}
