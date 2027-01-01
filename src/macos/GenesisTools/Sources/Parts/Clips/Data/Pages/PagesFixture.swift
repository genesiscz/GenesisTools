import Foundation

/// The answers of the pages from a file: one entry for each method. A decision changes the copy in memory, so a test can
/// keep, drop and take back. Paths of pictures stand relative to the file.
@MainActor
final class PagesFixture {
    private var answers: [String: Any]

    init(file: URL) throws {
        let folder = file.deletingLastPathComponent()
        let read = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any] ?? [:]
        // The service's own fixtures hold each answer under its method, beside the params of the call.
        let methods = (read["methods"] as? [String: [String: Any]])?.compactMapValues { $0["result"] }
        answers = Self.placed(methods ?? read, in: folder) as? [String: Any] ?? [:]
    }

    /// The names that a service with these answers would say in its hello.
    var methods: Set<String> { Set(answers.keys) }

    /// Answers of another file go beside these.
    func add(_ other: PagesFixture) { answers.merge(other.answers) { own, _ in own } }

    /// "~/pictures/a.png" is beside the file.
    private static func placed(_ value: Any, in folder: URL) -> Any {
        switch value {
        case let text as String: text.hasPrefix("~/") ? folder.appendingPathComponent(String(text.dropFirst(2))).path : text
        case let list as [Any]: list.map { placed($0, in: folder) }
        case let fields as [String: Any]: fields.mapValues { placed($0, in: folder) }
        default: value
        }
    }

    func answer(_ method: String, _ asked: [String: Any]) -> Any? {
        if method == "studio.set", let change = asked["change"] as? [String: Any] { write(change) }
        if method == "draft.set", let id = asked["clipId"] as? String, let state = asked["state"] as? String { decide(id, state) }
        // {"by": "platform", "youtube": {…}} answers each value of one param in its own way, and that one may ask again.
        var answer = answers[method]
        // {"as": "studio.get"} is the answer of that one, so that a long one stands in the file once.
        if let other = (answer as? [String: Any])?["as"] as? String { answer = answers[other] }
        while let each = answer as? [String: Any], let key = each["by"] as? String { answer = asked[key].flatMap { each["\($0)"] } }
        return answer
    }

    /// The script as somebody changed it, so that a picture shows the row after the change.
    private func write(_ change: [String: Any]) {
        guard var studio = answers["studio.get"] as? [String: Any], var video = studio["video"] as? [String: Any], let revision = video["revision"] as? Int else { return }
        video["revision"] = revision + 1
        if let scenes = change["scenes"] as? [[String: Any]] { video["scenes"] = scenes.map { $0.merging(["verdict": NSNull()]) { own, _ in own } } }
        if let voice = change["voice"], var series = video["series"] as? [String: Any] {
            series["voice"] = voice
            video["series"] = series
        }
        studio["video"] = video
        answers["studio.get"] = studio
    }

    private func decide(_ id: String, _ state: String) {
        let stage = ["picked": "kept", "dropped": "dropped"][state] ?? "new"
        answers = answers.mapValues { Self.set(stage, of: id, in: $0) }
    }

    private static func set(_ stage: String, of id: String, in value: Any) -> Any {
        switch value {
        case let list as [Any]: return list.map { set(stage, of: id, in: $0) }
        case var fields as [String: Any]:
            if fields["clipId"] as? String == id, fields["stage"] != nil {
                fields["stage"] = stage
                return fields
            }
            return fields.mapValues { set(stage, of: id, in: $0) }
        default: return value
        }
    }
}
