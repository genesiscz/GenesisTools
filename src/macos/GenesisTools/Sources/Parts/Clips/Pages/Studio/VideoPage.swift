import SwiftUI

/// The open video: its question, one row for each sentence, and at the foot the voice and the price.
struct VideoPage: View {
    let model: StudioModel
    let studio: ClipsStudio
    let size: CGSize
    @Environment(\.clipsSkin) private var skin
    @ClipsMoves private var moves

    var body: some View {
        let _ = RenderProbe.hit("clips.videoPage")
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 14) {
                Text(verbatim: studio.video.question).font(ClipsFont.page(letters)).lineSpacing(-1).foregroundStyle(skin(.text)).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityAddTraits(.isHeader)
                Button("All videos") { model.leave() }.buttonStyle(.clipsKey()).fixedSize().instantTooltip("Back to all videos (Esc)")
            }
            .padding(.top, 24)
            Text(verbatim: lead).font(ClipsFont.read(15)).foregroundStyle(skin(.second)).lineLimit(1).padding(.top, 6)
            if model.rows.isEmpty, model.draft == nil, !model.asksRewrite { NoSentence(model: model) } else { sentences }
            foot.padding(.top, 10).padding(.bottom, 20)
        }
        .padding(.horizontal, ClipsMeasure.edge)
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .sheet(item: Binding(get: { model.sheet }, set: { if $0 == nil { model.closeSheet() } else { model.sheet = $0 } })) { StudioSheetView(model: model, sheet: $0) }
    }

    /// A long question has smaller letters, so that all of it stands there.
    private var letters: CGFloat { studio.video.question.count > 90 ? 22 : studio.video.question.count > 55 ? 26 : 31 }

    private var lead: String {
        let count = model.rows.count, language = StudioVoices.language(studio.video.series.language)
        return "\(studio.video.series.title). " + (count == 0 ? "In \(language)." : "\(Plural.count(count, "sentence")), \(ClipsTime.length(studio.check.seconds)), in \(language).")
    }

    private var sentences: some View {
        ScrollViewReader { reader in
            ScrollView(.vertical) {
                VStack(spacing: 3) {
                    ForEach(model.rows) { SentenceRow(model: model, row: $0).id($0.id) }
                    if let words = model.takenOut { TakenOut(words: words) { model.undo() } }
                    if let draft = model.draft, draft.scene == nil { NewSentence(model: model).id("new") }
                }
                .padding(.top, 14)
                .padding(.bottom, 14)
                .padding(.horizontal, 14)
            }
            .padding(.horizontal, -ClipsMeasure.edge)
            .onChange(of: model.chosen) { go(reader, to: model.chosen) }
            .onChange(of: model.showsSource) { if model.showsSource { go(reader, to: model.chosen) } }
            .onChange(of: model.draft?.scene == nil && model.draft != nil) { if model.draft != nil, model.draft?.scene == nil { go(reader, to: "new") } }
        }
        .padding(.top, 10)
        .accessibilityElement(children: .contain)
        .accessibilityLabel("Sentences")
    }

    private func go(_ reader: ScrollViewProxy, to id: String?) {
        if let id { withAnimation(moves.animation(ClipsMotion.release)) { reader.scrollTo(id) } }
    }

    private var isNarrow: Bool { size.width < 700 }

    /// Beside the check of the sentences: what is still to be read, and the two things that Claude can do with them.
    private var claude: some View {
        HStack(spacing: 10) {
            if case .open = model.next, model.unread > 0 {
                Text(verbatim: "Before a post, \(model.unread == 1 ? "1 sentence needs" : "\(model.unread) sentences need") your yes beside the source.").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).lineLimit(2)
            }
            Spacer(minLength: 0)
            if model.canJudge {
                Button("A second look") { model.judge() }.buttonStyle(.clipsKey(.quiet)).fixedSize()
                    .instantTooltip("Claude reads each sentence beside its page and marks what the page says less or otherwise. It uses your Claude plan. Your yes is still needed.")
            }
            if model.canWrite {
                Button("Write it again") { model.askWrite() }.buttonStyle(.clipsKey(.quiet)).fixedSize()
                    .instantTooltip("Claude writes the sentences and drawings anew from the same pages. It uses your Claude plan.")
            }
        }
    }

    private var money: some View {
        (Text(verbatim: model.moneyWords.first).fontWeight(.semibold).foregroundColor(skin(.text)) + Text(verbatim: model.moneyWords.rest))
            .font(ClipsFont.read(13)).monospacedDigit().lineSpacing(3).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var foot: some View {
        if model.asksRewrite { RewritePart(model: model) } else if let bill = model.bill { BillPart(model: model, bill: bill) } else if let question = model.question { MovesPart(model: model, words: question.words, lost: question.lost) } else {
            VStack(alignment: .leading, spacing: 9) {
                if let failure = model.failure { FailedPart(failure: failure) }
                if let failure = model.writerFailure { FailedPart(failure: failure) }
                if let writing = model.writing { WritingPart(model: model, writing: writing) }
                HStack(alignment: .center, spacing: 14) {
                    Button { model.edit(nil) } label: { KeyLabel(title: "Sentence", symbol: "plus") }.buttonStyle(.clipsKey()).fixedSize().disabled(!model.can(ClipsAPI.StudioSet.name)).instantTooltip("Add a sentence")
                    HStack(spacing: 8) {
                        VoiceMenu(model: model, voice: studio.video.series.voice, goneName: studio.voiceName)
                        Button { model.listen() } label: { Image(systemName: "speaker.wave.2.fill").font(.system(size: 12, weight: .bold)) }
                            .buttonStyle(.clipsKey()).disabled(!model.canListen)
                            .instantTooltip(model.canListen ? "Hear the chosen sentence" : "Hear it after \"Make the video\"").accessibilityLabel("Hear the chosen sentence")
                    }
                    .fixedSize()
                    Spacer(minLength: 0)
                    if !model.rows.isEmpty, !isNarrow { money.multilineTextAlignment(.trailing).frame(maxWidth: 290, alignment: .trailing) }
                }
                if !model.rows.isEmpty, isNarrow { money }
                if let line = model.voiceLine { VoiceLinePart(model: model, line: line) }
                if let extras = studio.extras, !extras.yes { ExtrasPart(model: model, extras: extras) }
                if !model.rows.isEmpty, model.writing == nil { claude }
            }
        }
    }
}

