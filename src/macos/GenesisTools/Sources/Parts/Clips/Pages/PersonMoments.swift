import SwiftUI

struct PersonMoments: View {
    let shell: ShellModel
    let model: StreamerModel
    let width: CGFloat
    let name: String
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.personMoments")
        switch model.rules {
        case .idle, .loading: PageWaits(title: "Reading what counts").frame(height: 300)
        case .failed(let failure): PageFailed(failure: failure) { Task { await model.read(nil, row: nil) } }.frame(height: 380)
        case .loaded(let rules):
            VStack(alignment: .leading, spacing: 0) {
                PartTitle("What counts as a moment", size: 17).padding(.top, 22)
                // Eight reasons are two even rows, and a tile is wide enough for its whole name.
                let columns = width < 440 ? 3 : 4
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 12), count: columns), spacing: 12) {
                    ForEach(rules.reasons) { RuleTile(model: model, rule: $0) }
                }
                .padding(.top, 15)
                .padding(.horizontal, 3)
                if let rule = model.rule { RulePanel(shell: shell, model: model, rules: rules, rule: rule, width: width, name: name).padding(.top, 34) }
            }
        }
    }
}

private struct RuleTile: View {
    let model: StreamerModel
    let rule: ClipsMomentRules.Rule
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.ruleTile")
        let isOpen = model.reason == rule.reason, ink = isOpen ? skin(.ink) : skin(.text)
        VStack(spacing: 0) {
            ReasonSign(reason: rule.reason, size: 48).padding(.top, 12)
            Text(verbatim: rule.title).font(ClipsFont.name(13)).foregroundStyle(ink).multilineTextAlignment(.center).lineLimit(2).minimumScaleFactor(0.85).padding(.horizontal, 10).frame(height: 33).padding(.top, 5)
            Button { model.turn(dots: rule) } label: {
                HStack(spacing: 4) { ForEach(1...3, id: \.self) { Circle().fill(ink).opacity($0 <= rule.dots ? 1 : 0.22).frame(width: 9, height: 9) } }.frame(maxWidth: .infinity).frame(height: 32).contentShape(Rectangle())
            }
            .buttonStyle(CardPress())
            .instantTooltip(["Never", "A little", "Much", "Always"][min(3, max(0, rule.dots))] + ". Click for one dot more")
            .accessibilityLabel("\(rule.title), \(rule.dots) of 3 dots")
        }
        .frame(maxWidth: .infinity)
        .frame(height: 126, alignment: .top)
        .background(isOpen ? skin(rule.reason) : skin(.field), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay { if isOpen { RoundedRectangle(cornerRadius: 25, style: .continuous).inset(by: -5).strokeBorder(skin(.text), lineWidth: 3) } }
        .contentShape(Rectangle())
        .onTapGesture { model.open(rule.reason) }
        .accessibilityElement(children: .contain)
        .accessibilityAction(named: "Open \(rule.title)") { model.open(rule.reason) }
    }
}

private struct RulePanel: View {
    let shell: ShellModel
    let model: StreamerModel
    let rules: ClipsMomentRules
    let rule: ClipsMomentRules.Rule
    let width: CGFloat
    let name: String
    @Environment(\.clipsSkin) private var skin
    @State private var typed = ""
    @State private var isAdding = false
    @FocusState private var isTyping: Bool

