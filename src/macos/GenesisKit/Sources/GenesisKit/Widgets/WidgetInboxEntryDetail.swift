import SwiftUI

enum WidgetInboxRowContext {
    case inlineSource, sessionHeader, projectHeader, list
    /// In the inbox of the item's own session, which is open: nothing names it or leads to it.
    case ownSession
}

/// The item an explicit open asked for, above a list that does not hold it (`WidgetModel.requestedItem`). It is open
/// from the start, because reading it is why the reader came.
struct WidgetRequestedEntry: View {
    @ObservedObject var model: WidgetModel
    let item: WidgetInboxItem
    let context: WidgetInboxRowContext
    @State private var open = true
    @GenReduceMotion private var reduceMotion

    var body: some View {
        WidgetInboxEntry(model: model, item: item, open: open, focused: false, context: context) {
            GenMotion.perform(expanding: !open, reduceMotion: reduceMotion) { open.toggle() }
        }
        .accessibilityIdentifier("widget.requested." + item.id)
    }
}

/// The same item opens in the overview and in the hover list. The parent owns selection and keyboard focus.
struct WidgetInboxEntry: View {
    @ObservedObject var model: WidgetModel
    let item: WidgetInboxItem
    let open: Bool
    let focused: Bool
    let context: WidgetInboxRowContext
    var compact = false
    var focusedOption: String?
    var surface: WidgetSurfaceID?
    let toggle: () -> Void

    var body: some View {
        let session = item.origin == nil ? model.session(forKey: item.key) : nil
        let stage = stagedLine(item)
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 2) {
                WidgetInboxRowHead(value: .init(item: item, source: sourceLabel(session)), open: open,
                                   selected: open || focused, focused: focused, stage: stage, toggle: toggle)
                    .equatable()
                if context == .inlineSource, let session {
                    IconButton(systemName: "tray", tooltip: "Open the whole inbox of " + session.title, size: 11) {
                        model.openSessionInbox(session, on: surface)
                    }.padding(.trailing, 6)
                }
            }.liveRow(selected: open || focused)
            if open {
                WidgetInboxEntryDetail(model: model, item: item, session: session, compact: compact,
                                       context: context,
                                       focusedOption: focusedOption, focusRow: focused, surface: surface)
                    .padding(.horizontal, 12).padding(.top, 2).padding(.bottom, 12)
                    .transition(.genReveal)
            }
        }
        .decisionChrome(waiting: item.needsAnswer, staged: stage != nil, open: open, focused: focused)
        .id(item.id)
    }

    private func sourceLabel(_ session: WidgetSession?) -> String? {
        if context == .sessionHeader || context == .ownSession { return nil }
        if let sender = item.origin { return sender }
        guard let session else { return "Unknown session" }
        let title = WidgetInboxOverview.title(item)
        var parts: [String] = []
        if context == .inlineSource, !session.project.isEmpty, session.project != title,
           session.project != session.title { parts.append(session.project) }
        if !session.title.isEmpty, session.title != title { parts.append(session.title) }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    private func stagedLine(_ item: WidgetInboxItem) -> WidgetStageLine? {
        let option = model.shownStagedOption(item.sourceId, stored: item.draftOption)
        let note = model.shownStagedNote(item.sourceId, item.draft)
        guard item.kind == "decision", item.needsAnswer, option != nil || note != nil else { return nil }
        return WidgetStageLine(phase: model.stagePhase(item.sourceId, draftedAt: item.draftedAt),
                               pick: WidgetStagedText.line(item, option: option, note: note))
    }
}

struct WidgetInboxEntryDetail: View {
    @ObservedObject var model: WidgetModel
    let item: WidgetInboxItem
    let session: WidgetSession?
    let compact: Bool
    let context: WidgetInboxRowContext
    var focusedOption: String?
    var focusRow = false
    var surface: WidgetSurfaceID?
    @State private var earlierOpen = false
    /// The pages read so far. `loadedLimit` is 0 until the first read returns, so an empty array is a real answer.
    @State private var entries: [WidgetGroupEntry] = []
    @State private var groupFailure: FailureReport?
    @State private var groupAttempt = 0
    @State private var groupLimit = 5
    @State private var loadedLimit = 0

    /// The hover list grew for this item: it has the room of the inbox of every session.
    private var narrow: Bool { compact && !model.previewWide }
    private var clamp: Int { narrow ? 8 : 14 }
    private var imageHeight: CGFloat { narrow ? 64 : 96 }

