import SwiftUI

/// The shelf of his evenings, the newest first. Each one is a small landscape with the clips that came from it.
struct PersonEvenings: View {
    let shell: ShellModel
    let model: StreamerModel
    let width: CGFloat

    var body: some View {
        let _ = RenderProbe.hit("clips.personEvenings")
        switch model.recordings {
        case .idle, .loading: PageWaits(title: "Reading his streams").frame(height: 300)
        case .failed(let failure): PageFailed(failure: failure) { Task { await shell.readPage() } }.frame(height: 360)
        case .loaded(let rows):
            if rows.isEmpty { PageEmpty(title: "No stream yet", fact: "The next one shows here by itself when you watch him.", key: "Look at a stream") { shell.work.asksForAddress = true }.frame(height: 380) }
            LazyVStack(spacing: 14) {
                ForEach(rows) { row in Evening(shell: shell, row: row, width: width, isFirst: row.id == rows.first?.id) }
            }
            .padding(.top, 22)
        }
    }
}

/// One stream as a small landscape: its chat, his clips at their hour, how much is left to find, and the way to it.
struct Evening: View {
    static let tall: CGFloat = 176

    let shell: ShellModel
    let row: ClipsRecordingRow
    let width: CGFloat
    /// One white key is enough on a page.
    let isFirst: Bool
    @Environment(\.clipsSkin) private var skin

    /// The moments that the app found and nobody cut. A clip that was cut by hand has its own moment, so it counts on both sides.
    static func left(_ row: ClipsRecordingRow) -> Int { max(0, row.moments - row.clips) }

    static func words(_ row: ClipsRecordingRow) -> String {
        let left = left(row), length = row.durationSec > 0 ? ClipsTime.length((row.durationSec / 60).rounded(.down) * 60) : nil
        let clips = row.clips > 0 ? Plural.count(row.clips, "clip") : nil
        let more = left > 0 ? "\(Plural.count(left, "moment")) without a clip" : row.clips == 0 ? "Nobody looked for its moments yet" : nil
        return [length, [clips, more].compactMap { $0 }.joined(separator: ", "), row.note.map { $0.hasSuffix(".") ? String($0.dropLast()) : $0 }].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ". ") + "."
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.evening")
        let chat = Hill.smooth(row.chat ?? [], 1), when = ClipsTime.date(row.startedAt).map { ClipsTime.night($0, lasting: row.durationSec) }
        let cut = row.durationSec > 0 ? shell.order.filter { $0.recordingId == row.recordingId && $0.isShown && $0.atSec != nil }.sorted { ($0.atSec ?? 0) < ($1.atSec ?? 0) } : []
        let places = NightField.places(cut.map { width * ($0.atSec ?? 0) / max(1, row.durationSec) }, in: width), hasLand = chat.count > 1 || !cut.isEmpty
        ZStack(alignment: .topLeading) {
            RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous).fill(skin(.sky))
            // Without a chat there is no curve to show, and none is made up.
            if chat.count > 1 {
                // The hours stand in the ground, so a quiet hour never leaves its number in the air.
                VStack(spacing: -0.5) { Hill(values: chat, floor: 0.02).frame(height: 62); Rectangle().frame(height: 26) }.foregroundStyle(skin(.hill)).frame(width: width).frame(maxHeight: .infinity, alignment: .bottom).accessibilityHidden(true)
            }
            if hasLand { hours(onHill: chat.count > 1) }
            // His clips stand where they were cut, so the free stretches show where nobody has looked yet.
            ForEach(Array(zip(cut, places)), id: \.0.id) { card, place in
                Button { shell.choose(card.id) } label: { ClipCover(card: card, size: CGSize(width: 58, height: 64), head: 12, gameHeight: 23, headWidth: 40) }
                    .buttonStyle(CardPress())
                    .instantTooltip("\(card.title), at \(ClipsTime.clock(card.atSec ?? 0))")
                    .accessibilityLabel("\(card.title), at \(ClipsTime.clock(card.atSec ?? 0))")
                    .offset(x: place.x + (place.width - 58) / 2, y: Self.tall - 31 - 64)
            }
            HStack(alignment: .top, spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    HStack(alignment: .firstTextBaseline, spacing: 9) {
                        if let when { PartTitle(when, size: 17).fixedSize() }
                        Text(verbatim: row.title.isEmpty ? "A stream" : row.title).font(ClipsFont.label(13.5)).foregroundStyle(when == nil ? skin(.text) : skin(.second)).lineLimit(1)
                    }
                    Text(verbatim: Self.words(row)).font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(hasLand ? 1 : 2)
                }
                Spacer(minLength: 8)
                Button(Self.left(row) > 0 ? "See the moments" : "Find the moments") { shell.open(recording: row.recordingId) }.buttonStyle(.clipsKey(isFirst ? .main : .plain)).fixedSize()
                    .accessibilityLabel("\(Self.left(row) > 0 ? "See" : "Find") the moments of \(row.title)")
            }
            .padding(.horizontal, 18)
            .padding(.top, 15)
        }
        .frame(width: width, height: hasLand ? Self.tall : 74)
        .clipShape(RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous))
        .accessibilityElement(children: .contain)
    }

    /// The hours on a thin line, or in the hill of the chat.
    private func hours(onHill: Bool) -> some View {
        let count = Int(row.durationSec / 3600), step = count > 8 ? 2 : 1
        return ZStack(alignment: .topLeading) {
            if !onHill { skin(.hillBehind).frame(height: 2) }
            ForEach(Array(stride(from: step, through: max(step, count), by: step)), id: \.self) { hour in
                let x = width * Double(hour) * 3600 / max(1, row.durationSec)
                if x < width - 12 { Text(verbatim: "\(hour) h").font(ClipsFont.name(11.5)).foregroundStyle(onHill ? skin(.ink).opacity(0.72) : skin(.second)).fixedSize().frame(width: 40).offset(x: min(width - 42, x - 20), y: 6) }
            }
        }
        .frame(width: width, height: 26, alignment: .topLeading)
        .offset(y: Self.tall - 28)
        .accessibilityHidden(true)
    }
}
