import SwiftUI

/// The clips that viewers made of the moment in front, in a list behind one key, and the recording at its own site at
/// this second.
struct ViewerClipsKeys: View {
    let shell: ShellModel
    let activity: ClipsActivity
    let spike: ClipsActivity.Spike?
    @State private var showsList = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.viewerClips")
        if let spike {
            let clips = activity.viewerClips(of: spike)
            if !clips.isEmpty {
                Button(Plural.count(clips.count, "viewer clip")) { showsList = true }.buttonStyle(.clipsKey())
                    .instantTooltip("The clips that viewers made of this moment")
                    .popover(isPresented: $showsList) { list(clips) }
            }
            if let page = spike.link.flatMap(URL.init) {
                Button("Open at \(Self.site(activity.vod.site))") { NSWorkspace.shared.open(page) }.buttonStyle(.clipsKey())
                    .instantTooltip("The recording at \(ClipsTime.clock(spike.fromSec)), in the browser")
            }
        }
    }

    private func list(_ clips: [ClipsActivity.ViewerClip]) -> some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(clips.enumerated()), id: \.offset) { _, clip in ViewerClipRow(shell: shell, clip: clip) }
            }
            .padding(14)
        }
        .frame(width: 420, height: min(340, CGFloat(clips.count) * 36 + 28))
        .environment(\.clipsSkin, skin)
    }

    static func site(_ id: String) -> String {
        switch id {
        case "twitch": "Twitch"
        case "kick": "Kick"
        case "youtube": "YouTube"
        default: "the site"
        }
    }
}

private struct ViewerClipRow: View {
    let shell: ShellModel
    let clip: ClipsActivity.ViewerClip
    @Environment(\.clipsSkin) private var skin

    private var says: String {
        let views = clip.views.formatted(.number.locale(Locale(identifier: "en_US"))) + (clip.views == 1 ? " view" : " views")
        return clip.by.map { "\(views), by \($0)" } ?? views
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.viewerClipRow")
        HStack(spacing: 8) {
            Text(verbatim: clip.title).font(ClipsFont.read(13)).foregroundStyle(skin(.text)).lineLimit(1)
            Text(verbatim: says).font(ClipsFont.read(12)).monospacedDigit().foregroundStyle(skin(.second)).lineLimit(1).layoutPriority(1)
            Spacer(minLength: 4)
            IconButton(systemName: "arrow.up.right", tooltip: "Open this clip at its site", size: 12, tint: skin(.second)) {
                if let url = URL(string: clip.url) { NSWorkspace.shared.open(url) }
            }
            IconButton(systemName: "arrow.right.to.line", tooltip: "Go to \(ClipsTime.clock(clip.atSec)) in the recording", size: 12, tint: skin(.second)) {
                shell.go(toSecond: clip.atSec)
            }
        }
    }
}
