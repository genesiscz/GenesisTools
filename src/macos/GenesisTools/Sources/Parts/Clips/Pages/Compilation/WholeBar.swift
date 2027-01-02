import AppKit
import SwiftUI
import UniformTypeIdentifiers

/// What holds for the whole video: the notes, the joins, the music, and how loud the clips are.
struct WholeBar: View {
    let model: CompilationModel
    let video: ClipsCompilation
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.wholeBar")
        Group {
            if Self.hasTwoRows(width) {
                Grid(alignment: .leading, horizontalSpacing: 18, verticalSpacing: 8) {
                    GridRow { notes; captions; joins }
                    GridRow { music; loudness; audience }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(alignment: .center, spacing: 6) {
                    notes
                    Spacer(minLength: 0)
                    if video.compilation.defaults.captions != nil {
                        captions
                        Spacer(minLength: 0)
                    }
                    joins
                    Spacer(minLength: 0)
                    music
                    Spacer(minLength: 0)
                    loudness
                    Spacer(minLength: 0)
                    audience
                }
            }
        }
        .padding(.horizontal, 16)
        .frame(width: width, height: Self.height(width))
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("The whole video")
    }

    /// In the smallest window six choices side by side cut each other's words, so they stand in two rows.
    private static func hasTwoRows(_ width: CGFloat) -> Bool { width < 660 }
    static func height(_ width: CGFloat) -> CGFloat { hasTwoRows(width) ? 92 : 62 }
    /// In one row each name stands over its choice until the window is so wide that all six have their place beside it.
    private var isStacked: Bool { !Self.hasTwoRows(width) && width < 1240 }

    private var notes: some View { part("Notes") { choice("Notes", notesTitle, items: noteItems) } }
    @ViewBuilder private var captions: some View {
        if video.compilation.defaults.captions != nil { part("Captions") { choice("Captions", captionsTitle, items: captionItems) } }
    }
    private var joins: some View { part("Joins") { choice("Joins", joinsTitle, items: joinItems) } }
    private var music: some View {
        part("Music") { choice("Music", Self.musicTitle(video), symbol: "music.note", items: musicItems).modifier(TooltipWhen(text: musicWarning)) }
    }
    private var loudness: some View {
        part("Same loudness") { choice("Loudness of every clip", Self.loudness(video.compilation.loudness.lufs).title, items: loudnessItems) }
    }
    @ViewBuilder private var audience: some View {
        if model.can(ClipsAPI.VideoAudience.name) { part("For") { VideoAudienceKey(model: model, video: video, isTight: isStacked) } }
    }

    @ViewBuilder private func part(_ name: String, @ViewBuilder control: () -> some View) -> some View {
        let label = Text(verbatim: name).font(ClipsFont.label(width < 1240 ? 11.5 : 12.5)).foregroundStyle(skin(.second)).fixedSize().accessibilityHidden(true)
        Group {
            if isStacked {
                VStack(alignment: .leading, spacing: 3) { label.padding(.leading, 4); control() }
            } else if Self.hasTwoRows(width) {
                HStack(spacing: 7) { label; control() }
            } else {
                HStack(spacing: 9) { label; control() }
            }
        }
        // The names come before the gaps between them.
        .layoutPriority(1)
    }

