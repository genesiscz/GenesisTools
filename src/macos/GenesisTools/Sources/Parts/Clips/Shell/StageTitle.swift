import SwiftUI

/// The line over the clip: its name, and after it only signs. What a sign means stands in a small sheet that a click opens, so
/// that no word is ever cut to "Cut in the…".
struct StageTitle: View {
    let shell: ShellModel
    let card: ClipCard
    var isTight = false
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.stageTitle")
        // The words of a single warning are said when the whole name still fits beside them.
        ViewThatFits(in: .horizontal) {
            if warnings.count == 1 { row(says: true) }
            row(says: false)
        }
    }

    private func row(says: Bool) -> some View {
        HStack(spacing: 8) {
            if says { Text(verbatim: card.title).font(ClipsFont.part(20)).tracking(-0.2).lineLimit(1).fixedSize().foregroundStyle(skin(.text)).accessibilityAddTraits(.isHeader) } else { name.layoutPriority(1) }
            Spacer(minLength: 0)
            HStack(spacing: 6) {
                places
                if let by = shell.saysWho(card) { StageMark(symbol: "hand.raised.fill", tint: skin(.second), title: by, rows: [.init(id: 0, words: "You can still drop it. Nothing goes out without your click.")]) }
                if !warnings.isEmpty { StageMark(symbol: "exclamationmark.triangle.fill", tint: skin(.warning), words: says ? card.warnings.first { card.lost == nil || $0.kind != "holes" }?.short : nil, title: warnings.count == 1 ? "Look once before you post it" : "\(warnings.count) things to look at", rows: warnings, go: { shell.player.seek($0) }) }
                if card.isShown, card.plays != nil {
                    // On a small stage the name needs the room, and J and L change the speed as well.
                    if !isTight || shell.player.speed != 1 { StageSpeed(player: shell.player) }
                    StageSpeaker(player: shell.player)
                }
            }
            .fixedSize()
        }
    }

    /// A long name takes smaller letters first and a second line after that. It is never cut while there is room.
    private var name: some View {
        ViewThatFits(in: .horizontal) {
            Text(verbatim: card.title).font(ClipsFont.part(20)).tracking(-0.2).lineLimit(1)
            Text(verbatim: card.title).font(ClipsFont.part(16.5)).lineLimit(1)
            Text(verbatim: ClipsWords.title(card.title)).font(ClipsFont.part(14)).lineLimit(2).lineSpacing(-1).minimumScaleFactor(0.8).multilineTextAlignment(.leading)
        }
        .foregroundStyle(skin(.text))
        .accessibilityAddTraits(.isHeader)
    }

    private var warnings: [StageMark.Row] {
        guard card.isShown, ![.planned, .out].contains(shell.stage(of: card)) else { return [] }
        // What the movie lost stands on the picture, with its button.
        return card.warnings.filter { card.lost == nil || $0.kind != "holes" }.enumerated().map { .init(id: $0, words: $1.say, second: $1.atSec) }
    }

    /// Where it is out, or where it goes and when.
    @ViewBuilder private var places: some View {
        if let out = card.out, !out.isEmpty {
            ForEach(out, id: \.platform) { SiteSign(platform: $0.platform, size: 17) }
            if let views = out.compactMap(\.views).max() { Text(verbatim: "\(ClipsNumbers.whole(views)) views").font(ClipsFont.name(13)).foregroundStyle(skin(.text)) }
        } else if shell.place == .posting, shell.recording == nil, let post = shell.posting.card, post.clipId == card.id, post.group != .out {
            ForEach(post.rows.prefix(4)) { SiteSign(platform: $0.platform, size: 17) }
            if let time = post.date { Text(verbatim: ClipsTime.hour(time)).font(ClipsFont.name(13)).monospacedDigit().foregroundStyle(skin(.text)) }
        }
    }
}

/// A sign in the head of the stage. The pointer reads its first line, and a click opens all of it.
struct StageMark: View {
    struct Row: Identifiable, Equatable {
        let id: Int
        let words: String
        /// Where it happens in the clip.
        var second: Double?
    }

    let symbol: String
    let tint: Color
    /// "8 s of music", when there is room for it.
    var words: String?
    let title: String
    let rows: [Row]
    var go: ((Double) -> Void)?
    @Environment(\.clipsSkin) private var skin
    @State private var isOpen = false
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.stageMark")
        Button {
            if !isOpen { HubMainBusy.measure("clips.stage.warnings") }
            isOpen.toggle()
        } label: {
            HStack(spacing: 4) {
                Image(systemName: symbol).font(.system(size: 12, weight: .semibold)).foregroundStyle(tint)
                if let words { Text(verbatim: words).font(ClipsFont.name(12)).foregroundStyle(skin(.text)).fixedSize() }
                if rows.count > 1 { Text(verbatim: "\(rows.count)").font(ClipsFont.name(12)).monospacedDigit().foregroundStyle(skin(.text)) }
            }
            .padding(.horizontal, 7)
            .frame(minWidth: 26).frame(height: 26)
            .background(skin(.text).opacity(isPointed || isOpen ? 0.16 : 0.08), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isPointed = $0 }
        .instantTooltip(title)
        .accessibilityLabel("\(title). \(rows.map(\.words).joined(separator: " "))")
        .popover(isPresented: $isOpen, arrowEdge: .bottom) { StageMarkSheet(title: title, rows: rows, go: go.map { act in { act($0); isOpen = false } }) }
    }
}

/// Each sentence with its second. A click on the second goes there.
struct StageMarkSheet: View {
    let title: String
    let rows: [StageMark.Row]
    let go: ((Double) -> Void)?
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.stageMarkSheet")
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: title).font(ClipsFont.part(16)).foregroundStyle(skin(.text))
            ForEach(rows) { row in
                HStack(alignment: .firstTextBaseline, spacing: 10) {
                    if let go, let second = row.second { Button(ClipsTime.clock(second)) { go(second) }.buttonStyle(.clipsKey()).monospacedDigit().accessibilityLabel("Go to \(ClipsTime.clock(second))") }
                    Text(verbatim: row.words).font(ClipsFont.read(13)).lineSpacing(2).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                }
            }
        }
        .padding(18)
        .frame(width: 360, alignment: .leading)
    }
}

extension ShellModel {
    /// "Claude kept this one", and only when not every clip was decided by the same hand. What is true for all says nothing.
    func saysWho(_ card: ClipCard) -> String? {
        guard let agent = card.agent, stage(of: card) == card.stage, tellsWho else { return nil }
        return "\(agent) \(card.stage == .kept ? "kept" : "dropped") this one"
    }

    /// On the wall "kept" is said only beside a clip that waits for its word. When all are kept, the stamp says nothing.
    var stampsWall: Bool { (clips.value ?? []).contains { stage(of: $0) == .new } }

    var tellsWho: Bool { Self.differ((clips.value ?? today.value?.clips ?? []).compactMap(\.decidedBy)) }

    static func differ(_ names: [String]) -> Bool { names.contains { $0 != names[0] } }
}