/// A video that is only a question.
private struct NoSentence: View {
    let model: StudioModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.noSentence")
        if let writing = model.writing {
            PageEmpty(title: writing.kind == .write ? "Claude is writing" : "Claude is reading", fact: "It finds pages, takes facts with their quotes, and writes the sentences and drawings. This takes some minutes.", mood: .works)
        } else if model.canWrite {
            VStack(spacing: 0) {
                Snip(size: 74, mood: .looks)
                Text("No sentence yet").font(ClipsFont.page(32)).tracking(-0.8).foregroundStyle(skin(.text)).padding(.top, 26).accessibilityAddTraits(.isHeader)
                Text("Claude finds pages, takes facts with their quotes, and writes the sentences and drawings. It uses your Claude plan and takes some minutes. Or write them yourself.")
                    .font(ClipsFont.read(15)).lineSpacing(3).foregroundStyle(skin(.second)).multilineTextAlignment(.center).frame(maxWidth: 440).padding(.top, 10)
                HStack(spacing: 12) {
                    Button("Let Claude write it") { model.askWrite() }.buttonStyle(.clipsKey(.main, .large))
                    Button("Write the first one") { model.edit(nil) }.buttonStyle(.clipsKey(.plain, .large))
                }
                .padding(.top, 26)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            PageEmpty(title: "No sentence yet", fact: "Start with what sounds wrong and is true. One idea in each sentence. Every number needs a page that says it.", key: "Write the first one") { model.edit(nil) }
        }
    }
}

/// Claude writes the sentences anew only after this yes.
private struct RewritePart: View {
    let model: StudioModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.rewritePart")
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text("Claude writes these sentences anew").font(ClipsFont.name(15)).foregroundStyle(skin(.text))
                Text("The pages and the facts stay. Undo brings these sentences back, and they need your yes again. It uses your Claude plan.")
                    .font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button("Leave them") { model.asksRewrite = false }.buttonStyle(.clipsKey())
            Button("Write them anew") { model.writeAnew() }.buttonStyle(.clipsKey(.main))
        }
    }
}