    /// An open decision on the shared decision body: its summary, or its card's text and sections while that session's
    /// cards are cached here, its options (each staging or sending, by the setting), the compact own answer and the
    /// staged Send and Unstage. The hover list (`compact`) adds Send now (all N): it has no staged chip, which the
    /// overview draws above its list.
    private func decision(_ item: WidgetInboxItem) -> some View {
        WidgetDecisionBody(
            model: model, value: WidgetDecisionValue(item: item, card: model.card(for: item)),
            surface: .feed(compact: compact),
            host: WidgetItemStagingHost(model: model, item: item, surface: surface, sendsAll: compact),
            focusedOption: focusRow ? focusedOption : nil,
            ownAnswer: {
                if item.kind == "decision" {
                    // No typing in place: the list is no session, so the click opens the decision with its full field.
                    WidgetCompactOwnAnswer(text: model.ownAnswerText(for: item),
                                           identifier: "widget.overview.ownAnswer." + item.sourceId) {
                        model.openAlert(item, on: surface, ownAnswer: true)
                    }
                }
            },
            footer: { EmptyView() })
    }

    @ViewBuilder private func summary(_ item: WidgetInboxItem) -> some View {
        if model.preferences.overviewSummary, item.needsAnswer,
           let summary = item.summary, !summary.isEmpty {
            WidgetPeekSummary(summary: summary, identifier: "widget.overview.summary").equatable()
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if WidgetDecisionValue.answerable(item) {
                decision(item)
            } else {
                summary(item)
            }
            if let message = item.message {
                WidgetOverviewMessage(message: message, clamp: clamp, imageHeight: imageHeight,
                                      showMedia: { model.showMedia?($0) }, load: { try await model.messageBody(for: item) })
            } else if let reply = item.reply {
                WidgetReceiptBlock(question: reply.question, preview: reply.text, more: reply.more == true,
                                   headTitle: item.title, label: "Answer", clamp: clamp,
                                   imageHeight: imageHeight, showMedia: { model.showMedia?($0) },
                                   load: { try await model.messageBody(for: item) })
                    .accessibilityIdentifier("widget.overview.answer." + item.id)
            } else if item.kind == "decision", !item.needsAnswer, item.option != nil || item.answer != nil {
                let words = [item.option.map { "Answered " + $0.uppercased() }, item.answer]
                    .compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: " · ")
                WidgetAnswerBlock(question: nil, answer: words, more: false, clampLines: 1,
                                  answerer: WidgetAnsweredByLine(via: item.answeredVia, agent: item.answeredBy,
                                      open: model.answererSession(item.answeredBy).map { session in
                                          { model.openSessionInbox(session, on: surface) }
                                      }))
            }
            if let count = item.count, count > 1, item.reply != nil || item.message != nil {
                earlierEntries(count - 1)
            }
            if !compact, let session {
                HStack(spacing: 8) {
                    AIProviderGlyph(meta: AIProviders.meta(for: session.target.provider), size: 18)
                    let shortID = String(session.target.sessionId.prefix(8))
                    Text([context == .list || context == .sessionHeader ? session.project : "",
                          session.visualStatus.label, shortID.caseInsensitiveCompare(session.title) == .orderedSame ? "" : shortID]
                        .filter { !$0.isEmpty }.joined(separator: " · "))
                        .font(.system(size: 11)).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            // A script's post has no session, so it has no row of buttons: an empty one left a gap under the text.
            if item.origin == nil {
                HStack(spacing: 8) {
                    if context != .ownSession {
                        Button(session == nil ? "Session unavailable" : item.openTitle) { model.openInboxItem(item, on: surface) }
                            .buttonStyle(.genHover(accent: item.needsAnswer ? .orange : KitTheme.accent))
                            .disabled(session == nil)
                            .accessibilityIdentifier("widget.overview.open." + item.id)
                    }
                    if let session {
                        if context == .projectHeader || context == .list {
                            Button("Whole inbox") { model.openSessionInbox(session, on: surface) }.buttonStyle(.genHover())
                        }
                        Spacer(minLength: 0)
                        WidgetCmuxButton(model: model, session: session, size: 12)
                    }
                }.font(.caption)
            }
        }
    }

    private func earlierEntries(_ count: Int) -> some View {
        let message = item.message != nil
        let noun = message ? "message" : "answer"
        let title = Plural.count(count, "earlier " + noun)
        return GenDisclosure(isExpanded: $earlierOpen, minHeight: 22,
                      identifier: "widget.overview.earlier." + item.id, accessibilityTitle: title) {
            VStack(alignment: .leading, spacing: 8) {
                if loadedLimit > 0 {
                    ForEach(entries) { entry in
                        VStack(alignment: .leading, spacing: 3) {
                            LiveAgo(date: Date(timeIntervalSince1970: entry.at / 1000), style: .spelled) {
                                entry.read == true ? $0 + " · read" : $0
                            }
                            .font(.caption2).foregroundStyle(.secondary)
                            WidgetReceiptBlock(question: message ? nil : entry.question, preview: entry.text, more: entry.more == true,
                                               headTitle: nil, label: message ? "Message" : "Answer", clamp: 4, imageHeight: 56,
                                               showMedia: { model.showMedia?($0) }, earlier: true,
                                               load: { try await model.entryBody(id: entry.id) })
                        }
                        .opacity(entry.read == true ? 0.72 : 1)
                    }
                    if entries.isEmpty {
                        // The hub lists read ones too, so an empty page means they were deleted or are too old.
                        Text("They are no longer in the inbox.").font(.caption).foregroundStyle(.secondary)
                    } else if entries.count >= loadedLimit, count > entries.count {
                        if groupLimit < 20 {
                            Button("Show " + Plural.count(min(5, count - entries.count), "more " + noun)) {
                                groupLimit = min(20, groupLimit + 5)
                                groupAttempt += 1
                            }.buttonStyle(.genHover()).disabled(groupLimit != loadedLimit)
                        } else if loadedLimit == 20 {
                            Text(Plural.count(count - entries.count, "more " + noun)
                                 + (session == nil ? " beyond the preview limit" : " in the session inbox"))
                                .font(.caption).foregroundStyle(.secondary)
                        }
                    }
                }
                if let groupFailure {
                    FailureInline(groupFailure, form: .compact, identifier: "widget.overview.earlierFailure") {
                        groupAttempt += 1
                    }
                } else if loadedLimit < groupLimit {
                    ProgressView("Loading earlier " + noun + "s").controlSize(.small)
                }
            }.task(id: groupAttempt) {
                guard loadedLimit < groupLimit else { return }
                groupFailure = nil
                do {
                    entries = Array(try await model.answerGroup(for: item, limit: groupLimit).prefix(count))
                    loadedLimit = groupLimit
                }
                catch {
                    guard !Task.isCancelled else { return }
                    groupFailure = FailureReport(title: title, headline: "Earlier " + noun + "s could not be loaded.",
                                                 action: "Load earlier " + noun + "s", log: error.localizedDescription, area: "widget")
                }
            }
        } label: {
            Text(title).font(.system(size: 11, weight: .medium)).foregroundStyle(.secondary)
        }
    }
}

private struct WidgetOverviewMessage: View {
    let message: WidgetInboxItem.Message
    let clamp: Int
    let imageHeight: CGFloat
    let showMedia: (WidgetMediaSelection) -> Void
    let load: () async throws -> WidgetEntryBody

