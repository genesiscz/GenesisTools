// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/ChatMessages.swift at 2027-01-02T02:45:06+01:00 at commit hash 5636863b38e45c89878b67c92a80507c651f2b4c
//
//  ChatMessages.swift
//
//  The list of questions and answers, and the empty chat.
//

import GenesisKitAIBorder
import SwiftUI

/// The place of the answer that grows. Not the id of the answer alone: that is the stored one in the same list, and the
/// list would keep this view for it.
public struct ChatLivePlace: Hashable {
    public let answer: UUID
    public init(answer: UUID) { self.answer = answer }
}

/// Where the list goes by itself while an answer grows.
nonisolated enum ChatFollow: Equatable {
    /// The person scrolled away.
    case nothing
    /// The end of the list while the steps come. Then the answer is read from its first line, whatever comes under it.
    case answer
    case end

    /// The offset to scroll to. `question` is the top of the last question in the list, `answer` the top of the text
    /// under it, and `waits` that a card waits for a press at the end.
    func offset(content: CGFloat, container: CGFloat, question: CGFloat?, answer: CGFloat?, waits: Bool) -> CGFloat? {
        let end = max(0, content - container)
        switch self {
        case .nothing: return nil
        case .end: return end
        case .answer:
            guard let question, let answer, !waits else { return end }
            // The question stays in view too when few steps stand between them.
            let first = answer - question <= container * 0.4 ? question : answer
            return min(end, max(0, first - 12))
        }
    }
}

/// The names and the measures that the list and its rows share.
package enum ChatList {
    package static let space = "chat.messages"
    /// A line of text stays readable up to here.
    static let column: CGFloat = 760

    /// The question that each answer answers.
    package static func questions(_ entries: [ChatEntry]) -> [UUID: String] {
        var asked: String?
        var questions: [UUID: String] = [:]
        for entry in entries {
            if entry.message.role == .person { asked = entry.message.text } else { questions[entry.id] = asked }
        }
        return questions
    }
}

/// The tops of the last question and of the text of its answer, from the top of the list.
private struct Tops: Equatable { var question, answer: CGFloat? }

/// The list. It draws rows that its owner builds, so it knows no state of a chat. It follows the answer while it grows,
/// unless the person scrolled away: by the exact place from macOS 15 on, and by an anchor on macOS 14.
public struct ChatMessages<Row: View, Live: View>: View {
    @Environment(\.assistantLook) private var look
    let entries: [ChatEntry]
    var outline: [ChatOutline] = []
    /// The list of another chat starts at its end.
    let chat: ChatID
    var isBusy = false
    /// A card waits for a press at the end.
    var waits = false

    /// The words of the button that leads to the end of the list.
    static func latestTitle(waits: Bool) -> String {
        waits ? String(localized: "Waiting for you") : String(localized: "Latest")
    }
    /// The hit of the finder that the person stands on, and how far down it is in a long piece.
    var hit: ChatFindHit?
    var share: (ChatFindHit) -> CGFloat? = { _ in nil }
    /// `textTop` takes the top of the text of the answer, each time it changes.
    @ViewBuilder let row: (ChatEntry, _ question: String?, _ textTop: @escaping (CGFloat) -> Void) -> Row
    /// What stands under the rows: the answer that grows, or the empty chat.
    @ViewBuilder let live: (_ questionTop: @escaping (CGFloat) -> Void, _ textTop: @escaping (CGFloat) -> Void) -> Live

    @State private var tops = Tops()

    public init(entries: [ChatEntry], outline: [ChatOutline] = [], chat: ChatID, isBusy: Bool = false,
                waits: Bool = false, hit: ChatFindHit? = nil, share: @escaping (ChatFindHit) -> CGFloat? = { _ in nil },
                @ViewBuilder row: @escaping (ChatEntry, _ question: String?, _ textTop: @escaping (CGFloat) -> Void) -> Row,
                @ViewBuilder live: @escaping (_ questionTop: @escaping (CGFloat) -> Void, _ textTop: @escaping (CGFloat) -> Void) -> Live) {
        self.entries = entries
        self.outline = outline
        self.chat = chat
        self.isBusy = isBusy
        self.waits = waits
        self.hit = hit
        self.share = share
        self.row = row
        self.live = live
    }

