import Foundation

extension ClipsPlan.Card {
    /// The label that the post carries for a programme that pays.
    var label: String? {
        switch rows.lazy.compactMap(\.disclosure).first(where: { $0 != "none" }) {
        case "paid": "paid"
        case "own-brand": "own brand"
        default: nil
        }
    }
}

extension ClipsPlan {
    /// The label that every post of these days has. Then it is said once over them and on no card.
    var sharedLabel: String? {
        let labels = cards.map(\.label)
        guard labels.count > 1, let first = labels[0], labels.allSatisfy({ $0 == first }) else { return nil }
        return first
    }
}

/// A programme pays only for a clip whose link was handed in, so the card of a post that is out says the day, or that it is
/// still to do.
extension ShellModel {
    func program(of clip: String) -> String? { card(clip)?.streamer.flatMap { slug in streamers.first { $0.slug == slug }?.program } }

    /// Where the programme of this clip's streamer wants the link.
    func submit(of clip: String) -> ClipsSubmit? { card(clip)?.streamer.flatMap { slug in streamers.first { $0.slug == slug }?.submit } }

    func linkSays(_ post: ClipsPlan.Card) -> (words: String, isMissing: Bool)? {
        guard post.group == .out else { return nil }
        if let sent = post.rows.compactMap({ ClipsTime.date($0.submittedAt) }).max() { return ("Link sent \(ClipsTime.date(sent))", false) }
        return unsentLink(post) == nil ? nil : ("Link not sent", true)
    }

    /// The post that is out and whose programme has not got its link yet.
    func unsentLink(_ post: ClipsPlan.Card) -> ClipsPlanRow? {
        guard post.group == .out, program(of: post.clipId) != nil, post.rows.allSatisfy({ $0.submittedAt == nil }) else { return nil }
        return post.rows.first { $0.url != nil }
    }

    func sentLink(of row: ClipsPlanRow) {
        HubMainBusy.measure("clips.posting.sentLink")
        Task {
            do {
                let span = HubPerf.begin("clips.posting.sentLink", row.clipId, awaits: true)
                defer { span.end() }
                _ = try await backend.call(ClipsAPI.AddPublication.self, .init(clipId: row.clipId, channelId: row.channelId, platform: row.platform, url: row.url, submitted: true))
                await posting.read()
            } catch { work.notice = .init(ClipsService.failure(error, of: ClipsAPI.AddPublication.name)) }
        }
    }
}