    var body: some View {
        WidgetReceiptBlock(question: nil, preview: message.text, more: message.more == true, headTitle: nil,
                           label: "Message", clamp: clamp, imageHeight: imageHeight, showMedia: showMedia, load: load)
    }
}

private struct WidgetReceiptBlock: View {
    let question: String?
    let preview: String
    let more: Bool
    let headTitle: String?
    let label: String
    let clamp: Int
    let imageHeight: CGFloat
    let showMedia: (WidgetMediaSelection) -> Void
    var earlier = false
    let load: () async throws -> WidgetEntryBody

    @State private var full: WidgetEntryBody?
    @State private var failure: FailureReport?
    @State private var attempt = 0

    private var shownQuestion: String? {
        guard question != nil, let text = full?.question ?? question, !text.isEmpty else { return nil }
        let line = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return earlier || line != headTitle ? text : nil
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            WidgetAnswerBlock(question: shownQuestion, answer: full?.body ?? preview,
                              more: more && full == nil && failure == nil, clampLines: clamp,
                              label: label, earlier: earlier)
                .equatable()
            // The pictures come with the full read: the snapshot carries text only.
            if let images = full?.attachments, !images.isEmpty {
                WidgetCardAttachments(images: images, height: imageHeight, maxWidth: imageHeight * 2.4,
                                      compare: !earlier, showMedia: showMedia)
            }
            if let failure {
                FailureInline(failure, form: .compact, identifier: "widget.overview.receiptFailure") { attempt += 1 }
            }
        }.task(id: attempt) {
            // Every open reads the receipt once: a cut text gets its rest, and any text gets its pictures.
            guard full == nil else { return }
            failure = nil
            do { full = try await load() }
            catch {
                guard !Task.isCancelled else { return }
                let headline = more ? "The full \(label.lowercased()) could not be loaded." : "Attachments could not be checked."
                failure = FailureReport(title: label, headline: headline, action: "Read the \(label.lowercased())",
                                        log: error.localizedDescription, area: "widget")
            }
        }
    }
}
