import Foundation
@testable import GenesisToolsClips

/// A backend that no test of a pure rule needs.
@MainActor
final class StudioBackendNone: ClipsBackend {
    var onSignal: ((ClipsSignal) -> Void)?
    var methods: Set<String> = []
    func start() {}
    func run(_ method: String, _ params: [String: ClipsJSON]) async throws {}
    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result { throw ClipsFailure(sentence: "No service.") }
}

/// The Studio of the service in memory: it starts with the invented Venus video and changes it as the real one does. It
/// remembers every call, so that a test can say what was never sent.
@MainActor
final class StudioFake: ClipsBackend {
    var onSignal: ((ClipsSignal) -> Void)?
    var methods: Set<String>
    private(set) var calls: [(name: String, params: [String: Any])] = []
    var failures: [String: ClipsFailure] = [:]
    /// The answer of studio.make and studio.build, and what happens before it arrives.
    var made: [String: Any] = ["jobs": [String](), "bill": NSNull()]
    var build: [String: Any] = ["status": "started", "jobId": "build-1", "clipId": "studio-venuse"]
    var beforeAnswer: [String: () -> Void] = [:]
    private var answers: [String: Any]
    /// What code could compare after the next change, by sentence.
    var seen: [String: String] = [:]
    /// What the check said to each sentence, so that one that comes back has the same faults.
    private var checks: [[String: Any]] = []
    var studio: [String: Any]

