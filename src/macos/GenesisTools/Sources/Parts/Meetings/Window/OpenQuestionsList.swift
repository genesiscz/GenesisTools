import SwiftUI

/// The open speaker questions of all meetings (or of one project), the one whose answer names the most lines first. A
/// click opens the meeting at that question; the list stays beside it and keeps its place.
struct OpenQuestionsList: View {
    let model: MeetingsWindowModel
    let project: String?

    private var questions: OpenQuestionsModel { model.questions }

    var body: some View {
        LoadablePane(state: questions.state(project), reading: "Reading the open questions…",
                     what: "The open questions did not load", retry: { questions.retry(project) }) { answer in
            if answer.questions.isEmpty {
                EmptyState(symbol: "checkmark.circle", text: "No open question",
                           detail: project.map { "No meeting of \($0) asks who speaks." } ?? "No meeting asks who speaks.")
                    .frame(maxHeight: .infinity)
            } else {
                OpenQuestionRows(model: model, project: project, answer: answer)
            }
        }
        .accessibilityIdentifier("meetings.questions")
    }
}

private struct OpenQuestionRows: View {
    let model: MeetingsWindowModel
    let project: String?
    let answer: OpenQuestions
    @FocusState private var focused: Bool

    private var questions: OpenQuestionsModel { model.questions }

    var body: some View {
        let selected = questions.selected[project]
        VStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: OpenQuestionWords.summary(answer.total)).font(.system(size: 12, weight: .medium))
                Text("The answer that names the most lines comes first.").font(.system(size: 11)).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 16).padding(.vertical, 8)
            .accessibilityElement(children: .combine)
            Divider()
            ScrollViewReader { proxy in
                ScrollView {
                    // A lazy stack, not a List, as in the Items tab: a List builds every row for an accessibility client.
                    LazyVStack(alignment: .leading, spacing: 2) {
                        ForEach(answer.questions) { question in
                            OpenQuestionRow(question: question, showsProject: project == nil, selected: question.key == selected,
                                            focused: focused) {
                                focused = true
                                model.openQuestion(question, in: project)
                            }
                            .equatable()
                        }
                    }
                    .scrollTargetLayout()
                    .padding(.horizontal, 6).padding(.vertical, 6)
                    if let page = OpenQuestionWords.page(answer) {
                        Text(verbatim: page).font(.system(size: 11)).foregroundStyle(.secondary)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 16).padding(.bottom, 10)
                    }
                }
                .scrollPosition(id: Binding(get: { questions.topRow[project] }, set: { questions.scrolled(to: $0, in: project) }), anchor: .top)
                .focusable()
                .focused($focused)
                .focusEffectDisabled()
                .onKeyPress(.upArrow) { step(-1, proxy: proxy) }
                .onKeyPress(.downArrow) { step(1, proxy: proxy) }
                .onKeyPress(.return) {
                    guard let question = answer.questions.first(where: { $0.key == selected }) else { return .ignored }
                    model.openQuestion(question, in: project, takesKeyboard: true)
                    return .handled
                }
                .onKeyPress(.escape) {
                    guard selected != nil else { return .ignored }
                    questions.select(nil, in: project)
                    return .handled
                }
            }
        }
        .onAppear { if questions.takesFocus() { focused = true } }
        .onChange(of: questions.focusRequest) { _, _ in if questions.takesFocus() { focused = true } }
    }

    private func step(_ offset: Int, proxy: ScrollViewProxy) -> KeyPress.Result {
        guard let key = questions.step(offset, in: project) else { return .handled }
        proxy.scrollTo(key)
        return .handled
    }
}

/// One question: its words, the meeting that asks, and what an answer names. A value row, so a new answer redraws only
/// the rows that changed.
struct OpenQuestionRow: View, Equatable {
    let question: OpenQuestion
    let showsProject: Bool
    let selected: Bool
    let focused: Bool
    let open: () -> Void
    @Environment(\.kitLook) private var look
    @Environment(\.colorScheme) private var scheme

    nonisolated static func == (a: Self, b: Self) -> Bool {
        a.question == b.question && a.showsProject == b.showsProject && a.selected == b.selected
            && (a.focused == b.focused || !a.selected)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: question.text).font(.system(size: 13, weight: .medium))
                // The words that ask stand at the end, so a long one is not cut after its first lines.
                .lineLimit(6).fixedSize(horizontal: false, vertical: true)
            HStack(spacing: 5) {
                let title = OpenQuestionWords.title(question.title, meeting: question.meeting)
                Text(verbatim: title).italic(title != question.title).lineLimit(1).truncationMode(.tail)
                Text(verbatim: "·")
                Text(verbatim: MeetingsFormat.dayTime(question.start)).monospacedDigit().fixedSize()
            }
            .font(.system(size: 11.5)).foregroundStyle(.secondary)
            HStack(spacing: 6) {
                if let reach = OpenQuestionWords.reach(question) {
                    Text(verbatim: reach).lineLimit(1)
                        .foregroundStyle(look == .classic ? Color.secondary : (scheme == .dark ? KitHue.ask.ink : KitHue.ask.solid))
                        .instantTooltip(OpenQuestionWords.reachDetail(question))
                }
                Spacer(minLength: 4)
                if showsProject, let project = question.project {
                    Text(verbatim: project).foregroundStyle(.secondary).lineLimit(1).truncationMode(.tail)
                }
            }
            .font(.system(size: 11.5))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10).padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 6).fill(selected ? Color.accentColor.opacity(focused ? 0.22 : 0.12) : .clear))
        // The whole row takes the click, also beside its words.
        .contentShape(Rectangle())
        .rowButton(cornerRadius: 6, open)
        .liveRow(selected: selected)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(selected ? [.isButton, .isSelected] : .isButton)
        .accessibilityHint("Opens the meeting at this question")
        .accessibilityAction { open() }
        .frameProbe("meetings.question.\(question.key)")
    }
}
