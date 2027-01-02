import GenesisKitBase
import SwiftUI

/// "Write a reminder" under a wait: the fixed text in three tones and three languages, an editable field, Copy, Open,
/// a model that writes it on a click, and "Mark as reminded". Nothing is sent: the owner copies the text and sends it.
struct WorkReminderSection: View {
    let model: WorkScreenModel
    @ObservedObject var drafts: WorkItemInspectorDrafts
    let item: WorkItemDetail.Item
    let wait: WorkWait
    /// A picture test draws the open panel without a click.
    var startsOpen = false
    let externalLink: (String, URL) -> AnyView

    @State private var open = false
    @State private var closed = false

    var body: some View {
        if open || (startsOpen && !closed) {
            WorkReminderPanel(model: model, drafts: drafts, item: item, who: wait.who, externalLink: externalLink) {
                open = false
                closed = true
            }
        } else {
            HStack(spacing: 8) {
                KitButton("Write a reminder", symbol: "envelope", kind: .ghost, size: .small,
                          tooltip: "Draft a message to \(wait.who). Nothing is sent.",
                          identifier: "work.detail.reminder.open") { open = true }
                if let reminded = wait.remindedAt {
                    Text(verbatim: "Reminded \(WorkWaitWords.day(reminded))")
                        .font(.system(size: 11)).foregroundStyle(.secondary)
                        .accessibilityIdentifier("work.detail.reminder.last")
                }
            }
        }
    }
}

private struct WorkReminderPanel: View {
    let model: WorkScreenModel
    @ObservedObject var drafts: WorkItemInspectorDrafts
    let item: WorkItemDetail.Item
    let who: String
    let externalLink: (String, URL) -> AnyView
    let close: () -> Void

    @AppStorage("work.reminder.tone") private var toneRaw = WorkReminderTone.neutral.rawValue
    /// nil: the language of the titles.
    @State private var language: WorkReminderLanguage?
    @State private var shown: Shown?
    @State private var failure: String?
    @State private var writing = false
    @State private var writeFailure: String?
    @State private var marking = false
    /// Only the newest read publishes.
    @State private var generation = 0

    private var tone: WorkReminderTone { WorkReminderTone(rawValue: toneRaw) ?? .neutral }

    private struct Asked: Hashable { var tone: WorkReminderTone; var language: WorkReminderLanguage? }
    /// The text on screen, and what it was read for.
    private struct Shown { var asked: Asked; var draft: WorkReminderText }

