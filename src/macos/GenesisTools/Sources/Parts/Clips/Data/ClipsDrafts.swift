import Foundation

// What the service prepared by itself: the Swift mirror of src/clips/lib/prepare/state.ts.

/// A clip that was found, cut and edited without a person, and waits for a yes.
struct ClipsDraft: Decodable, Equatable, Identifiable {
    enum State: String, Codable { case draft, picked, dropped, exported }

    let clipId: String
    let title: String
    let streamer: String?
    let durationSec: Double
    /// Why the moment was chosen, one sentence each.
    let reasons: [String]
    /// What could not be done, or what a person should look at.
    let notes: [String]
    var state: State
    /// Every step ran. Before that the clip is still being made.
    let ready: Bool
    /// An upright picture and an upright movie of the edit; nil until they are rendered.
    let poster: String?
    let preview: String?
    /// The recording that it was cut from, and its second in it.
    var sourceId: String?
    var fromSec: Double?
    var id: String { clipId }
}

/// One preparation as a person follows it.
struct ClipsPrepareRun: Decodable, Equatable, Identifiable {
    enum State: String, Decodable { case running, finished, stopped, failed }

    struct Words: Decodable, Equatable { let clips: Int; let soundSec: Double; let workSec: Double }

    let id: String
    /// What was asked for; the same words start a stopped one again.
    let source: String
    let sourceId: String?
    let title: String?
    let streamer: String?
    let state: State
    let clip: Int?
    let clips: Int
    let ready: Int
    let failed: Int
    let message: String?
    /// Clips without words: only a person says yes to a transcription.
    let words: Words?
    var updatedAt: String?

    /// The whole recording was looked at a moment ago, and no moment of it became a clip.
    func isFruitless(now: Date = .now) -> Bool {
        state == .finished && clips == 0 && sourceId != nil && updatedAt.flatMap(ClipsTime.date).map { now.timeIntervalSince($0) < 12 * 3600 } ?? false
    }

    /// The clips that are done, and the one in work as a half; nil while the moments are still looked for.
    var progress: Double? { clips > 0 ? min(1, (Double(ready) + (state == .running && clip != nil ? 0.5 : 0)) / Double(clips)) : nil }
}

extension ClipsAPI {
    enum SetDraft: ClipsMethod {
        static let name = "draft.set"
        struct Params: Encodable { let clipId: String; let state: ClipsDraft.State }
        struct Result: Decodable { let draft: ClipsDraft }
    }

    struct RunAnswer: Decodable { let run: ClipsPrepareRun }

    /// A streamer (the newest recording), or the address of a recording. A stopped one goes on.
    enum Prepare: ClipsMethod {
        static let name = "prepare.start"
        struct Params: Encodable { let source: String; var count: Int? }
        typealias Result = RunAnswer
    }

    enum PrepareStatus: ClipsMethod {
        static let name = "prepare.status"
        typealias Params = None
        struct Result: Decodable { let runs: [ClipsPrepareRun] }
    }

    enum StopPrepare: ClipsMethod {
        static let name = "prepare.stop"
        struct Params: Encodable { let runId: String }
        typealias Result = RunAnswer
    }

    enum PrepareWords: ClipsMethod {
        static let name = "prepare.words"
        /// `confirmed` is a person's yes to the sound that the button named.
        struct Params: Encodable { let sourceId: String; let confirmed: Bool }
        struct Result: Decodable { let status: String; let run: ClipsPrepareRun? }
    }
}
