import AVFoundation

/// Answers the window from a file of invented data (`src/clips/lib/service/__fixtures__/window.json`), for pictures and
/// tests. Decisions change its copy in memory, so a test can keep, drop and undo; it starts no job and writes nothing.
@MainActor
final class FixtureBackend: ClipsBackend {
    var onSignal: ((ClipsSignal) -> Void)?
    var data: [String: Any]
    /// The method names in the order they were called.
    private(set) var calls: [String] = []
    /// What each method was asked last.
    private(set) var asked: [String: [String: Any]] = [:]
    private var webcams: [String: Any] = [:]
    private var posts: [[String: Any]] = []
    /// The posts that were confirmed, by the name of what was shown.
    private(set) var sent: [String] = []
    /// Each clip before each change of its edit, and what was taken back, by the clip.
    var before: [String: [[String: Any]]] = [:]
    var redone: [String: [[String: Any]]] = [:]
    /// How many stills were drawn.
    var stills = 0
    private var frames: [Int: CGImage] = [:]
    /// Methods that fail with this sentence, for the failed states.
    var failures: [String: ClipsFailure] = [:]

    /// A movie on disk, or an address, that plays as every recording and every clip.
    var movie: String?
    /// An upright movie that plays as the result of every clip.
    var result: String?
    /// The movie of the edit without any proposal, when it is not the same file.
    var resultWithout: String?
    /// A picture that stands for every prepared clip.
    var poster: String?

    init(file: URL) throws {
        let object = try JSONSerialization.jsonObject(with: Data(contentsOf: file))
        data = object as? [String: Any] ?? [:]
    }

    /// A first start: nothing was found and nothing was cut.
    static func empty() -> FixtureBackend { FixtureBackend(data: [:]) }

    private init(data: [String: Any]) { self.data = data }

    func start() { onSignal?(.connected) }