/// What Claude does now, and the key that stops it.
private struct WritingPart: View {
    let model: StudioModel
    let writing: StudioModel.Writing
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.writingPart")
        HStack(spacing: 12) {
            Text(verbatim: writing.words.isEmpty ? "Claude is writing" : writing.words).font(ClipsFont.read(13)).monospacedDigit().foregroundStyle(skin(.text)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            Button("Stop") { model.stopWriting() }.buttonStyle(.clipsKey()).fixedSize().disabled(writing.jobId == nil).instantTooltip("Stop. The pages and facts that it found stay.")
        }
    }
}

private struct NewSentence: View {
    let model: StudioModel
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.newSentence")
        HStack(alignment: .top, spacing: 15) {
            EmptyCard()
            SentenceEditor(model: model).padding(.vertical, 6)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 10)
        .background(skin(.field), in: RoundedRectangle(cornerRadius: 21, style: .continuous))
    }
}

private struct TakenOut: View {
    let words: String
    let back: () -> Void
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.takenOut")
        HStack(spacing: 12) {
            Text(verbatim: "Taken out: \(words)").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(1)
            Button("Bring it back", action: back).buttonStyle(.clipsKey()).fixedSize()
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 10)
    }
}

/// The voices: the ones of the service first, then the ones of this Mac, which are for a try.
private struct VoiceMenu: View {
    let model: StudioModel
    let voice: ClipsStudio.Voice
    /// The name of a learned voice: its own name in the script is an id.
    let goneName: String?

    var body: some View {
        let _ = RenderProbe.hit("clips.voiceMenu")
        let name = model.voiceChoice?.title ?? goneName ?? voice.short
        MenuButton(style: .clipsKey(), items: items) {
            HStack(spacing: 8) {
                Image(systemName: "mic.fill").font(.system(size: 11.5, weight: .bold))
                Text(verbatim: "Voice: \(name)").lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .bold))
            }
        }
        .accessibilityLabel("Voice: \(name)")
    }

    private func chosen(_ title: String, _ group: String) -> [MenuButtonItem] {
        let rows = model.voiceChoices.filter { $0.group == group }
        guard !rows.isEmpty else { return [] }
        return [.note(title)] + rows.map { row in .action(row.title, checked: row.names(voice)) { model.speak(with: row.voice) } } + [.divider]
    }

    private func items() -> [MenuButtonItem] {
        let named = ([voice] + (model.list.value?.series.map(\.voice) ?? [])).filter { one in !one.isOfThisMac && !model.voiceChoices.contains { $0.names(one) } }
            .reduce(into: [ClipsStudio.Voice]()) { if !$0.contains($1) { $0.append($1) } }
        let own = StudioVoices.installed(for: model.language)
        return chosen("Free, and a post may use them", "post") + chosen("Your own voices", "own")
            + named.map { one in .action(one == voice ? goneName ?? one.short : one.short, checked: one == voice) { model.speak(with: one) } } + (named.isEmpty ? [] : [.divider])
            + [.note(own.isEmpty ? "This Mac has no voice for this language" : "Of this Mac, for a try only")]
            + own.map { one in
                .action(one.name, checked: voice.isOfThisMac && one.name == voice.name) { model.speak(with: .init(accountId: "this-mac", provider: "macos", model: "system", name: one.name)) }
            }
            + [.divider, .action("Make a voice from a recording…") { model.openVoices() }]
    }
}

