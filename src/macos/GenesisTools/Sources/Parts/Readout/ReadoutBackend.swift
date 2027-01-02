import Foundation

/// Who answers the window: the service, or a file of invented data for pictures and tests.
@MainActor
protocol ReadoutBackend: AnyObject {
    var onState: ((ToolsServiceLink.State) -> Void)? { get set }
    var onRun: ((ReadoutData.Run) -> Void)? { get set }
    /// Something was written for this analysis, here or by a command; nil: for one that the service cannot name.
    var onChanged: ((String?) -> Void)? { get set }
    func start()
    func analyses() async throws -> [ReadoutAnalysis]
    func view(_ analysis: String) async throws -> ReadoutData
    func lanes(_ analysis: String, from: Double, to: Double) async throws -> ReadoutData.Part
    func preflight(_ movie: String) async throws -> ReadoutPreflight
    func open(_ movie: String) async throws -> String
    /// Its values, answers and reports go; the video stays.
    func remove(_ analysis: String) async throws
    func begin(_ kind: ReadoutData.Run.Kind, on analysis: String, speakers: Int?) async throws -> ReadoutData.Run
    func stop(_ analysis: String) async throws
    func answer(_ question: String, _ answer: String, voice: String, in analysis: String) async throws
    func agreeWithAnswers(of voice: String, in analysis: String) async throws
    func agree(_ agreed: Bool, with mark: String, in analysis: String) async throws
    func name(_ voice: String, _ name: String, in analysis: String) async throws
    /// The files of the report.
    func report(_ analysis: String) async throws -> [String]
    /// The path of the file for a judging model.
    func judgeFile(_ analysis: String) async throws -> String
    /// The film as an edit that the recorder opens.
    func film(_ analysis: String) async throws -> ReadoutFilm
}

struct ReadoutFilm: Decodable {
    let edit: String
    /// Where the last film went, when somebody may have changed it in the recorder.
    let kept: String?
}

/// The service `tools video readout serve` (src/video/measure/service).
@MainActor
final class LiveReadout: ReadoutBackend {
    /// `READOUT_PROTOCOL` in src/video/measure/service/protocol.ts.
    static let protocolVersion = 1

    var onState: ((ToolsServiceLink.State) -> Void)? {
        get { link.onState }
        set { link.onState = newValue }
    }
    var onRun: ((ReadoutData.Run) -> Void)?
    var onChanged: ((String?) -> Void)?
    private let link = ToolsServiceLink(.init(title: "Readout", folder: GenesisToolsHome.url("video/readout-service"),
                                              command: ["video", "readout", "serve"], protocolVersion: protocolVersion, events: ["run", "changed"]))

    private struct Changed: Decodable { let analysis: String? }
    private struct Nothing: Codable {}
    private struct Target: Encodable { let target: String }

    init() {
        link.onEvent = { [weak self] event, params in
            do {
                switch event {
                case "run": self?.onRun?(try JSONDecoder().decode(ReadoutData.Run.self, from: params))
                case "changed": self?.onChanged?(try JSONDecoder().decode(Changed.self, from: params).analysis)
                default: break
                }
            } catch { HubPerf.log("readout: the event \(event) does not decode: \(error)") }
        }
    }

    func start() { link.start() }

    func analyses() async throws -> [ReadoutAnalysis] {
        struct List: Decodable { let analyses: [ReadoutAnalysis] }
        return try await link.call("readout_list", Nothing(), as: List.self).analyses
    }

    func view(_ analysis: String) async throws -> ReadoutData { try await link.call("view", ["analysis": analysis]) }

    func lanes(_ analysis: String, from: Double, to: Double) async throws -> ReadoutData.Part {
        struct Ask: Encodable { let analysis: String; let from: Double; let to: Double }
        return try await link.call("lanes", Ask(analysis: analysis, from: from, to: to))
    }

    func preflight(_ movie: String) async throws -> ReadoutPreflight { try await link.call("readout_preflight", ["path": movie]) }

    func open(_ movie: String) async throws -> String {
        struct Opened: Decodable { let analysis: String }
        return try await link.call("open", ["path": movie], as: Opened.self).analysis
    }

    func remove(_ analysis: String) async throws { _ = try await link.call("readout_forget", Target(target: analysis), as: Nothing.self) }

    func begin(_ kind: ReadoutData.Run.Kind, on analysis: String, speakers: Int?) async throws -> ReadoutData.Run {
        struct Start: Encodable { let target: String; let kind: ReadoutData.Run.Kind; let speakers: Int? }
        return try await link.call("start", Start(target: analysis, kind: kind, speakers: speakers))
    }

    func stop(_ analysis: String) async throws { _ = try await link.call("stop", ["analysis": analysis], as: Nothing.self) }

