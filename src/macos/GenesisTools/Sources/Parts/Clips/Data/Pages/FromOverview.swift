import Foundation

// A service that does not know the pages yet still has the drafts, the recordings and the streamers. The pages are made from
// them, with fewer facts: no curve, no cut-out, and the sentences in the place of the numbers.
extension ClipCard {
    init(draft: ClipsDraft, recordingId: String?, atSec: Double?) {
        let stage: Stage = switch draft.state {
        case .draft: .new
        case .picked, .exported: .kept
        case .dropped: .dropped
        }
        let why = draft.reasons.compactMap(ClipsWhy.init(sentence:))
        // A folder holds clips that viewers had made already; a recording is where the app found its own.
        self.init(clipId: draft.clipId, title: draft.title, streamer: draft.streamer, durationSec: draft.durationSec, stage: stage, ready: draft.ready,
                  step: draft.ready ? nil : "In work", atSec: atSec, recordingId: recordingId, origin: recordingId?.hasPrefix("folder-") == true ? "viewers" : "app", decidedBy: nil,
                  why: why, main: why.first?.reason, marks: nil,
                  warnings: draft.notes.map { ClipsWarning(kind: "note", short: ClipsWarning.short($0), say: $0) }, gone: nil, poster: draft.poster, preview: draft.preview,
                  sound: nil, cover: nil, out: nil, emote: nil)
    }

    init(clip: ClipsOverview.ClipRow, posts: [ClipsPublication]) {
        let own = posts.filter { $0.clipId == clip.id }
        self.init(clipId: clip.id, title: clip.title, streamer: clip.streamer, durationSec: clip.durationSec, stage: own.isEmpty ? .new : .out, ready: true,
                  step: nil, atSec: nil, recordingId: nil, origin: "person", decidedBy: nil, why: [], main: nil, marks: nil, warnings: [], gone: nil, poster: nil, preview: nil,
                  sound: nil, cover: nil, out: own.isEmpty ? nil : own.map { Out(platform: $0.platform, views: $0.views.last?.count, url: $0.url) }, emote: nil)
    }
}

extension ClipsWarning {
    /// Two or three words for the head of the stage. The whole sentence is one rest of the pointer away.
    static func short(_ sentence: String) -> String {
        if let music = sentence.firstMatch(of: #/[Mm]usic plays for (\d+) of/#) { return "\(music.1) s of music" }
        if sentence.hasPrefix("No sentence and no pause") {
            let sides = ["start", "end"].filter { sentence.contains("the \($0)") }
            return "Rough " + sides.joined(separator: " and ")
        }
        return sentence.count <= 24 ? sentence : "Look once"
    }
}

extension ClipsWhy {
    /// The reason that a saved sentence names, or nil when it only tells something ("they called it …"). Only for clips from
    /// before the reasons were numbers.
    init?(sentence: String) {
        let words = sentence.lowercased(), names = { (parts: [String]) in parts.contains(where: words.contains) }
        let number = words.split(separator: " ").lazy.compactMap { Int($0) }.first
        if names(["not loaded", "they called"]) { return nil }
        let reason: ClipsReason
        if names(["viewer"]) {
            reason = .viewers
        } else if names(["shout", "scream", "gasp"]) {
            reason = .shout
        } else if words.hasPrefix("he laugh") {
            reason = .laugh
        } else if names(["chat", "people", "wrote"]) {
            reason = .chat
        } else if names(["music", "loud", "sound"]) {
            reason = .sound
        } else {
            return nil
        }
        self.init(signal: "", reason: reason, score: 1, weight: 1, count: reason == .viewers ? number : nil, fromSec: 0, toSec: 0,
                  say: reason == .viewers && number != nil ? "\(number ?? 0) clipped it" : sentence)
    }
}

extension ClipsToday {
    init(_ overview: ClipsOverview) {
        var order: [String] = [], groups: [String: [ClipsDraft]] = [:]
        for draft in overview.drafts ?? [] {
            let source = draft.sourceId ?? ""
            if groups[source] == nil { order.append(source) }
            groups[source, default: []].append(draft)
        }
        let names = Dictionary(overview.streamers.map { ($0.slug, $0.name) }, uniquingKeysWith: { own, _ in own })
        let streams = order.map { source -> Stream in
            let recording = overview.recordings.first { $0.id == source }, drafts = groups[source] ?? []
            let streamer = recording?.streamer ?? drafts.first?.streamer
            return Stream(recordingId: source, title: recording?.title ?? "", streamer: streamer, name: streamer.map { names[$0] ?? $0 } ?? "", startedAt: nil,
                          durationSec: recording?.durationSec ?? 0, chat: nil, sound: nil, peaks: [], moments: [], note: nil,
                          clips: drafts.map { ClipCard(draft: $0, recordingId: source, atSec: $0.fromSec) })
        }
        self.init(since: "", streams: streams, posts: [], asks: [], views: [], live: [], unreadable: [])
    }
}

extension ClipsStreamerRow {
    init(_ row: ClipsOverview.Streamer, mark: Int) {
        self.init(slug: row.slug, name: row.name, picture: nil, mark: mark, live: false, watched: true, after: .nothing, count: 8, waiting: 0, verdict: row.verdict, program: row.program)
    }
}
