import SwiftUI

/// What a build would draw now, or what it draws, or the question that it asks before something of a person's is lost.
struct VideoWork: View {
    let model: CompilationModel
    let video: ClipsCompilation
    /// In a small window the chapters need the room of the second line.
    let isTight: Bool
    @Environment(\.clipsSkin) private var skin
    @Environment(\.colorScheme) private var face

    var body: some View {
        let _ = RenderProbe.hit("clips.videoWork")
        VStack(alignment: .leading, spacing: isTight ? 4 : 9) {
            if let question = model.question { asks(question) } else {
                if !video.byHand.isEmpty { byHand }
                HStack(alignment: .top, spacing: 10) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(verbatim: words.first).font(ClipsFont.name(13)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                        if let more = words.more, !isTight { Text(verbatim: more).font(ClipsFont.label(13)).foregroundStyle(skin(.second)).lineLimit(2).fixedSize(horizontal: false, vertical: true) }
                    }
                    Spacer(minLength: 0)
                    if model.job != nil { Button("Stop") { model.stop() }.buttonStyle(.clipsKey(.room)) } else if needsDraft { Button("Draw it") { model.order(.draft) }.buttonStyle(.clipsKey(.room)).disabled(model.isWorking || !model.can(ClipsAPI.CompilationBuild.name)).instantTooltip("Draws a small version of what is new, so that it plays here") }
                }
                if let share { DrawnLine(share: share, isWorking: model.isWorking).frame(height: 26) }
            }
        }
        .accessibilityElement(children: .contain)
    }

    private var needsDraft: Bool { !video.entries.isEmpty && video.state != .ready }
    private var open: [ClipsCompilation.Entry] { video.entries.filter { $0.part.draft != .have } }

    private var share: Double? {
        if let job = model.job { return job.progress ?? 0 }
        return video.entries.isEmpty || !needsDraft ? nil : Double(video.entries.count - open.count) / Double(video.entries.count)
    }

    /// "Two of the six clips are still to draw.", and which ones, with how much video that is.
    private var words: (first: String, more: String?) { Self.words(video, job: model.job, isAsking: model.isAsking) }

    /// No picture of this clip is there, neither for the draft nor for the finished file. A finished video needs no draft first.
    private static func isOpen(_ entry: ClipsCompilation.Entry) -> Bool { entry.part.draft != .have && entry.part.full != .have }

    static func words(_ video: ClipsCompilation, job: ClipsJob?, isAsking: Bool) -> (first: String, more: String?) {
        if let job { return (job.message ?? (job.kind == ClipsAPI.CompilationExport.name ? "Finishing the video" : "Drawing the video"), nil) }
        if isAsking { return ("Starting", nil) }
        let all = video.entries.count, open = video.entries.filter(isOpen), seconds = Int(video.toRender.draft.seconds.rounded())
        guard all > 0 else { return ("There is no clip yet.", nil) }
        if video.state == .failed, open.isEmpty { return ("The last try did not work.", "The clips are drawn, and they were not put together.") }
        guard !open.isEmpty else { return video.state == .ready ? ("Everything is drawn.", nil) : ("Every clip is drawn.", "What you changed is not in the draft yet. That is quick.") }
        if open.count == all { return (all == 1 ? "The clip is still to draw." : "\(all == 2 ? "Both" : "All \(NumberWords.of(all))") clips are still to draw.", "\(ClipsTime.length(Double(seconds))) of video.") }
        return ("\(NumberWords.of(open.count).capitalized) of the \(NumberWords.of(all)) clips \(open.count == 1 ? "is" : "are") still to draw.", open.count > 2 ? "\(ClipsTime.length(Double(seconds))) of video. The rest is ready." : "\(names(video)), \(ClipsTime.length(Double(seconds))) of video.")
    }

    /// “The boss” (2) and “The cat” (4). The number is the one on the wagon, and a clip that comes twice is named once: “The cat” (4 and 9).
    private static func names(_ video: ClipsCompilation) -> String {
        var places: [(title: String, numbers: [Int])] = []
        for (index, entry) in video.entries.enumerated() where isOpen(entry) {
            if let same = places.firstIndex(where: { $0.title == entry.clip.title }) { places[same].numbers.append(index + 1) } else { places.append((entry.clip.title, [index + 1])) }
        }
        return places.map { "\u{201C}\($0.title)\u{201D} (\($0.numbers.map(String.init).joined(separator: " and ")))" }.joined(separator: " and ")
    }

    private var byHand: some View {
        HStack(spacing: 8) {
            Image(systemName: "hand.raised.fill").font(.system(size: 11)).foregroundStyle(skin(.second)).accessibilityHidden(true)
            Text(verbatim: video.byHand.count == 1 ? "\(video.byHand[0].say): changed by hand" : "\(NumberWords.of(video.byHand.count).capitalized) things are changed by hand").font(ClipsFont.label(13)).foregroundStyle(skin(.second)).lineLimit(1).truncationMode(.middle)
            Spacer(minLength: 0)
            MenuButton(style: .clipsKey(.room), items: {
                video.byHand.map { one in .action(one.say) { model.reset([one.item]) } } + (video.byHand.count > 1 ? [.divider, .action("All of Them") { model.reset(video.byHand.map(\.item)) }] : [])
            }) { Text("Reset") }
                .instantTooltip("Gives it back to the board")
        }
        .padding(.bottom, 4)
    }

    private func asks(_ question: CompilationModel.Question) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 13)).foregroundStyle(skin(.warning)).accessibilityHidden(true)
                Text(verbatim: question.words).font(ClipsFont.name(13.5)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            }
            if !question.lost.isEmpty { Text(verbatim: "It would go: \(question.lost.prefix(3).joined(separator: ", "))\(question.lost.count > 3 ? " and \(question.lost.count - 3) more" : "")").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
            HStack(spacing: 10) {
                Button("Not now") { model.question = nil }.buttonStyle(.clipsKey(.room))
                Button("Do it anyway") { model.order(question.order, confirmed: true) }.buttonStyle(.clipsKey(.main))
            }
        }
        .padding(13)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background((face == .dark ? Color.black.opacity(0.28) : Color.white.opacity(0.5)), in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    }
}

/// What is drawn is a line of its own colour, and Snip stands where it ends.
struct DrawnLine: View {
    let share: Double
    let isWorking: Bool
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    var body: some View {
        GeometryReader { place in
            let size: CGFloat = 22, way = place.size.width - size, at = way * min(1, max(0, share))
            ZStack(alignment: .leading) {
                Capsule().fill(skin(.sound)).frame(width: max(0, at + 2), height: 4)
                CutLine(share: share, mood: isWorking || share < 1 ? .works : .looks, size: size).frame(height: 26)
                    // He stands still where the line ends, and he cuts only while something is drawn.
                    .transformEnvironment(\.clipsIsLookedAt) { $0 = $0 && isWorking }
            }
            .frame(height: place.size.height)
            .animation(moves.animation(ClipsMotion.number), value: share)
        }
        .accessibilityElement()
        .accessibilityLabel("Drawn")
        .accessibilityValue("\(Int((share * 100).rounded())) percent")
    }
}

/// "six" and "12": a small number reads better as a word.
enum NumberWords {
    private static let words = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]
    static func of(_ count: Int) -> String { words.indices.contains(count) ? words[count] : "\(count)" }
}
