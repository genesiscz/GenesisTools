import SwiftUI

/// The choice of captions: a style of the library for all of them, what each clip has, or none.
struct CaptionMenu {
    let library: ClipsCaptions?

    func title(_ style: String) -> String {
        switch style {
        case ClipsCompilation.Captions.own: "Own"
        case ClipsCompilation.Captions.none: "None"
        default: library?.styles.first { $0.id == style }?.title ?? style.replacingOccurrences(of: "-", with: " ").capitalized
        }
    }

    /// `now` has the check mark. The styles stand in their groups, because there are more than thirty.
    func items(now: String?, set: @escaping (String) -> Void) -> [MenuButtonItem] {
        func one(_ title: String, _ style: String) -> MenuButtonItem { .action(title, checked: style == now) { set(style) } }
        let groups: [MenuButtonItem] = (library?.groups ?? []).compactMap { group in
            let styles = library?.styles.filter { $0.group == group.id } ?? []
            return styles.isEmpty ? nil : .submenu(styles.contains { $0.id == now } ? "\(group.title) ✓" : group.title, styles.map { one($0.title, $0.id) })
        }
        return [one("As in Each Clip", ClipsCompilation.Captions.own), one("No Captions", ClipsCompilation.Captions.none), .divider]
            + (groups.isEmpty ? [.note("The styles come with the next update")] : [.note("One style:")] + groups)
    }
}

/// The captions of one clip in this video, on one line.
struct CaptionBox: View {
    let model: CompilationModel
    let entry: ClipsCompilation.Entry
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.captionBox")
        if let shown = entry.shows.captions {
            let menu = CaptionMenu(library: model.captionStyles)
            HStack(spacing: 8) {
                Text("Its captions").font(ClipsFont.name(14.5)).foregroundStyle(skin(.text)).fixedSize().accessibilityAddTraits(.isHeader)
                if let why = Self.why(shown.state) { Image(systemName: "hand.raised.fill").font(.system(size: 11)).foregroundStyle(skin(.second)).instantTooltip(why).accessibilityLabel(why) }
                Spacer(minLength: 4)
                if entry.captions != nil { IconButton(systemName: "arrow.uturn.backward", tooltip: "Take the captions of the whole video again") { model.change(.captions(entry.id, nil)) }.foregroundStyle(skin(.second)) }
                MenuButton(style: PopStyle(), items: { menu.items(now: shown.style) { model.change(.captions(entry.id, .init(style: $0))) } }) {
                    HStack(spacing: 6) {
                        Text(verbatim: Self.shows(shown, menu)).lineLimit(1)
                        Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .bold)).foregroundStyle(skin(.second))
                    }
                }
                .fixedSize()
                .accessibilityLabel("Its captions: \(Self.shows(shown, menu))")
            }
            .padding(.horizontal, 13).padding(.vertical, 7)
            .background(RoomGround())
        }
    }

    /// What stands in the picture, and not only what was asked for.
    static func shows(_ shown: ClipsCompilation.Entry.ShownCaptions, _ menu: CaptionMenu) -> String {
        switch shown.state {
        case "by-hand", "own", "no-style": "As in the clip"
        case "none": shown.style == ClipsCompilation.Captions.none ? "None" : "No words in it"
        default: menu.title(shown.style)
        }
    }

    static func why(_ state: String) -> String? {
        switch state {
        case "by-hand": "You changed the captions of this clip by hand, so the style of the video leaves them"
        case "no-style": "The style of the video is not in the library any more, so the clip shows its own"
        default: nil
        }
    }
}