    private var asked: Asked { Asked(tone: tone, language: language) }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if let failure {
                FailureInline(.unexpected(failure, outcome: "Could not write the reminder", action: "Read the draft",
                                          area: "work"),
                              form: .compact, identifier: "work.detail.reminder.failure") {
                    Task { await read() }
                }
                closeButton
            } else if let shown {
                editor(shown)
            } else {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.mini)
                    Text("Writing the fixed text").foregroundStyle(.secondary)
                }
                .font(.system(size: 11)).accessibilityIdentifier("work.detail.reminder.loading")
            }
        }
        .task(id: asked) { await read() }
    }

    private func editor(_ shown: Shown) -> some View {
        let draft = shown.draft
        // While another tone or language loads, the text on screen is still the one before.
        let loading = shown.asked != asked
        let key = WorkItemInspectorDrafts.reminderKey(ref: item.id, who: who, tone: shown.asked.tone,
                                                      language: draft.language)
        let edited = drafts.typed(key)
        let text = Binding(get: { drafts.typed(key) ?? draft.text }, set: { drafts.binding(key).wrappedValue = $0 })
        return VStack(alignment: .leading, spacing: 8) {
            GenSegmentedTabs("Tone", items: WorkReminderTone.allCases.map { .init($0, $0.title) },
                             selection: Binding(get: { tone }, set: { toneRaw = $0.rawValue }),
                             identifier: "work.detail.reminder.tone")
            GenSegmentedTabs("Language", items: WorkReminderLanguage.allCases.map { .init($0, $0.title) },
                             selection: Binding(get: { WorkReminderLanguage(rawValue: draft.language) ?? .en },
                                                set: { language = $0 }),
                             identifier: "work.detail.reminder.language")
            if draft.outside != nil {
                WorkHint("A title in this text came from outside. Read it before you send it.")
            }
            // A disabled `TextEditor` still takes typing, so while a read runs the text stands as plain text.
            Group {
                if loading {
                    ScrollView {
                        Text(verbatim: text.wrappedValue).padding(.horizontal, 5)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                } else {
                    TextEditor(text: text).scrollContentBackground(.hidden)
                }
            }
            .font(.system(size: 12))
            .padding(6).frame(minHeight: 130, maxHeight: 260)
            .overlay(RoundedRectangle(cornerRadius: 6).stroke(.white.opacity(0.12)))
            .accessibilityLabel("Reminder for \(who)")
            .accessibilityIdentifier("work.detail.reminder.text")
            if let by = drafts.modelWriter(key) {
                Text(verbatim: "Written by \(by).").font(.system(size: 11)).foregroundStyle(.secondary)
                    .accessibilityIdentifier("work.detail.reminder.by")
            }
            WrapLayout(spacing: 8, lineSpacing: 6) {
                KitButton("Copy", symbol: "doc.on.doc", size: .small, tooltip: "Copy the text. Nothing is sent.",
                          identifier: "work.detail.reminder.copy") {
                    Clipboard.copy(text.wrappedValue, what: "reminder")
                }
                .disabled(loading)
                if let link = draft.open, let url = WorkWaitWords.webAddress(link) {
                    externalLink("Open", url).accessibilityIdentifier("work.detail.reminder.open-link")
                }
                KitButton(writing ? "Writing" : "Write with a model", symbol: "sparkles", kind: .ghost, size: .small,
                          tooltip: "A subscription model writes it from the titles, the days and the tone. It costs budget.",
                          identifier: "work.detail.reminder.write") {
                    Task { await write(into: key, shown: shown) }
                }
                .disabled(writing || loading)
                if edited != nil {
                    KitButton("Back to the fixed text", kind: .ghost, size: .small,
                              identifier: "work.detail.reminder.reset") { drafts.takeFixedText(key) }
                        .disabled(loading)
                }
                if drafts.ownTexts(key).contains(where: { $0 != edited }) {
                    KitButton("Back to my text", kind: .ghost, size: .small,
                              identifier: "work.detail.reminder.mine") { drafts.takeOwnText(key) }
                        .disabled(loading)
                }
                KitButton("Mark as reminded", symbol: "checkmark", kind: .ghost, size: .small,
                          tooltip: "Note that you sent it. \(who) leaves the waiting list for a while.",
                          identifier: "work.detail.reminder.mark") {
                    Task { await mark() }
                }
                .disabled(marking || loading)
                closeButton
            }
            if let writeFailure {
                Text(verbatim: writeFailure).font(.system(size: 11)).foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                    .accessibilityIdentifier("work.detail.reminder.write-error")
            }
        }
    }

    private var closeButton: some View {
        KitButton("Close", kind: .ghost, size: .small, identifier: "work.detail.reminder.close", action: close)
    }

    private func read() async {
        generation += 1
        let mine = generation
        let wanted = asked
        do {
            let read = try await model.source.reminderDraft(who: who, refs: [item.id], tone: wanted.tone,
                                                            language: wanted.language, project: item.project)
            guard mine == generation else { return }
            shown = Shown(asked: wanted, draft: read)
            failure = nil
        } catch {
            guard mine == generation, !Task.isCancelled else { return }
            failure = error.localizedDescription
        }
    }

    private func write(into key: WorkItemInspectorDrafts.Key, shown: Shown) async {
        guard !writing else { return }
        writing = true
        defer { writing = false }
        writeFailure = nil
        let newest = drafts.modelRequest(key)
        do {
            let written = try await model.source.reminderWrite(
                who: who, refs: [item.id], tone: shown.asked.tone,
                language: WorkReminderLanguage(rawValue: shown.draft.language), project: item.project)
            guard newest() else { return }
            drafts.takeModelText(written, into: key)
        } catch {
            writeFailure = error.localizedDescription
        }
    }

    private func mark() async {
        guard !marking else { return }
        marking = true
        defer { marking = false }
        // The line under the closed panel says "Reminded <day>"; a failure keeps the text on screen.
        if await model.markReminded(who: who, ref: item.id, project: item.project) { close() }
    }
}

