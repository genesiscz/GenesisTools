import SwiftUI

/// All videos of clips: the one in work stands large with its train, and the made ones stand in their own shape.
struct VideoListPage: View {
    let shell: ShellModel
    let model: CompilationModel
    let list: ClipsCompilations
    let size: CGSize
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.videoListPage")
        let width = size.width - ClipsMeasure.edge * 2, front = model.inWork, others = list.compilations.filter { !model.isFinished($0) && $0.id != front?.id }, made = list.compilations.filter { model.isFinished($0) }
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 8) {
                    PageTitle(CompilationModel.place)
                    Text(verbatim: facts(made.count, list.compilations.count - made.count)).font(ClipsFont.read(15)).foregroundStyle(skin(.second)).lineLimit(1)
                }
                Spacer(minLength: 0)
                Button { model.startNew() } label: { KeyLabel(title: "New video", symbol: "plus") }.buttonStyle(.clipsKey(.main)).padding(.top, 5)
            }
            .padding(.horizontal, ClipsMeasure.edge).padding(.top, 26)
            PageScroll {
                VStack(alignment: .leading, spacing: 0) {
                    if let front { InWork(model: model, row: front, width: width).padding(.top, 20) }
                    if !others.isEmpty { group("Also in work", others) }
                    if !made.isEmpty { group("Made", made) }
                }
                .padding(.horizontal, ClipsMeasure.edge).padding(.bottom, 30)
                .frame(width: size.width, alignment: .leading)
            }
            .padding(.top, 10)
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
    }

    private func facts(_ made: Int, _ open: Int) -> String {
        let first = made == 0 ? nil : "\(NumberWords.of(made).capitalized) \(made == 1 ? "is" : "are") made", more = open == 0 ? nil : "\(NumberWords.of(open)) \(open == 1 ? "is" : "are") in work"
        let words = [first, more].compactMap { $0 }.joined(separator: ", ")
        return words.prefix(1).uppercased() + words.dropFirst() + "."
    }

    private func group(_ title: String, _ rows: [ClipsCompilations.Row]) -> some View {
        VStack(alignment: .leading, spacing: 18) {
            PartTitle(title, size: 22)
            FlowRow(gap: 26, lineGap: 30, isBlocks: true) { ForEach(rows) { MadeVideo(model: model, row: $0) } }
        }
        .padding(.top, 34)
    }
}

/// The video that somebody works on. One key goes on where it was left.
private struct InWork: View {
    let model: CompilationModel
    let row: ClipsCompilations.Row
    let width: CGFloat
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.inWork")
        let video = model.looks[row.id], entries = video?.entries ?? [], inner = width - 40, gap: CGFloat = 11, wide = min(107, max(64, (inner - gap * CGFloat(max(5, min(entries.count, 9) - 1))) / CGFloat(max(6, min(entries.count, 9)))))
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .top, spacing: 12) {
                VStack(alignment: .leading, spacing: 5) {
                    Text(verbatim: row.title).font(ClipsFont.part(25)).foregroundStyle(skin(.text)).lineLimit(1).truncationMode(.tail)
                    Text(verbatim: words).font(ClipsFont.label(13.5)).foregroundStyle(skin(.second)).lineLimit(1)
                }
                Spacer(minLength: 0)
                Button("Go on") { model.open(row.id) }.buttonStyle(.clipsKey(.main, .large))
            }
            if !entries.isEmpty {
                HStack(spacing: gap) {
                    ForEach(Array(entries.prefix(9).enumerated()), id: \.element.id) { index, entry in
                        WidePoster(face: model.face(of: entry), size: CGSize(width: wide, height: 74), corner: 14).equatable()
                            .overlay { if entry.part.draft != .have { RoundedRectangle(cornerRadius: 14, style: .continuous).fill(skin(.field).opacity(0.55)) } }
                            .overlay(alignment: .topLeading) { NumberTag(number: index + 1, size: 24).offset(x: -6, y: -8) }
                    }
                    if entries.count > 9 { Text(verbatim: "+\(entries.count - 9)").font(ClipsFont.part(17)).foregroundStyle(skin(.second)) }
                }
                .background { Path { path in path.move(to: CGPoint(x: 0, y: 37)); path.addLine(to: CGPoint(x: inner, y: 37)) }.stroke(skin(.third).opacity(0.75), style: StrokeStyle(lineWidth: 2.5, dash: [6, 4])) }
                .frame(width: inner, alignment: .leading)
                .padding(.top, 38)
                .accessibilityHidden(true)
            }
            if let video {
                let told = VideoWork.words(video, job: nil, isAsking: false), have = entries.count { $0.part.draft == .have }
                Text(verbatim: row.state == .working ? "It is being drawn. \(told.first)" : told.first).font(ClipsFont.name(13)).foregroundStyle(skin(.text)).padding(.top, 24)
                if !entries.isEmpty { DrawnLine(share: Double(have) / Double(entries.count), isWorking: row.state == .working).frame(height: 26).padding(.top, 6) }
            }
        }
        .padding(20)
        .frame(width: width, alignment: .leading)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        .accessibilityElement(children: .contain)
        .accessibilityLabel("In work: \(row.title)")
    }

    private var words: String {
        // The list knows the length only of what was built once, and the plan always knows it.
        [model.format(row.format)?.title, ClipsTime.clock(model.looks[row.id]?.durationSec ?? row.durationSec) + "."].compactMap { $0 }.joined(separator: ", ") + (ClipsTime.ago(row.updatedAt).map { " You left it \($0)." } ?? "")
    }
}