    public var body: some View {
        ScrollViewReader { proxy in
            if #available(macOS 15, *) {
                list.modifier(FollowsByPlace(tops: $tops, proxy: proxy, chat: chat, isBusy: isBusy, waits: waits,
                                             hit: hit, share: share))
            } else {
                list.defaultScrollAnchor(.bottom)
                    .id(chat)
                    .onChange(of: hit) { _, hit in
                        if let hit { proxy.scrollTo(hit.anchor, anchor: UnitPoint(x: 0.5, y: share(hit) ?? 0.5)) }
                    }
            }
        }
    }

    private var list: some View {
        ScrollView {
            LazyVStack(spacing: look.sizes.xl) {
                ForEach(outline) { ChatGapView(message: $0) { ChatQuestionView(text: $0) } }
                let questions = ChatList.questions(entries)
                let last = entries.last { $0.message.role == .person }?.id
                ForEach(entries) { entry in
                    row(entry, questions[entry.id]) { top in
                        // The one before a running turn is not its answer.
                        if !isBusy, entry.id == entries.last?.id { tops.answer = top }
                    }
                    .onGeometryChange(for: CGFloat?.self) { geometry in
                        entry.id == last ? geometry.frame(in: .named(ChatList.space)).minY : nil
                    } action: { top in
                        if let top { tops.question = top }
                    }
                }
                live({ tops.question = $0 }, { tops.answer = $0 })
            }
            .frame(maxWidth: ChatList.column)
            .frame(maxWidth: .infinity)
            .padding(look.sizes.md)
            .coordinateSpace(.named(ChatList.space))
        }
    }
}

@available(macOS 15, *)
private struct FollowsByPlace: ViewModifier {
    @Environment(\.assistantLook) private var look
    @Binding var tops: Tops
    let proxy: ScrollViewProxy
    let chat: ChatID
    let isBusy: Bool
    let waits: Bool
    let hit: ChatFindHit?
    let share: (ChatFindHit) -> CGFloat?

    @State private var position = ScrollPosition(edge: .bottom)
    @State private var isAtEnd = true
    @State private var follows = ChatFollow.end
    @State private var sizes = Sizes(content: 0, container: 0)
    /// The hit that stands now, for the second try.
    @State private var standing: ChatFindHit?

    private struct Sizes: Equatable { let content, container: CGFloat }
    /// So near to the end counts as at the end.
    private static let atEnd: CGFloat = 40

    func body(content: Content) -> some View {
        content
            .scrollPosition($position)
            .defaultScrollAnchor(.bottom, for: .initialOffset)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.contentOffset.y + geometry.containerSize.height >= geometry.contentSize.height - Self.atEnd
            } action: { _, atEnd in
                isAtEnd = atEnd
            }
            .onScrollGeometryChange(for: Sizes.self) { geometry in
                Sizes(content: geometry.contentSize.height, container: geometry.containerSize.height)
            } action: { _, sizes in
                self.sizes = sizes
                follow()
            }
            .onChange(of: tops) { follow() }
            // A card that comes to wait is scrolled to, also under text of the model.
            .onChange(of: waits) { follow() }
            .onScrollPhaseChange { old, new in
                // Only what the person does decides whether the list follows.
                if new == .interacting { follows = .nothing }
                if new == .idle, old != .animating, follows == .nothing, isAtEnd { follows = .end }
            }
            // A lazy list keeps its place. After a long chat a new one stood outside the window.
            .id(chat)
            .overlay(alignment: .bottom) {
                // While the list stands at the answer by itself, more below it is nothing that was missed.
                if !isAtEnd, follows != .answer {
                    Button {
                        follows = .end
                        position.scrollTo(edge: .bottom)
                    } label: {
                        Label(ChatMessages<EmptyView, EmptyView>.latestTitle(waits: waits), systemImage: "arrow.down")
                            .font(look.font(.caption, size: 12))
                            .foregroundColor(look.colors.textPrimary)
                            .padding(.horizontal, look.sizes.md)
                            .padding(.vertical, 6)
                            .background(look.colors.surfaceElevated, in: Capsule())
                            .overlay(Capsule().stroke(look.colors.glassBorder, lineWidth: 1))
                            .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .padding(look.sizes.sm)
                }
            }
            .onChange(of: chat) {
                follows = .end
                tops = Tops()
            }
            .onChange(of: isBusy) { _, busy in
                // A new question is at the end, wherever the person was.
                guard busy else { return }
                follows = .answer
                tops = Tops()
                position.scrollTo(edge: .bottom)
            }
            .onChange(of: hit) { _, hit in
                standing = hit
                guard let hit else { return }
                follows = .nothing
                // The message first: the list makes it only then, and its pieces can be scrolled to after that. How
                // soon depends on the Mac, so it is asked twice.
                proxy.scrollTo(hit.anchor.key.message)
                proxy.scrollTo(ChatLivePlace(answer: hit.anchor.key.message))
                let place = UnitPoint(x: 0.5, y: share(hit) ?? 0.5)
                Task { @MainActor in
                    for wait in [0, 80] {
                        try? await Task.sleep(for: .milliseconds(wait))
                        if standing == hit { proxy.scrollTo(hit.anchor, anchor: place) }
                    }
                }
            }
    }

    private func follow() {
        if follows == .end {
            position.scrollTo(edge: .bottom)
        } else if let y = follows.offset(content: sizes.content, container: sizes.container, question: tops.question,
                                         answer: tops.answer, waits: waits) {
            position.scrollTo(y: y)
        }
    }
}