    private func choice(_ name: String, _ title: String, symbol: String? = nil, items: @escaping () -> [MenuButtonItem]) -> some View {
        MenuButton(style: PopStyle(), items: items) {
            HStack(spacing: 6) {
                if let symbol { Image(systemName: symbol).font(.system(size: 11, weight: .bold)).foregroundStyle(skin(.sound)) }
                Text(verbatim: title).lineLimit(1).truncationMode(.tail)
                Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .bold)).foregroundStyle(skin(.second))
            }
            // In one row a name has all the room that the others leave, and only then it gives way at its end.
            .frame(maxWidth: Self.hasTwoRows(width) ? 112 : nil)
            .fixedSize(horizontal: Self.hasTwoRows(width), vertical: false)
        }
        .disabled(!model.can(ClipsAPI.CompilationSet.name))
        .accessibilityLabel("\(name): \(title)")
    }

    // MARK: Notes and joins

    private func title(_ shown: Set<String>, _ styles: [ClipsStyle], none: String) -> String {
        guard let only = shown.first, shown.count == 1 else { return shown.isEmpty ? none : "Mixed" }
        return only == ClipsCompilation.Note.none ? none : styles.first { $0.id == only }?.title ?? only
    }

    private var notesTitle: String { title(Set(video.entries.map(\.shows.note.style)), model.noteStyles, none: "None") }
    private var joinsTitle: String { title(Set(video.entries.compactMap(\.shows.transition?.look)), model.joinStyles, none: "None") }

    /// Who has a choice of his own keeps it, and the menu says how many do.
    private func kept(_ count: Int) -> [MenuButtonItem] { count == 0 ? [] : [.divider, .note("\(NumberWords.of(count).capitalized) \(count == 1 ? "has its own and keeps it" : "have their own and keep it")")] }

    private func noteItems() -> [MenuButtonItem] {
        let now = video.compilation.defaults.note.style
        guard !model.noteStyles.isEmpty else { return [.note("The looks come with the next update")] }
        return model.noteStyles.map { style in .action(style.title, checked: style.id == now) { model.change(.allNotes(.init(style: style.id))) } }
            + [.divider, .action("No Notes", checked: now == ClipsCompilation.Note.none) { model.change(.allNotes(.init(style: ClipsCompilation.Note.none))) }] + kept(video.entries.count { $0.note != nil })
    }

    private var captionMenu: CaptionMenu { CaptionMenu(library: model.captionStyles) }
    private var captionsTitle: String {
        let shown = Set(video.entries.compactMap(\.shows.captions?.style))
        return shown.count > 1 ? "Mixed" : captionMenu.title(shown.first ?? video.compilation.defaults.captions?.style ?? ClipsCompilation.Captions.own)
    }

    private func captionItems() -> [MenuButtonItem] {
        captionMenu.items(now: video.compilation.defaults.captions?.style) { model.change(.allCaptions(.init(style: $0))) } + kept(video.entries.count { $0.captions != nil })
    }

    private func joinItems() -> [MenuButtonItem] {
        let now = video.compilation.defaults.transition.look
        guard !model.joinStyles.isEmpty else { return [.note("The looks come with the next update")] }
        return model.joinStyles.map { style in .action(style.title, checked: style.id == now, systemImage: JoinSign.symbol(style.id)) { model.change(.allJoins(.init(look: style.id, ms: nil))) } } + kept(video.entries.dropFirst().count { $0.transition != nil })
    }

    // MARK: Sound

    private static let volumes: [(title: String, value: Double)] = [("Quiet, under the voices", 0.12), ("Beside the voices", 0.25), ("Loud", 0.5)]

    private static func clips(_ video: ClipsCompilation, _ music: ClipsCompilation.Entry.OwnMusic) -> Int { video.entries.count { $0.shows.music == music } }

    /// The music under the whole, or what the clips bring with them.
    static func musicTitle(_ video: ClipsCompilation) -> String {
        if let music = video.compilation.music { return URL(fileURLWithPath: music.file).lastPathComponent }
        let heard = clips(video, .plays) + clips(video, .stays)
        return heard > 0 ? "In \(Plural.count(heard, "clip"))" : clips(video, .out) > 0 ? "Voices only" : "None"
    }

    private var musicWarning: String? {
        let plays = Self.clips(video, .plays)
        return plays == 0 ? nil : "Music plays in \(Plural.count(plays, "clip")). A site can mute or block the whole video for it. The menu takes it out."
    }

    /// One press for all clips; what the clips themselves are stays as it is.
    static func clipMusicItems(_ video: ClipsCompilation, set: @escaping (_ isOut: Bool) -> Void) -> [MenuButtonItem] {
        guard let now = video.compilation.clipMusic else { return [] }
        let plays = clips(video, .plays), stays = clips(video, .stays), unknown = clips(video, .unknown)
        var items: [MenuButtonItem] = [.divider]
        if now == "out" {
            items.append(.action("Only the Voices in the Clips", checked: true) { set(false) })
        } else if plays > 0 {
            items.append(.action("Take the Music out of \(Plural.count(plays, "Clip"))", systemImage: "waveform.badge.minus") { set(true) })
        } else if stays + unknown == 0 {
            items.append(.note("No music plays in the clips"))
        }
        if stays > 0 { items.append(.note("In \(Plural.count(stays, "clip")) the voice cannot stand alone, so the music stays")) }
        if unknown > 0 { items.append(.note("Nobody listened to \(Plural.count(unknown, "clip")) yet")) }
        return items
    }

    private func musicItems() -> [MenuButtonItem] {
        let music = video.compilation.music
        var items: [MenuButtonItem] = [.action(music == nil ? "Choose a File…" : "Another File…") { chooseMusic() }]
        if let music {
            items.append(.divider)
            for volume in Self.volumes { items.append(.action(volume.title, checked: abs(volume.value - music.volume) < 0.02) { model.change(.music(.init(file: music.file, volume: volume.value))) }) }
            items += [.divider, .action("Show the File") { PathOpener.reveal(music.file) }, .action("No Music") { model.change(.music(nil)) }]
        }
        return items + Self.clipMusicItems(video) { model.change(.clipMusic(isOut: $0)) }
    }

    private func chooseMusic() {
        let panel = NSOpenPanel()
        panel.allowedContentTypes = [.audio]
        panel.message = "The music under the whole video. You need the right to use it."
        guard panel.runModal() == .OK, let file = panel.url else { return }
        model.change(.music(.init(file: file.path, volume: video.compilation.music?.volume ?? Self.volumes[1].value)))
    }

    /// Every clip is brought to one loudness; this is which one.
    static let loudnesses: [(title: String, lufs: Double, words: String)] = [("Quieter", -18, "Quieter"), ("Normal", -14, "Normal, as the sites play it"), ("Louder", -11, "Louder")]
    static func loudness(_ lufs: Double) -> (title: String, lufs: Double, words: String) { loudnesses.first { abs($0.lufs - lufs) < 0.5 } ?? ("\(Int(lufs)) LUFS", lufs, "") }

    private func loudnessItems() -> [MenuButtonItem] {
        Self.loudnesses.map { one in .action("\(one.words) (\(Int(one.lufs)) LUFS)", checked: abs(one.lufs - video.compilation.loudness.lufs) < 0.5) { model.change(.loudness(one.lufs)) } } + [.divider, .note("Every clip is drawn again")]
    }
}

/// A choice that opens a menu.
struct PopStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View { Face(configuration: configuration) }

    private struct Face: View {
        let configuration: Configuration
        @Environment(\.clipsSkin) private var skin
        @State private var isPointed = false

        var body: some View {
            let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
            configuration.label.font(ClipsFont.name(13)).foregroundStyle(skin(.text)).padding(.horizontal, 10).frame(height: 28)
                .background(shape.fill(skin(.text).opacity(configuration.isPressed ? 0.17 : isPointed ? 0.13 : 0.085)))
                .contentShape(shape).onHover { isPointed = $0 }
        }
    }
}
