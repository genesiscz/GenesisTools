import GenesisKitEditing
import SwiftUI

/// The recording has no player here: its own page shows the moment instead.
struct PlayerUnavailable: View {
    let sentence: String
    let page: URL?
    let second: Double

    var body: some View {
        if let page {
            PaneMessage(title: sentence, symbol: "play.slash", button: "Watch it at \(ClipsTime.clock(second)) on the site") {
                ClipsPage.open(ClipsPage.at(second, of: page))
            }
        } else {
            PaneMessage(title: sentence, symbol: "play.slash")
        }
    }
}

enum ClipsPage {
    /// Opens a page of the web in the browser. An address that a site or a source gave is nothing else than that: a file or the
    /// scheme of another app does not open.
    @MainActor static func open(_ address: URL?) { if let address, isWeb(address) { NSWorkspace.shared.open(address) } }

    static func isWeb(_ address: URL) -> Bool { ["https", "http"].contains(address.scheme?.lowercased()) && address.host?.isEmpty == false }

    /// The page of a recording at one second, in the way each site reads it. Kick has no such address.
    static func at(_ second: Double, of page: URL) -> URL {
        guard var parts = URLComponents(url: page, resolvingAgainstBaseURL: false), let host = parts.host else { return page }
        let whole = max(0, Int(second))
        let time: String? = if host.hasSuffix("twitch.tv") {
            "\(whole / 3600)h\(whole / 60 % 60)m\(whole % 60)s"
        } else if host.hasSuffix("youtube.com") || host.hasSuffix("youtu.be") {
            "\(whole)"
        } else {
            nil
        }
        guard let time else { return page }
        parts.queryItems = (parts.queryItems ?? []).filter { $0.name != "t" } + [URLQueryItem(name: "t", value: time)]
        return parts.url ?? page
    }
}

/// The picture of the window's own player.
struct PlayerSurface: View {
    let player: ClipsPlayer

    var body: some View {
        let _ = RenderProbe.hit("clips.playerSurface")
        GenesisKitEditing.PlayerSurface(player.av, ground: .clear, isUp: { [weak player] in player?.pictureIsUp($0) })
    }
}

extension ClipsPlayer: TimelineClock {
    var outUs: Int64 { Int64(sec: second) }
}