    var body: some View {
        let _ = RenderProbe.hit("clips.rulePanel")
        let words = model.words(of: rule.reason), inside = width - 40
        VStack(alignment: .leading, spacing: 0) {
            if rule.reason == .chat || rule.reason == .said {
                HStack(alignment: .firstTextBaseline) {
                    PartTitle(rule.reason == .chat ? "Words in the chat" : "Words that he says", size: 17)
                    Spacer(minLength: 8)
                    if !words.isEmpty { Text(verbatim: rules.from.map { "How often each made a peak in \u{201C}\($0.title)\u{201D}" } ?? "Not counted yet").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(1) }
                }
                FlowRow(gap: 8) {
                    ForEach(words) { word in chip(word) }
                    if isAdding { field } else {
                        Button {
                            isAdding = true
                            isTyping = true
                        } label: {
                            HStack(spacing: 6) { Image(systemName: "plus").font(.system(size: 10, weight: .bold)); Text("Your word") }.font(ClipsFont.name(13)).foregroundStyle(skin(.second)).padding(.horizontal, 12).frame(height: 32)
                                .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(skin(.third), lineWidth: 2)).contentShape(Rectangle())
                        }
                        .buttonStyle(CardPress())
                    }
                }
                .padding(.top, 14)
                let open = words.first { $0.id == model.word }
                if rules.chat != nil || open?.curve != nil { curves(open, inside).padding(.top, 14) } else { uncounted(words.isEmpty).padding(.top, 16) }
            }
            seconds(inside).padding(.top, rule.reason == .chat || rule.reason == .said ? 40 : 0)
        }
        .padding(20)
        .frame(width: width, alignment: .leading)
        .background(skin(.sky), in: RoundedRectangle(cornerRadius: ClipsMeasure.panelCorner, style: .continuous))
    }

    /// Why there is no curve, and the one step that brings it.
    private func uncounted(_ isEmpty: Bool) -> some View {
        let last = model.recordings.value?.first, address = last.flatMap { row in shell.work.overview.value?.recordings.first { $0.id == row.recordingId }?.url }
        let isReading = last.map { row in shell.work.jobs.contains { $0.isOpen && $0.target.vodId == row.recordingId } } ?? false
        let isChat = rule.reason == .chat
        let why = isChat ? last == nil ? "No stream of his is known yet, so no word was counted." : isReading ? "The chat of his last stream is loaded now. Then its words stand here with their peaks." : "Nobody loaded the chat of his last stream, so no word was counted."
            : isEmpty ? "The app waits for no word of his yet. Add one, and a moment where he says it counts." : "Nobody wrote down what he said in his last stream, so this word was not counted."
        return HStack(spacing: 14) {
            Snip(size: 30, mood: isReading ? .works : .looks)
            Text(verbatim: why).font(ClipsFont.label(14)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 8)
            if isChat, !isReading {
                if let address { Button("Load the chat") { model.readChat(at: address) }.buttonStyle(.clipsKey(.main)).fixedSize() } else if last == nil { Button("Look at a stream") { shell.work.asksForAddress = true }.buttonStyle(.clipsKey(.main)).fixedSize() }
            }
        }
        .accessibilityElement(children: .contain)
    }

    private func chip(_ word: ClipsMomentRules.Word) -> some View {
        let isOpen = word.id == model.word
        return Button { model.word = word.id } label: {
            HStack(spacing: 6) {
                if let picture = word.picture { ClipsPicture(path: picture, pixels: 64) { Image(decorative: $0, scale: 1).resizable().aspectRatio(contentMode: .fit) }.frame(width: 19, height: 19) }
                Text(verbatim: word.word)
                Text(verbatim: "\(word.peaks)").opacity(0.72).monospacedDigit()
            }
            .font(ClipsFont.name(13)).strikethrough(!word.on).foregroundStyle(isOpen ? skin(.ink) : skin(.text)).padding(.horizontal, 12).frame(height: 32)
            .background(isOpen ? skin(rule.reason) : skin(.window), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .overlay { if isOpen { RoundedRectangle(cornerRadius: 15, style: .continuous).inset(by: -4.5).strokeBorder(skin(.text), lineWidth: 3) } }
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .contextMenu {
            Button(word.on ? "Does Not Count" : "Counts") { model.set(word: word.word, who: word.who, on: !word.on) }
            if word.own { Button("Take It Away") { model.set(word: word.word, who: word.who, on: nil) } }
        }
        .accessibilityLabel("\(word.word), \(Plural.count(word.peaks, "peak")), \(word.on ? "counts" : "does not count")")
        .accessibilityAddTraits(isOpen ? .isSelected : [])
    }

    private var field: some View {
        TextField("Your word", text: $typed).textFieldStyle(.plain).font(ClipsFont.name(13)).focused($isTyping).frame(width: 120, height: 32).padding(.horizontal, 12)
            .background(skin(.window), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
            .onSubmit {
                let word = typed.trimmingCharacters(in: .whitespaces)
                if !word.isEmpty { model.set(word: word, who: rule.reason == .said ? "he" : "chat", on: true) }
                typed = ""
                isAdding = false
            }
            .onExitCommand { isAdding = false }
    }

    private func curves(_ word: ClipsMomentRules.Word?, _ width: CGFloat) -> some View {
        VStack(spacing: 0) {
            ZStack(alignment: .bottom) {
                if let chat = rules.chat { Hill(values: Hill.smooth(chat, 2), floor: 0.1).fill(skin(.hillBehind)) }
                if let curve = word?.curve { Hill(values: Hill.smooth(curve, 1).map { $0 * 0.92 }).fill(skin(rule.reason == .chat ? .chat : rule.reason)) }
            }
            .frame(width: width, height: 104)
            UnevenRoundedRectangle(bottomLeadingRadius: 4, bottomTrailingRadius: 4).fill(skin(rule.reason == .chat ? .chat : rule.reason)).frame(width: width, height: 4)
        }
        .accessibilityElement()
        .accessibilityLabel(word.map { "\($0.word) over the last stream, \(Plural.count($0.peaks, "peak"))" } ?? "The chat of the last stream")
    }

    private func seconds(_ inside: CGFloat) -> some View {
        let wide = min(330, inside * 0.5)
        return HStack(alignment: .top, spacing: 26) {
            VStack(alignment: .leading, spacing: 12) {
                HStack(alignment: .firstTextBaseline) {
                    PartTitle("How much of it", size: 17)
                    Spacer(minLength: 0)
                    Text(verbatim: "\(Int(rule.beforeSec + rule.afterSec)) s").font(ClipsFont.part(17)).monospacedDigit().foregroundStyle(skin(.text))
                }
                AroundPeak(near: rules.near, rule: rule, tint: skin(rule.reason)) { model.set(before: $0, after: $1) }.frame(width: wide, height: 96)
            }
            .frame(width: wide)
            VStack(alignment: .leading, spacing: 13) {
                line(rule.beforeSec, "before the peak")
                line(rule.afterSec, "after it")
                if rule.reason == .chat {
                    Text("The chat writes about 8 s later than he laughs. The app has counted that already.").font(ClipsFont.read(13)).lineSpacing(3).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
                }
                HStack(spacing: 8) {
                    Text(verbatim: rule.layer == "streamer" ? "Only for \(name)" : rule.layer == "all" ? "As for everybody" : "As the app has it").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(1)
                    Spacer(minLength: 0)
                    if rule.layer == "streamer" { Button("Use for all") { model.useForAll() }.buttonStyle(.clipsKey()).fixedSize() }
                }
            }
            .padding(.top, 26)
        }
    }

    private func line(_ seconds: Double, _ words: String) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 9) {
            Text(verbatim: "\(Int(seconds)) s").font(.system(size: 27, weight: .heavy, design: .rounded)).monospacedDigit().foregroundStyle(skin(.text)).frame(minWidth: 62, alignment: .leading)
            Text(verbatim: words).font(ClipsFont.read(14)).foregroundStyle(skin(.text))
        }
        .accessibilityElement(children: .combine)
    }
}