    init(file: URL) throws {
        answers = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any] ?? [:]
        studio = answers["studio.get"] as? [String: Any] ?? [:]
        methods = Set(answers.keys)
        checks = (studio["check"] as? [String: Any])?["scenes"] as? [[String: Any]] ?? []
    }

    func start() { onSignal?(.connected) }
    func run(_ method: String, _ params: [String: ClipsJSON]) async throws {}

    func answer(_ method: String, _ next: Any) { answers[method] = next }
    func names(_ name: String) -> [[String: Any]] { calls.filter { $0.name == name }.map(\.params) }

    var video: [String: Any] {
        get { studio["video"] as? [String: Any] ?? [:] }
        set { studio["video"] = newValue }
    }
    var scenes: [[String: Any]] {
        get { video["scenes"] as? [[String: Any]] ?? [] }
        set { video["scenes"] = newValue }
    }
    var revision: Int {
        get { video["revision"] as? Int ?? 0 }
        set { video["revision"] = newValue }
    }

    func setNeeds(_ change: (inout [String: Any]) -> Void) {
        studio["needs"] = (studio["needs"] as? [[String: Any]] ?? []).map { need in
            var need = need
            change(&need)
            return need
        }
    }

    func setTakes(_ takes: [[String: Any]], scene: String, part: String) {
        studio["needs"] = (studio["needs"] as? [[String: Any]] ?? []).map { need in
            guard need["scene"] as? String == scene, need["part"] as? String == part else { return need }
            return need.merging(["takes": takes, "orderId": takes.first?["orderId"] ?? ""]) { _, new in new }
        }
    }

    func setLimit(_ usd: Double) { studio["limit"] = ["usd": usd, "heldUsd": 0] }

    private func setCheck(_ scene: String, _ change: (inout [String: Any]) -> Void) {
        var check = studio["check"] as? [String: Any] ?? [:]
        check["scenes"] = (check["scenes"] as? [[String: Any]] ?? []).map { row in
            guard row["scene"] as? String == scene else { return row }
            var row = row
            change(&row)
            return row
        }
        studio["check"] = check
    }

    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result {
        let asked = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any] ?? [:]
        calls.append((M.name, asked))
        await Task.yield()
        beforeAnswer.removeValue(forKey: M.name)?()
        if let failure = failures[M.name] { throw failure }
        guard let answer = try answer(M.name, asked) else { throw ClipsFailure(sentence: "The fake has no answer to \(M.name).", code: -32601) }
        return try JSONDecoder().decode(M.Result.self, from: JSONSerialization.data(withJSONObject: answer))
    }

    private func answer(_ method: String, _ asked: [String: Any]) throws -> Any? {
        switch method {
        case "studio.get": return studio
        case "studio.set":
            guard asked["revision"] as? Int == revision else {
                throw ClipsFailure(sentence: "The script is at revision \(revision) now and you read \(asked["revision"] ?? 0). Read it again and make the change on that one.", code: -32010)
            }
            let change = asked["change"] as? [String: Any] ?? [:]
            if let next = change["scenes"] as? [[String: Any]] {
                let before = scenes
                var check = studio["check"] as? [String: Any] ?? [:]
                let known = (check["scenes"] as? [[String: Any]] ?? []) + checks
                scenes = next.map { scene in
                    var scene = scene.merging(["verdict": before.first { $0["id"] as? String == scene["id"] as? String }?["verdict"] ?? NSNull()]) { own, _ in own }
                    // As the service does it: a cue in the caption belongs to the voice.
                    if let say = scene["say"] as? String, SpeechCue.plain(say) != say {
                        scene["say"] = SpeechCue.plain(say)
                        if !(scene["sayAs"] is String) { scene["sayAs"] = say }
                    }
                    return scene
                }
                // The real check finds less in new words than a reader does, so here they have no fault.
                check["scenes"] = scenes.map { scene -> [String: Any] in
                    let id = scene["id"] as? String ?? "", row = known.first { $0["scene"] as? String == id && $0["say"] as? String == scene["say"] as? String }
                    return (row ?? ["scene": id, "say": scene["say"] ?? "", "faults": [Any](), "seen": "words", "key": "key of \(scene["say"] ?? "")", "yes": NSNull()]).merging(seen[id].map { ["seen": $0] } ?? [:]) { _, own in own }
                }
                studio["check"] = check
            }
            if let voice = change["voice"], var series = video["series"] as? [String: Any] {
                series["voice"] = voice
                video["series"] = series
            }
            if let makers = change["makers"] as? [String: Any], var series = video["series"] as? [String: Any] {
                let maker = { (choice: Any) -> Any in
                    let parts = (choice as? String)?.split(separator: "/").map(String.init) ?? []
                    return parts.count == 3 ? ["accountId": parts[0], "provider": parts[1], "model": parts[2]] : NSNull()
                }
                series["makers"] = ["picture": NSNull(), "motion": NSNull()].merging(series["makers"] as? [String: Any] ?? [:]) { _, own in own }.merging(makers.mapValues(maker)) { _, new in new }
                video["series"] = series
            }
            revision += 1
            return studio
        case "studio.accept":
            guard var extras = studio["extras"] as? [String: Any], extras["key"] as? String == asked["key"] as? String else { throw ClipsFailure(sentence: "The movie changed since you watched it.", code: -32010) }
            extras["yes"] = true
            studio["extras"] = extras
            revision += 1
            return studio
        case "studio.verdict":
            let rows = (studio["check"] as? [String: Any])?["scenes"] as? [[String: Any]] ?? []
            guard rows.contains(where: { $0["scene"] as? String == asked["scene"] as? String && $0["key"] as? String == asked["key"] as? String }) else {
                throw ClipsFailure(sentence: "This sentence changed since you read it.", code: -32010)
            }
            setCheck(asked["scene"] as? String ?? "") { $0["yes"] = asked["holds"] as? Bool == true ? "person" : NSNull() }
            revision += 1
            return studio
        case "studio.source":
            video["sources"] = (video["sources"] as? [Any] ?? []) + [["id": "n1", "url": asked["url"] ?? "", "title": "A New Page", "site": "example.org", "sha": "n1", "readAt": ""]]
            revision += 1
            return studio
        case "studio.fact":
            video["facts"] = (video["facts"] as? [Any] ?? []) + [["id": "fn", "says": asked["says"] ?? "", "source": asked["source"] ?? "", "quote": asked["quote"] ?? ""]]
            revision += 1
            return studio
        case "studio.find":
            video["found"] = (video["found"] as? [Any] ?? []) + [["id": asked["id"] ?? "", "kind": "picture", "file": ["path": "/dev/null/taken.jpg", "sha": "t"], "title": asked["title"] ?? "", "archive": asked["archive"] ?? "", "page": asked["page"] ?? ""]]
            revision += 1
            return studio
        case "studio.make": return made
        case "studio.build": return build
        case "studio.yes": return ["jobs": [String]()]
        case "studio.still": return ["path": "/dev/null/\(asked["scene"] ?? "").jpg", "atSec": 1, "seconds": 2]
        default: return answers[method]
        }
    }
}