    func answer(_ question: String, _ answer: String, voice: String, in analysis: String) async throws {
        _ = try await link.call("readout_fair", ["target": analysis, "speaker": voice, "question": question, "answer": answer,
                                                 "because": "answered in the Readout window"], as: Nothing.self)
    }

    func agreeWithAnswers(of voice: String, in analysis: String) async throws {
        struct Agree: Encodable { let target: String; let speaker: String; let agree = true }
        _ = try await link.call("readout_fair", Agree(target: analysis, speaker: voice), as: Nothing.self)
    }

    func agree(_ agreed: Bool, with mark: String, in analysis: String) async throws {
        struct Agree: Encodable { let target: String; let id: String; let agreed: Bool }
        _ = try await link.call("readout_mark", Agree(target: analysis, id: mark, agreed: agreed), as: Nothing.self)
    }

    func name(_ voice: String, _ name: String, in analysis: String) async throws {
        _ = try await link.call("readout_who", ["target": analysis, "speaker": voice, "name": name], as: Nothing.self)
    }

    func report(_ analysis: String) async throws -> [String] {
        struct Report: Decodable { let files: [String] }
        return try await link.call("readout_report", Target(target: analysis), as: Report.self, timeout: 180).files
    }

    func judgeFile(_ analysis: String) async throws -> String {
        struct Sheet: Decodable { let path: String }
        return try await link.call("readout_judge", Target(target: analysis), as: Sheet.self, timeout: 180).path
    }

    func film(_ analysis: String) async throws -> ReadoutFilm {
        try await link.call("readout_film", Target(target: analysis), as: ReadoutFilm.self, timeout: 180)
    }
}

/// Answers from files. Nothing is measured, written or changed.
@MainActor
final class FixtureReadout: ReadoutBackend {
    var onState: ((ToolsServiceLink.State) -> Void)?
    var onRun: ((ReadoutData.Run) -> Void)?
    var onChanged: ((String?) -> Void)?
    let held: ReadoutData
    private let isEmpty: Bool
    private struct Refusal: LocalizedError { var errorDescription: String? { "This is a picture of the window." } }

    /// `show` changes the answer of the file into the one of another state.
    init(file: URL, show: ReadoutRequest.Show? = nil) throws {
        isEmpty = show == .empty
        var answer = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any] ?? [:]
        var movie = answer["movie"] as? [String: Any] ?? [:]
        switch show {
        case .gone: movie["state"] = "gone"
        case .changed: movie["state"] = "changed"
        case .new: for key in ["lanes", "moments", "rows", "marks"] { answer[key] = [Any]() }
        default: break
        }
        answer["movie"] = movie
        answer["isMeasured"] = show != .new
        held = try JSONDecoder().decode(ReadoutData.self, from: JSONSerialization.data(withJSONObject: answer))
    }

    func start() { onState?(.connected) }
    func analyses() async throws -> [ReadoutAnalysis] {
        isEmpty ? [] : [.init(id: held.id, movie: held.movie.path, readings: held.isMeasured ? held.rows.count : nil), .init(id: "made-jump", movie: "/made/jump.mp4", readings: nil)]
    }
    func view(_ analysis: String) async throws -> ReadoutData { held }
    func lanes(_ analysis: String, from: Double, to: Double) async throws -> ReadoutData.Part { throw Refusal() }
    func preflight(_ movie: String) async throws -> ReadoutPreflight {
        .init(can: [.init(detector: "pitch", title: "Typical pitch", answer: .yes, because: "the voice is clear for 4 min 2 s"),
                    .init(detector: "tilt", title: "Head tilt", answer: .weak, because: "the face is 90 pixels wide, and 120 are better"),
                    .init(detector: "fall", title: "Pull in free flight", answer: .no, because: "nobody said which thing to follow")],
              askFirst: [.init(id: "speakers", says: "How many people speak?", command: "--speakers <n>"),
                         .init(id: "words", says: "There is no transcript, and none is started from here.", command: "tools transcribe interview.mp4")])
    }
    func open(_ movie: String) async throws -> String { throw Refusal() }
    func remove(_ analysis: String) async throws { throw Refusal() }
    func begin(_ kind: ReadoutData.Run.Kind, on analysis: String, speakers: Int?) async throws -> ReadoutData.Run { throw Refusal() }
    func stop(_ analysis: String) async throws { throw Refusal() }
    func answer(_ question: String, _ answer: String, voice: String, in analysis: String) async throws { throw Refusal() }
    func agreeWithAnswers(of voice: String, in analysis: String) async throws { throw Refusal() }
    func agree(_ agreed: Bool, with mark: String, in analysis: String) async throws { throw Refusal() }
    func name(_ voice: String, _ name: String, in analysis: String) async throws { throw Refusal() }
    func report(_ analysis: String) async throws -> [String] { throw Refusal() }
    func judgeFile(_ analysis: String) async throws -> String { throw Refusal() }
    func film(_ analysis: String) async throws -> ReadoutFilm { throw Refusal() }
}