/// The real sound around his last peak with two handles: so many seconds before it and so many after it.
private struct AroundPeak: View {
    let near: ClipsMomentRules.Near?
    let rule: ClipsMomentRules.Rule
    let tint: Color
    let set: (Double?, Double?) -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.aroundPeak")
        GeometryReader { place in
            let from = min(near?.fromSec ?? -34, -rule.beforeSec - 2), to = max(near?.toSec ?? 30, rule.afterSec + 2), width = place.size.width, height = place.size.height
            let x = { (second: Double) in CGFloat((second - from) / (to - from)) * width }
            let curve = Hill.smooth(near?.sound ?? [], 1), left = x(-rule.beforeSec), right = x(rule.afterSec)
            ZStack(alignment: .topLeading) {
                skin(.window)
                tint.opacity(0.3).frame(width: max(0, right - left)).offset(x: left)
                Hill(values: curve, floor: 0.06).fill(skin(.hillBehind)).frame(width: x(near?.toSec ?? to) - x(near?.fromSec ?? from)).offset(x: x(near?.fromSec ?? from))
                Hill(values: curve, floor: 0.06).fill(tint).frame(width: x(near?.toSec ?? to) - x(near?.fromSec ?? from)).offset(x: x(near?.fromSec ?? from))
                    .mask(alignment: .leading) { Rectangle().frame(width: max(0, right - left)).offset(x: left) }
                skin(.text).frame(width: 3).offset(x: x(0) - 1.5)
                handle("Seconds before the peak", rule.beforeSec, at: left) { set($0, nil) }
                    .gesture(DragGesture(minimumDistance: 0, coordinateSpace: .named("around")).onChanged { StepPace.step("clips.moments.rule.drag"); set(-(from + Double($0.location.x / width) * (to - from)), nil) }.onEnded { _ in StepPace.end("clips.moments.rule.drag") })
                handle("Seconds after the peak", rule.afterSec, at: right) { set(nil, $0) }
                    .gesture(DragGesture(minimumDistance: 0, coordinateSpace: .named("around")).onChanged { StepPace.step("clips.moments.rule.drag"); set(nil, from + Double($0.location.x / width) * (to - from)) }.onEnded { _ in StepPace.end("clips.moments.rule.drag") })
            }
            .frame(width: width, height: height, alignment: .topLeading)
            .coordinateSpace(.named("around"))
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
    }

    private func handle(_ name: String, _ value: Double, at x: CGFloat, _ change: @escaping (Double) -> Void) -> some View {
        RoundedRectangle(cornerRadius: 8, style: .continuous).fill(skin(.text)).frame(width: 16, height: 56).shadow(color: .black.opacity(0.35), radius: 3, y: 2)
            .padding(.horizontal, 8).contentShape(Rectangle()).offset(x: x - 16, y: 20)
            .accessibilityElement().accessibilityLabel(name).accessibilityValue("\(Int(value)) seconds")
            .accessibilityAdjustableAction { change(value + ($0 == .increment ? 1 : -1)) }
    }
}

// MARK: - Where his camera stands