    func call<M: ClipsMethod>(_ method: M.Type, _ params: M.Params) async throws -> M.Result {
        calls.append(M.name)
        if let failure = failures[M.name] { throw failure }
        let asked = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any] ?? [:]
        self.asked[M.name] = asked
        if M.name == "recording.stream", movie == nil {
            throw ClipsFailure(sentence: "This recording plays on its own page only", code: -32002)
        }
        guard let answer = answer(M.name, asked) else {
            throw ClipsFailure(sentence: "The invented data has no answer to \(M.name).", code: -32601)
        }
        return try JSONDecoder().decode(M.Result.self, from: JSONSerialization.data(withJSONObject: answer))
    }

    /// The answers of the pages around the clip, from files of their own.
    var pages: PagesFixture?
    var methods: Set<String> { pages?.methods ?? [] }

    func run(_ method: String, _ params: [String: ClipsJSON]) async throws {
        calls.append(method)
        asked[method] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(params)) as? [String: Any] ?? [:]
        if let failure = failures[method] { throw failure }
    }

    private func answer(_ method: String, _ asked: [String: Any]) -> Any? {
        if let own = pages?.answer(method, asked) { return own }
        let vod = asked["vodId"] as? String ?? "", clip = asked["clipId"] as? String ?? ""
        switch method {
        case "overview":
            if var overview = data["overview"] as? [String: Any] {
                overview["drafts"] = drafts.map { row in
                    guard row["ready"] as? Bool == true else { return row }
                    return row.merging(["preview": result as Any, "poster": poster as Any]) { _, new in new }
                }
                return overview
            }
            return ["streamers": [Any](), "channels": [Any](), "publications": [Any](), "recordings": [Any](), "clips": [Any]()]
        case "recording.open":
            let label = "Finding the spikes of a recording"
            return ["job": ["id": "open-\(calls.count)", "kind": "recording.open", "label": label, "state": "queued", "target": ["url": asked["url"] ?? ""]] as [String: Any]]
        case "recording.activity": return entry("activity", vod)
        case "recording.candidates": return entry("candidates", vod)
        case "recording.stream": return movie.map { $0.hasPrefix("http") ? $0 : URL(fileURLWithPath: $0).absoluteString }.map { ["url": $0, "previewUrl": $0] }
        case "clip.get":
            return detail(clip)
        case "clip.preview":
            let name = (asked["proposalId"] as? String)?.split(separator: ":").first.map(String.init)
            let rows = (entry("clips", clip) as? [String: Any])?["proposals"] as? [[String: Any]] ?? []
            let row = rows.first { $0["id"] as? String == name }
            let from = max(0, (row?["atSec"] as? Double ?? 0) - 1), to = (row?["toSec"] as? Double ?? 40) + 1
            let path = name == nil ? resultWithout ?? result : result
            return path.map { ["status": "ready", "path": $0, "spans": [["atSec": 0, "fromSec": from, "toSec": to, "speed": 1]]] }
        case "draft.set":
            guard let index = drafts.firstIndex(where: { $0["clipId"] as? String == clip }) else { return nil }
            drafts[index]["state"] = asked["state"]
            return ["draft": drafts[index]]
        case "prepare.status": return ["runs": data["runs"] ?? [Any]()]
        case "publication.count", "publication.views":
            var overview = data["overview"] as? [String: Any] ?? [:]
            var rows = overview["publications"] as? [[String: Any]] ?? []
            guard let index = rows.firstIndex(where: { $0["clipId"] as? String == clip && $0["platform"] as? String == asked["platform"] as? String }) else { return nil }
            // The invented site gives a number to every link but one of TikTok or Instagram without one.
            let count = asked["count"] as? Int ?? (rows[index]["views"] as? [[String: Any]])?.last?["count"] as? Int
            if let count { rows[index]["views"] = (rows[index]["views"] as? [[String: Any]] ?? []) + [["at": ISO8601DateFormatter().string(from: Date()), "count": count]] }
            overview["publications"] = rows
            data["overview"] = overview
            return method == "publication.count" ? ["publication": rows[index], "counted": count != nil] : ["publication": rows[index]]
        case "channel.add":
            let channel: [String: Any] = ["id": "channel-\(calls.count)", "name": asked["name"] ?? "", "scope": ["kind": "mixed"], "accounts": asked["accounts"] ?? [Any]()]
            var overview = data["overview"] as? [String: Any] ?? [:]
            overview["channels"] = (overview["channels"] as? [Any] ?? []) + [channel]
            data["overview"] = overview
            return ["channel": channel]
        case "publisher.list": return ["publishers": data["publishers"] ?? [Any]()]
        case "post.status": return ["posts": posts]
        case "post.preview":
            guard var preview = (data["postPreviews"] as? [String: [String: Any]])?[asked["platform"] as? String ?? ""] else { return nil }
            if let caption = asked["caption"] { preview["caption"] = caption }
            if let chosen = asked["settings"] as? [String: String] {
                preview["fields"] = (preview["fields"] as? [[String: Any]] ?? []).map { $0.merging(["value": chosen[$0["id"] as? String ?? ""] ?? $0["value"] ?? NSNull()]) { _, new in new } }
            }
            if let label = asked["disclosure"] {
                preview["disclosure"] = label
                preview["findings"] = (preview["findings"] as? [[String: Any]] ?? []).filter { $0["rule"] as? String != "disclosure" }
            }
            if let poster { preview["picture"] = poster }
            let findings = preview["findings"] as? [[String: Any]] ?? []
            preview["ready"] = !findings.contains { $0["status"] as? String == "missing" }
            preview["fingerprint"] = "shown-\(asked["platform"] ?? "")-\(asked["caption"] ?? "")-\(asked["disclosure"] ?? "")"
            return ["preview": preview]
        case "post.start":
            guard asked["confirmed"] as? Bool == true else { return nil }
            let platform = asked["platform"] as? String ?? ""
            sent.append(asked["fingerprint"] as? String ?? "")
            posts.append(["clipId": clip, "channelId": asked["channelId"] ?? "", "platform": platform, "state": platform == "tiktok" ? "needs-person" : "published",
                          "message": NSNull(), "url": platform == "tiktok" ? NSNull() : "https://example.com/reel/1",
                          "title": platform == "tiktok" ? "Finish it in the TikTok app." : "Out since 18:00.", "acts": platform == "tiktok" ? ["open", "done"] : ["open", "again"],
                          "afterwards": platform == "tiktok" ? ["Open the TikTok app of this account and tap the message in the inbox.", "Paste the caption. A draft arrives without it."] : [String]()])
            return ["job": ["id": "post-\(posts.count)", "kind": "post.start", "label": "Posting to \(platform)", "state": "done", "target": ["clipId": clip, "url": platform]]]
        case "clip.check": return data["check"]
        case "effects.list": return ["effects": effects(asked["streamer"] as? String)]
        case "effects.set":
            data["effects"] = (data["effects"] as? [[String: Any]] ?? []).map { row in
                guard row["id"] as? String == asked["effect"] as? String else { return row }
                var row = row
                if let on = asked["on"] { row["on"] = on }
                if let comes = asked["comes"] as? String { (row["comes"], row["on"]) = (comes, comes != "never") }
                if asked["reset"] != nil {
                    row["learned"] = ["accepted": 0, "dropped": 0, "droppedInARow": 0]
                    row["silent"] = false
                }
                return row
            }
            return ["effects": effects(asked["streamer"] as? String)]
        case "clip.post.set":
            var post = (entry("clips", clip) as? [String: Any])?["post"] as? [String: Any] ?? [:]
            for field in ["title", "hook"] {
                if let words = asked[field] as? String { post[field] = words.isEmpty ? NSNull() : words }
            }
            for field in ["text", "tags"] { if let words = asked[field] { post[field] = words } }
            put("post", post, clip: clip)
            return ["post": post]
        case "clip.notes.check":
            var notes = (entry("clips", clip) as? [String: Any])?["notes"] as? [String: Any] ?? [:]
            notes["checks"] = (notes["checks"] as? [Any] ?? []) + [asked]
            put("notes", notes, clip: clip)
            return ["notes": notes]
        case "streamer.webcam.get": return ["box": webcams[asked["streamer"] as? String ?? ""] ?? NSNull()]
        case "streamer.webcam.set":
            webcams[asked["streamer"] as? String ?? ""] = asked["box"]
            let found = ((entry("clips", clip) as? [String: Any])?["webcam"] as? [String: Any])?["box"] as? [String: Double]
            let box = asked["box"] as? [String: Double]
            put("webcam", NSNull(), clip: clip)
            // The service looks again when the frame went somewhere else.
            return ["box": asked["box"] ?? NSNull(), "rescan": box.map { abs($0["x", default: 0] - (found?["x"] ?? 0)) > 0.2 } ?? false]
        case "job.list": return ["jobs": data["jobs"] ?? [Any]()]
        case "clip.transcribe":
            return ["status": "confirm", "durationSec": 33, "reason": "The source has no captions."]
        case "candidate.set":
            return change("candidates", vod, list: "candidates", ids: [asked["id"] as? String ?? ""], to: asked["state"]).first.map { ["candidate": $0] }
        case "proposal.set":
            if asked["state"] as? String == "accepted" || (asked["ids"] as? [String] ?? []).contains(where: { isAccepted($0, clip) }) { remember(clip) }
            for name in asked["ids"] as? [String] ?? [] {
                let parts = name.split(separator: ":").map(String.init)
                _ = change("clips", clip, list: "proposals", ids: [parts[0]], to: asked["state"], variant: parts.count > 1 ? parts[1] : nil)
            }
            return detail(clip)?.merging(["warnings": [Any]()]) { _, new in new }
        case "clip.undo":
            return takeBack(clip)
        default: return editing(method, asked, clip: clip)
        }
    }

    private func isAccepted(_ id: String, _ clip: String) -> Bool {
        ((entry("clips", clip) as? [String: Any])?["proposals"] as? [[String: Any]] ?? []).contains { $0["id"] as? String == id && $0["state"] as? String == "accepted" }
    }

    /// One frame of the movie that plays as every clip.
    func frame(at second: Double) -> CGImage? {
        guard let movie, !movie.hasPrefix("http") else { return nil }
        if let known = frames[Int(second * 5)] { return known }
        let maker = AVAssetImageGenerator(asset: AVURLAsset(url: URL(fileURLWithPath: movie)))
        maker.maximumSize = CGSize(width: 1280, height: 1280)
        let frame = try? maker.copyCGImage(at: CMTime(seconds: min(second, 28), preferredTimescale: 600), actualTime: nil)
        frames[Int(second * 5)] = frame
        return frame
    }

    func put(whole clip: [String: Any], clip id: String) {
        guard var all = data["clips"] as? [String: Any] else { return }
        all[id] = clip
        data["clips"] = all
    }

    /// The invented lessons belong to one streamer; without one there are none.
    private func effects(_ streamer: String?) -> [[String: Any]] {
        (data["effects"] as? [[String: Any]] ?? []).map { row in
            streamer == "alice-live" ? row : row.merging(["learned": NSNull(), "silent": false]) { _, own in own }
        }
    }

    /// One field of a clip's detail, for a test.
    func put(field: String, _ value: Any, clip: String) { put(field, value, clip: clip) }

    private func put(_ field: String, _ value: Any, clip: String) {
        guard var all = data["clips"] as? [String: Any], var one = all[clip] as? [String: Any] else { return }
        one[field] = value
        all[clip] = one
        data["clips"] = all
    }

    private var drafts: [[String: Any]] {
        get { (data["overview"] as? [String: Any])?["drafts"] as? [[String: Any]] ?? [] }
        set {
            var overview = data["overview"] as? [String: Any] ?? [:]
            overview["drafts"] = newValue
            data["overview"] = overview
        }
    }

    func entry(_ group: String, _ id: String) -> Any? { (data[group] as? [String: Any])?[id] }

    private func change(_ group: String, _ id: String, list: String, ids: [String], to state: Any?, variant: String? = nil) -> [[String: Any]] {
        guard var all = data[group] as? [String: Any], var one = all[id] as? [String: Any], var rows = one[list] as? [[String: Any]] else { return [] }
        for index in rows.indices where ids.contains(rows[index]["id"] as? String ?? "") {
            rows[index]["state"] = state
            if let variant { rows[index]["variant"] = variant }
        }
        one[list] = rows
        all[id] = one
        data[group] = all
        return rows.filter { ids.contains($0["id"] as? String ?? "") }
    }
}
