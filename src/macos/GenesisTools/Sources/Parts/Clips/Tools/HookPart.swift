import SwiftUI

/// The text over the first seconds. What a person writes comes first and shows on the picture while he types.
struct HookPart: View {
    let model: ClipsWindowModel
    let detail: ClipsDetail
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.hookPart")
        VStack(alignment: .leading, spacing: 9) {
            WrappingField(title: "The first words on the picture", prompt: "What makes a stranger stay?", text: .init(get: { model.hookWords }, set: { model.type(hook: $0) }), font: .system(size: 16, weight: .heavy, design: .rounded), done: { model.saveHook() }, wanted: .init(get: { model.typesHook }, set: { model.typesHook = $0 }))
                .environment(\.clipsSkin, skin)
            HStack(spacing: 10) {
                Text(verbatim: standing).font(ClipsFont.strong(12.5)).monospacedDigit().foregroundStyle(skin(.inkSecond)).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 0)
                if detail.hook != nil {
                    Button("Take it out") {
                        model.type(hook: "")
                        model.saveHook()
                    }
                    .buttonStyle(.clipsKey(.paper))
                }
            }
        }
        .onDisappear { model.saveHook() }
    }

    private var standing: String {
        guard let hook = detail.hook else { return "They stand over the first seconds, so that people stay." }
        return "On the picture at \(ClipsTime.clock(hook.fromSec)), for \(max(1, Int((hook.toSec - hook.fromSec).rounded()))) s"
    }
}

/// Claude's ideas are another way to fill the same field, so the page is whole without them.
struct HookIdeas: View {
    let model: ClipsWindowModel
    let detail: ClipsDetail
    /// Said beside each key that sends words away.
    static let leaves = "The words of this clip go to Claude."
    @Environment(\.clipsSkin) private var skin

    private var isWriting: Bool { model.jobs.contains { $0.kind == "clip.titles" && $0.target.clipId == detail.clip.id } }

    var body: some View {
        let _ = RenderProbe.hit("clips.hookIdeas")
        ToolSection("Ideas from Claude") {
            if let titles = detail.titles { doubts(titles) }
            ideas
        }
    }

    @ViewBuilder private var ideas: some View {
        let ideas = model.hookIdeas
        VStack(alignment: .leading, spacing: 8) {
            if !ideas.isEmpty {
                // lint-rules-ignore: short list (at most four hooks)
                ForEach(ideas, id: \.self) { words in
                    HookRow(words: words, isIn: words == model.hookWords) {
                        model.type(hook: words)
                        model.saveHook()
                    }
                }
            }
            if isWriting {
                HStack(spacing: 10) {
                    Snip(size: 22, mood: .works)
                    Text("Claude reads the clip").font(ClipsFont.name(13.5)).foregroundStyle(skin(.text))
                }
                .frame(height: 34)
            } else if detail.transcript {
                Button(ideas.isEmpty ? "Ask Claude for three" : "Three new ones") { model.writeHooks(again: detail.titles != nil) }.buttonStyle(.clipsKey())
                Text(verbatim: Self.leaves).font(ClipsFont.read(12.5)).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true)
            } else if let question = model.wordsQuestion, question.clip == detail.clip.id {
                WordsBanner(question: question) { model.confirmTranscription() }
            }
        }
    }

    /// A name that nobody says in the clip may be misheard or made up.
    @ViewBuilder private func doubts(_ titles: ClipsTitles) -> some View {
        let names = Set((titles.hooks + [titles.title].compactMap { $0 }).flatMap(\.unheardNames)).sorted()
        if !names.isEmpty {
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 11.5)).foregroundStyle(skin(.warning)).accessibilityHidden(true)
                Text(verbatim: "Nobody says \(names.formatted(.list(type: .or).locale(Locale(identifier: "en_GB")))) in this clip. Is the name right?").font(ClipsFont.read(13)).foregroundStyle(skin(.text)).fixedSize(horizontal: false, vertical: true)
            }
        }
    }
}

/// One idea. A click writes it on the picture.
private struct HookRow: View {
    let words: String
    let isIn: Bool
    let choose: () -> Void
    @Environment(\.clipsSkin) private var skin
    @State private var isPointed = false

    var body: some View {
        let _ = RenderProbe.hit("clips.hookRow")
        let shape = RoundedRectangle(cornerRadius: 13, style: .continuous)
        // lint-rules-ignore: short list (at most six ideas for the hook of one clip)
        Button(action: choose) {
            HStack(spacing: 10) {
                Text(verbatim: words).font(.system(size: 14.5, weight: .heavy, design: .rounded)).foregroundStyle(skin(.text)).multilineTextAlignment(.leading).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 6)
                if isIn { Image(systemName: "checkmark").font(.system(size: 12, weight: .bold)).foregroundStyle(skin(.sound, .sign)).accessibilityLabel("On the picture") }
            }
            .padding(.horizontal, 14)
            .frame(minHeight: 40)
            .background(skin(.field).opacity(isPointed || isIn ? 1 : 0.6), in: shape)
            .contentShape(Rectangle())
        }
        .buttonStyle(CardPress())
        .onHover { isPointed = $0 }
        .instantTooltip("Write it on the picture")
        .accessibilityAddTraits(isIn ? .isSelected : [])
    }
}

/// Why a reader chose this moment: his own sentence, where he says it, and what a stranger must know.
struct StoryPart: View {
    let model: ClipsWindowModel
    let told: ClipsTold
    @Environment(\.clipsSkin) private var skin

    var body: some View {
        let _ = RenderProbe.hit("clips.storyPart")
        VStack(alignment: .leading, spacing: 10) {
            PartTitle("The story in it", size: 17)
            Button { model.show(told.quoteSec) } label: {
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: "\u{201C}\(told.quote)\u{201D}").font(.system(size: 15.5, weight: .heavy, design: .rounded)).lineSpacing(1).multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
                    Text(verbatim: "At \(ClipsTime.clock(told.quoteSec))").font(ClipsFont.label(12)).monospacedDigit().foregroundStyle(skin(.inkSecond))
                }
                .foregroundStyle(skin(.ink))
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(RoundedRectangle(cornerRadius: 13, style: .continuous).fill(skin(.said)).shadow(color: .black.opacity(0.22), radius: 3, y: 2))
                .contentShape(Rectangle())
            }
            .buttonStyle(CardPress())
            .instantTooltip("Go to that second")
            if !told.context.isEmpty { Text(verbatim: told.context).font(ClipsFont.read(13)).lineSpacing(2).foregroundStyle(skin(.second)).fixedSize(horizontal: false, vertical: true) }
        }
    }
}

/// The title of the post: Claude's words until a person types their own. What they type is saved.
struct TitlePart: View {
    let model: ClipsWindowModel
    let detail: ClipsDetail
    @Environment(\.clipsSkin) private var skin
    private var clip: String { detail.clip.id }

    private var text: Binding<String> {
        Binding(get: { model.postTitle(of: detail) }, set: { model.type(title: $0, for: clip) })
    }

    var body: some View {
        let _ = RenderProbe.hit("clips.titlePart")
        VStack(alignment: .leading, spacing: 10) {
            WrappingField(title: "Title", prompt: "What people read first", text: text)
            HStack(spacing: 8) {
                Button("Copy") { Clipboard.copy(text.wrappedValue) }.disabled(text.wrappedValue.isEmpty).accessibilityLabel("Copy the title")
                if let written = detail.titles?.title?.text, written != text.wrappedValue { Button("Take Claude's again") { model.resetTitle(of: clip) } }
            }
            .buttonStyle(.clipsKey())
        }
    }
}