/// The line under the voice. It has one height, so a load that begins or ends moves nothing.
private struct VoiceLinePart: View {
    let model: StudioModel
    let line: StudioModel.VoiceLine
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.voiceLine")
        HStack(spacing: 12) {
            Text(verbatim: words).font(ClipsFont.read(12.5)).monospacedDigit().foregroundStyle(skin(.second)).lineLimit(2).fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
            switch line {
            case .missing(_, _, let failure):
                details(failure)
                Button("Load it") { model.loadVoice() }.buttonStyle(.clipsKey()).fixedSize().disabled(!model.can(ClipsAPI.StudioLoadVoice.name))
                    .instantTooltip("Loads the voice model to this Mac")
            case .unread(let failure):
                details(failure)
                Button("Try again") { model.readVoicesAgain() }.buttonStyle(.clipsKey()).fixedSize().instantTooltip("Reads the voices again")
            case .loading: Button("Stop") { model.stopVoice() }.buttonStyle(.clipsKey()).fixedSize().disabled(model.voiceJob == nil).instantTooltip("Stop the load")
            case .tryOnly, .note, .unusable: EmptyView()
            }
        }
        .frame(height: ClipsKeyStyle.Size.small.height + ClipsKeyStyle.Size.small.edge)
    }

    /// What the program said.
    @ViewBuilder private func details(_ failure: ClipsFailure?) -> some View {
        if let failure, !failure.detail.isEmpty { DetailKey(text: failure.detail) }
    }

    private var words: String {
        switch line {
        case .tryOnly(let words), .note(let words), .unusable(let words): words
        case .missing(let name, let size, let failure): failure.map { "\($0.sentence) \(name) takes \(size)." } ?? "\(name) is not on this Mac yet. It loads once and takes \(size)."
        case .unread(let failure): "The voices could not be read. \(failure.sentence)"
        case .loading(let name, let share): share.map { "Loading \(name), \(Int($0 * 100)) %." } ?? "Loading \(name)."
        }
    }
}

/// What would be ordered and what it costs at most. Quiet: no colour, no movement, and the price is on the key.
private struct BillPart: View {
    let model: StudioModel
    let bill: ClipsAPI.StudioMake.Bill
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.billPart")
        let price = StudioRow.dollars(bill.maxUsd)
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: "\(Plural.count(bill.parts.count, "part")), \(price) at most").font(ClipsFont.name(15)).monospacedDigit().foregroundStyle(skin(.text))
                Text(verbatim: bill.quotaAccounts.isEmpty ? "Nothing is sent before you press the key." : "It uses your plan at \(bill.quotaAccounts.joined(separator: ", ")). Nothing is sent before you press the key.")
                    .font(ClipsFont.read(13)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button("No") { model.bill = nil }.buttonStyle(.clipsKey())
            Button(bill.maxUsd > 0 ? "Pay \(price)" : "Use my plan") { model.payBill() }.buttonStyle(.clipsKey(.main)).monospacedDigit()
        }
    }
}

/// A step that did not work, with the reason. The large key tries it again.
private struct FailedPart: View {
    let failure: ClipsFailure
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.failedPart")
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11.5)).foregroundStyle(skin(.warning)).accessibilityHidden(true)
            Text(verbatim: "\(failure.sentence) \(failure.detail)").font(ClipsFont.read(13)).foregroundStyle(skin(.text)).lineLimit(3).fixedSize(horizontal: false, vertical: true)
        }
    }
}

/// A music, a made picture or a change of the edit: no page proves it, so a person watches the movie once.
private struct ExtrasPart: View {
    let model: StudioModel
    let extras: ClipsStudio.Extras
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.extrasPart")
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: "Also in the movie: \(extras.parts.joined(separator: ", "))").font(ClipsFont.name(14)).foregroundStyle(skin(.text)).lineLimit(3).fixedSize(horizontal: false, vertical: true)
                Text("Watch the video once with its sound. A post needs your yes to this too.").font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
            Button("I watched it, it is right") { model.accept(extras) }.buttonStyle(.clipsKey()).fixedSize().disabled(!model.can(ClipsAPI.StudioAccept.name))
        }
    }
}

/// He changed the clip by hand, and the new movie would move or lose some of it.
private struct MovesPart: View {
    let model: StudioModel
    let words: String
    let lost: [String]
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.movesPart")
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(verbatim: words).font(ClipsFont.name(14)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
                if !lost.isEmpty { Text(verbatim: "Lost: \(lost.joined(separator: ", "))").font(ClipsFont.read(13)).foregroundStyle(skin(.second)).lineLimit(2) }
            }
            Spacer(minLength: 0)
            Button("Leave it") { model.question = nil }.buttonStyle(.clipsKey())
            Button("Make it anyway") { model.buildAnyway() }.buttonStyle(.clipsKey(.main))
        }
    }
}