/// A model's text goes into the field; what the person had typed is kept beside it.
extension WorkItemInspectorDrafts {
    /// One field for each person, tone and language: a text for one must not stand for another.
    static func reminderKey(ref: String, who: String, tone: WorkReminderTone, language: String) -> Key {
        Key(ref: ref, purpose: "reminder:\(who):\(tone.rawValue):\(language)")
    }

    /// Notes a request to a model for a field. The closure says, once its reply is here, whether no later request
    /// has answered before it.
    func modelRequest(_ key: Key) -> () -> Bool {
        let mine = (modelAsked[key] ?? 0) + 1
        modelAsked[key] = mine
        return {
            guard mine > self.modelLanded[key] ?? 0 else { return false }
            self.modelLanded[key] = mine
            return true
        }
    }

    private func beside(_ key: Key, _ part: String) -> Key { Key(ref: key.ref, purpose: "\(key.purpose):\(part)") }

    /// What the person typed and no longer stands in the field, the newest last.
    func ownTexts(_ key: Key) -> [String] {
        var texts: [String] = []
        while let text = typed(beside(key, "mine\(texts.count)")) { texts.append(text) }
        return texts
    }

    /// The field's text joins the kept ones; a model's text that the person did not change is no text of theirs.
    private func keepOwn(_ key: Key) {
        let own = ownTexts(key)
        guard let current = typed(key), current != typed(beside(key, "model")), !own.contains(current) else { return }
        binding(beside(key, "mine\(own.count)")).wrappedValue = current
    }

    func takeFixedText(_ key: Key) {
        keepOwn(key)
        forget(key)
    }

    /// The newest text of their own, and with each further call the one before it, around again at the end.
    func takeOwnText(_ key: Key) {
        keepOwn(key)
        let own = ownTexts(key)
        guard !own.isEmpty else { return }
        let at = typed(key).flatMap(own.firstIndex) ?? 0
        binding(key).wrappedValue = own[at > 0 ? at - 1 : own.count - 1]
    }

    func takeModelText(_ written: WorkReminderText, into key: Key) {
        // Read when the text arrives, so words typed while the model wrote are kept too.
        keepOwn(key)
        binding(beside(key, "model")).wrappedValue = written.text
        binding(beside(key, "by")).wrappedValue = written.by ?? "a model"
        binding(key).wrappedValue = written.text
    }

    /// Who wrote the text in the field; nil once it is another text.
    func modelWriter(_ key: Key) -> String? {
        typed(key) != nil && typed(key) == typed(beside(key, "model")) ? typed(beside(key, "by")) : nil
    }
}

extension WorkScreenModel {
    /// "Mark as reminded": the wait keeps the time, and the notice's Undo puts the time before back.
    @discardableResult
    func markReminded(who: String, ref: String, project: String?) async -> Bool {
        do {
            let marks = try await source.reminded(who: who, refs: [ref], at: nil, expect: nil, project: project).marks
            reload()
            noticeStack.push(.init(text: "Noted that you reminded \(who)", actions: [
                .undo { [weak self] id in
                    Task { await self?.unmarkReminded(who: who, marks: marks, project: project, notice: id) }
                }
            ]))
            return true
        } catch {
            let report = FailureReport.unexpected(error.localizedDescription, outcome: "The reminder was not noted",
                                                  action: "Mark as reminded", area: "work")
            noticeStack.push(.init(text: "The reminder was not noted", tone: .error, actions: [.details(report)]))
            return false
        }
    }

    /// `notice`: the one whose Undo was pressed. It says "Undoing…" until this result takes its place.
    func unmarkReminded(who: String, marks: [WorkReminderMark], project: String?, notice: StackedNotice.ID? = nil) async {
        do {
            var kept = false
            for mark in marks {
                let reply = try await source.reminded(who: who, refs: [mark.ref], at: mark.from ?? "none",
                                                      expect: mark.to ?? "none", project: project)
                kept = kept || reply.kept?.isEmpty == false
            }
            reload()
            noticeStack.push(.init(text: kept ? "You noted a newer reminder since, so that note stays"
                                              : "Put the reminder note back"), replacing: notice)
        } catch {
            let report = FailureReport.unexpected(error.localizedDescription, outcome: "The note was not put back",
                                                  action: "Undo a reminder", area: "work")
            noticeStack.push(.init(text: "The note was not put back", tone: .error, actions: [.details(report)]),
                             replacing: notice)
        }
    }
}
