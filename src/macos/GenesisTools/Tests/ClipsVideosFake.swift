import Foundation
@testable import GenesisToolsClips

/// The videos of the service in memory. It starts with the example that the service itself is tested with
/// (src/clips/lib/service/areas/compilation/fixture.json) and changes its order as the real one does.
@MainActor
final class VideosFake: ClipsBackend {
    var onSignal: ((ClipsSignal) -> Void)?
    var methods: Set<String>
    private(set) var calls: [(name: String, params: [String: Any])] = []
    var failures: [String: ClipsFailure] = [:]
    var answers: [String: Any]
    /// What happens before an answer arrives.
    var beforeAnswer: [String: () async -> Void] = [:]
    var video: [String: Any]
    /// The answer for one video, where a test has more than the one above.
    var others: [String: [String: Any]] = [:]

    /// `name`: one video of a file that holds several, as the pictures of the window have them.
    init(file: URL, name: String? = nil) throws {
        let read = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any] ?? [:]
        answers = (read["methods"] as? [String: [String: Any]])?.compactMapValues { $0["result"] } ?? read
        let get = answers["compilation.get"] as? [String: Any] ?? [:]
        video = name.flatMap { get[$0] as? [String: Any] } ?? get
        answers["styles.list"] = ["styles": [("bar-plate", "Bar and plate", "text"), ("strip", "Strip", "text"), ("plain-line", "Line", "text"), ("cut", "Cut", "transition"), ("crossfade", "Crossfade", "transition"), ("whip", "Whip", "transition"), ("dip-black", "Dip to black", "transition")].map { id, title, kind in
            ["id": id, "title": title, "owner": "built-in", "kind": kind, "transition": kind == "transition" ? ["ms": id == "cut" ? 0 : 240] as Any : NSNull()] as [String: Any]
        }]
        methods = Set(answers.keys)
    }

    func start() { onSignal?(.connected) }
    func run(_ method: String, _ params: [String: ClipsJSON]) async throws {}
    func named(_ name: String) -> [[String: Any]] { calls.filter { $0.name == name }.map(\.params) }
    var changes: [[String: Any]] { named("compilation.set").compactMap { $0["change"] as? [String: Any] } }

    var entries: [[String: Any]] {
        get { video["entries"] as? [[String: Any]] ?? [] }
        set { video["entries"] = newValue }
    }
    var order: [String] { entries.compactMap { $0["id"] as? String } }

    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result {
        let asked = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any] ?? [:]
        calls.append((M.name, asked))
        await Task.yield()
        if let before = beforeAnswer.removeValue(forKey: M.name) { await before() }
        if let failure = failures[M.name] { throw failure }
        let answer: Any?
        switch M.name {
        case "compilation.set":
            change(asked["change"] as? [String: Any] ?? [:])
            answer = video
        case "compilation.get": answer = (asked["id"] as? String).flatMap { others[$0] } ?? video
        case "compilation.undo", "compilation.redo": answer = video
        default: answer = answers[M.name]
        }
        guard let answer else { throw ClipsFailure(sentence: "The fake has no answer to \(M.name).", code: -32601) }
        return try JSONDecoder().decode(M.Result.self, from: JSONSerialization.data(withJSONObject: answer))
    }

    private func change(_ change: [String: Any]) {
        let id = change["entry"] as? String
        for card in ["intro", "end"] where change["op"] as? String == card {
            var plan = video["compilation"] as? [String: Any] ?? [:]
            plan[card] = change[card]
            video["compilation"] = plan
        }
        guard let at = entries.firstIndex(where: { $0["id"] as? String == id }) else { return }
        switch change["op"] as? String {
        case "move":
            let entry = entries.remove(at: at)
            entries.insert(entry, at: min(change["to"] as? Int ?? 0, entries.count))
        case "remove": entries.remove(at: at)
        case "trim":
            if let trim = change["trim"] as? [String: Double], let from = trim["fromSec"], let to = trim["toSec"] {
                entries[at].merge(["played": ["fromSec": from, "toSec": to], "playsSec": to - from]) { _, new in new }
            }
        default: break
        }
    }
}
