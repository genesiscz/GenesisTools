import Foundation
import Observation

/// One thing that the app learned from a person's answers, in the words of the service (src/clips/lib/learned.ts).
struct ClipsLearned: Decodable, Equatable, Identifiable {
    /// Goes back to the service as it is.
    let key: String
    /// "effect", "word" or "camera".
    let kind: String
    let say: String
    /// What follows from it now.
    let so: String?
    var id: String { key }
}

extension ClipsAPI {
    enum Learned: ClipsMethod {
        static let name = "streamer.learned"
        struct Params: Encodable { let streamer: String }
        struct Result: Decodable { let learned: [ClipsLearned] }
    }

    enum ForgetLearned: ClipsMethod {
        static let name = "streamer.forget"
        struct Params: Encodable { let streamer: String; let key: String }
        typealias Result = Learned.Result
    }
}

/// What the app learned from one streamer, and the way to forget each part of it.
@MainActor
@Observable
final class LearnedModel {
    private(set) var streamer: String?
    private(set) var rows: ClipsLoad<[ClipsLearned]> = .idle
    private(set) var problem: ClipsFailure?
    @ObservationIgnored private let backend: ClipsBackend

    init(backend: ClipsBackend) { self.backend = backend }

    func read(_ slug: String?) async {
        let span = HubPerf.begin("clips.learned.read", slug ?? "", awaits: true)
        defer { span.end() }
        if slug != streamer { (streamer, rows, problem) = (slug, .idle, nil) }
        guard let slug, backend.methods.contains(ClipsAPI.Learned.name) else { return }
        if rows.value == nil { rows = .loading }
        do {
            let read = try await backend.call(ClipsAPI.Learned.self, .init(streamer: slug)).learned
            if slug == streamer { rows = .loaded(read) }
        } catch {
            if slug == streamer, rows.value == nil { rows = .failed(ClipsService.failure(error, of: ClipsAPI.Learned.name)) }
        }
    }

    /// The row goes at once, and comes back when it was not forgotten.
    func forget(_ row: ClipsLearned) {
        guard let slug = streamer, let all = rows.value else { return }
        HubMainBusy.measure("clips.looks.forgetLearned")
        problem = nil
        rows = .loaded(all.filter { $0.key != row.key })
        Task {
            do {
                let span = HubPerf.begin("clips.learned.forget", slug, awaits: true)
                defer { span.end() }
                let left = try await backend.call(ClipsAPI.ForgetLearned.self, .init(streamer: slug, key: row.key)).learned
                if slug == streamer { rows = .loaded(left) }
            } catch {
                problem = ClipsService.failure(error, of: ClipsAPI.ForgetLearned.name)
                if slug == streamer { rows = .loaded(all) }
            }
        }
    }
}