/// A made video in its own shape. A click puts it at the right, a second one opens it.
private struct MadeVideo: View {
    let model: CompilationModel
    let row: ClipsCompilations.Row
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves
    @State private var isPointed = false
    @State private var asksToForget = false

    private var size: CGSize {
        let ratio = model.format(row.format)?.ratio ?? 16 / 9
        return ratio > 1.2 ? CGSize(width: 272, height: (272 / ratio).rounded()) : ratio < 0.8 ? CGSize(width: 139, height: (139 / ratio).rounded()) : CGSize(width: 176, height: (176 / ratio).rounded())
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.madeVideo")
        let isChosen = model.chosenVideo == row.id, card = model.card(row.clipId), shape = RoundedRectangle(cornerRadius: 20, style: .continuous), video = model.looks[row.id]
        let first = video?.entries.first, face = ClipFace(model.card(first?.clipId), entry: first?.clip, id: row.id)
        Button { model.choose(video: row.id) } label: {
            VStack(alignment: .leading, spacing: 4) {
                ZStack {
                    shape.fill(skin(face.reason))
                    ClipsPicture(filling: card?.poster ?? row.poster, pixels: max(size.width, size.height) * 2).padding(5).clipShape(RoundedRectangle(cornerRadius: 20, style: .continuous).inset(by: 5))
                }
                .frame(width: size.width, height: size.height)
                .overlay { if isChosen { RoundedRectangle(cornerRadius: 25, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
                .scaleEffect(isPointed && moves.isFull ? 1.02 : 1)
                Text(verbatim: ClipsWords.title(row.title)).font(ClipsFont.name(15)).foregroundStyle(skin(.text)).lineLimit(2).multilineTextAlignment(.leading).padding(.top, 8)
                Text(verbatim: "\(NumberWords.of(row.entries).capitalized) \(row.entries == 1 ? "clip" : "clips"), \(ClipsTime.clock(video?.durationSec ?? row.durationSec))\n\(Self.place(card, row, video?.made ?? row.made))").font(ClipsFont.label(12.5)).foregroundStyle(skin(.second)).lineSpacing(2).multilineTextAlignment(.leading)
            }
            .frame(width: size.width, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .simultaneousGesture(TapGesture(count: 2).onEnded { model.open(row.id) })
        .onHover { inside in withAnimation(moves.animation(inside ? ClipsMotion.pointIn : ClipsMotion.pointOut)) { isPointed = inside } }
        .contextMenu {
            Button("Change…") { model.open(row.id) }
            Divider()
            Button("Delete This Video…") { asksToForget = true }.disabled(!model.can(ClipsAPI.CompilationForget.name))
        }
        .confirmationDialog("Delete \u{201C}\(row.title)\u{201D}?", isPresented: $asksToForget) { Button("Delete the Video", role: .destructive) { model.forget(row.id) } } message: { Text("The clips in it stay. The video, what was drawn for it and what you changed on it in the editor go.") }
        .task { if model.looks[row.id] == nil { await model.look(at: row.id) } }
        .accessibilityLabel("\(row.title), \(Plural.count(row.entries, "clip")), \(ClipsTime.length(row.durationSec)), \(Self.place(card, row, video?.made ?? row.made))")
        .accessibilityAddTraits(isChosen ? .isSelected : [])
    }

    /// What is there and not what could be: a draft is no finished file, and a changed clip makes a finished one old.
    static func place(_ card: ClipCard?, _ row: ClipsCompilations.Row, _ made: ClipsCompilation.Made?) -> String {
        if let out = card?.out, !out.isEmpty { return "On " + out.prefix(2).map { SiteSign.name($0.platform) }.joined(separator: " and ") }
        if card?.stage == .planned { return "Has its time" }
        if row.state == .failed { return "The last try did not work" }
        if row.entries == 0 { return "Empty" }
        if let made { return made.kind == .finished ? "Finished, not posted" : made.words }
        return row.state == .ready ? "Ready, not posted" : "Not drawn yet"
    }
}

extension ClipsTime {
    /// "an hour ago", from a time as the service writes it.
    static func ago(_ written: String, now: Date = .now) -> String? {
        guard let date = date(written) else { return nil }
        let words = RelativeDateTimeFormatter()
        words.locale = Locale(identifier: "en_US")
        words.dateTimeStyle = .named
        return now.timeIntervalSince(date) < 60 ? "just now" : words.localizedString(for: date, relativeTo: now)
    }
}
