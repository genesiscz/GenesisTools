//
//  ChatCardsTests.swift
//
//  The rules of the cards and of the messages that must survive, with invented data. Parts of the app's tests of the
//  words of a card, the steps of commands and the finds in a text.
//

import Foundation
import GenesisKitAIBorder
import SwiftUI
import XCTest
@testable import GenesisKitAIAssistantComponents

@MainActor
final class ChatCardsTests: XCTestCase {
    private let page = URL(string: "https://example.com/lantern")!

    private func target(_ action: CommandAction? = nil, warning: String? = nil,
                        state: CommandTarget.State = .offered) -> CommandTarget {
        CommandTarget(title: "Lantern", detail: "https://example.com/lantern",
                      action: action ?? .openPage(page, browser: nil), warning: warning, state: state)
    }

    private func mail(to: String) -> ChatOrder {
        ChatOrder(command: "mail.draft", targets: [target(.draft(Draft(kind: .mail, to: to, subject: "Lanterns")))])
    }

    // MARK: - What a hand-over draws

    func testTheRowOfAnEarlierQuestionSaysTheQuestionOnce() {
        let row = CommandTarget(title: "What about the lanterns?", detail: "What about the lanterns?\nTwo are lit.",
                                action: HandoverCard.turn)
        XCTAssertEqual(ChatOrderCard.drawnDetail(of: row), "Two are lit.")
        XCTAssertEqual(ChatOrderCard.drawnDetail(of: target()), "https://example.com/lantern")
    }

    func testTheTextThatTheModelGotIsOfferedOnlyWhenSomethingWent() {
        let step = ChatStep(id: "0", kind: .lookup("search"), title: "Searched", result: "Two lanterns.", state: .done,
                            began: Date())
        let outside = ChatDestination(place: .program("Lantern server"), model: "Lantern server")
        let here = ChatDestination(place: .thisMac, model: "Apple")
        XCTAssertFalse(ChatAnswerView.modelGotText(destination: outside, sent: nil))
        XCTAssertTrue(ChatAnswerView.modelGotText(destination: outside, sent: ChatSent(sources: 0, bytes: 36)))
        XCTAssertTrue(ChatAnswerView.modelGotText(destination: here, sent: nil))
        XCTAssertFalse(ChatStepsView.offersText(step, modelGot: false))
        XCTAssertTrue(ChatStepsView.offersText(step, modelGot: true))
    }

    func testTheLineUnderAnAnswerOfThisMacSaysSentOnlyForWhatWentElsewhere() {
        let here = ChatDestination(place: .thisMac, model: "Apple Intelligence")
        func line(_ sent: ChatSent?) -> String? {
            ChatWords.footerLine(model: nil, seconds: nil, usage: nil, sent: sent, destination: here, isDone: true)
        }
        XCTAssertEqual(line(ChatSent(sources: 0, bytes: 36)), "Nothing left this Mac")
        let other = line(ChatSent(sources: 0, bytes: 36, to: "Model server on this Mac"))
        XCTAssertEqual(other?.hasSuffix("sent to Model server on this Mac"), true, other ?? "")
    }

    func testAPlaceThatWasNotReadDoesNotSayThatNothingWasFound() {
        var step = ChatStep(id: "0", kind: .lookup("search"), title: "Not read for this model: Meetings", state: .done,
                            began: Date())
        step.looked = false
        XCTAssertEqual(ChatWords.stepMeta(step), "")
        XCTAssertFalse(ChatWords.stepSentence(step).contains("none found"))
    }

    func testAnAnswerByCodeStartsItsSourcesClosedWithoutACard() {
        XCTAssertTrue(ChatAnswerView(id: UUID(), text: "Two events.", sourcesStartClosed: true).listStartsClosed)
        XCTAssertFalse(ChatAnswerView(id: UUID(), text: "Two events.").listStartsClosed)
    }

    // MARK: - The keys

    /// The start of the row under the field, as it is drawn.
    private func start(of view: some View, width: CGFloat, reaches: CGFloat) throws -> [Int] {
        let host = NSHostingView(rootView: view.frame(width: width).environment(\.colorScheme, .dark))
        host.frame.size = host.fittingSize
        let picture = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
        host.cacheDisplay(in: host.bounds, to: picture)
        let scale = CGFloat(picture.pixelsWide) / host.bounds.width
        var bright: [Int] = []
        for x in Int(20 * scale)..<Int(reaches * scale) {
            var sum: CGFloat = 0
            for y in (picture.pixelsHigh - Int(36 * scale))..<(picture.pixelsHigh - Int(8 * scale)) {
                sum += picture.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB)?.brightnessComponent ?? 0
            }
            bright.append(Int(sum * 10))
        }
        return bright
    }

    /// The name of a program comes from outside and can be long. It gives way, and the name of the model keeps its width.
    func testALongNameOfAProgramLeavesTheNameOfTheModelItsRoom() throws {
        var values = ChatComposer.Values()
        values.destination = ChatDestination(place: .program("lantern-server, by The Invented Orchard Company"), model: "Lantern Large")
        func row(_ width: CGFloat) throws -> [Int] {
            try start(of: ChatComposer(draft: .constant(""), values: values), width: width, reaches: 150)
        }
        let wide = try row(760)
        XCTAssertGreaterThan(Set(wide).count, 5, "the name is drawn")
        for width: CGFloat in [560, 500, 420] {
            let other = zip(try row(width), wide).filter { abs($0 - $1) > 3 }
            XCTAssertEqual(other.map(\.0), [], "\(width): \(other)")
        }
        XCTAssertEqual(ChatComposer.placeWords(.program("lantern"), isNarrow: false),
                       ["To a program on this Mac: lantern", "To a program on this Mac", nil])
        XCTAssertEqual(ChatComposer.placeWords(.internet("Lantern"), isNarrow: false), ["Over the internet", "Internet"],
                       "the sign that text leaves this Mac never goes")
        XCTAssertEqual(ChatComposer.placeWords(.internet("Lantern"), isNarrow: true), ["Internet"])
        XCTAssertEqual(ChatComposer.placeWords(.thisMac, isNarrow: true), [nil])
    }

    /// A title of several lines keeps the space under it that one line has, so the chip below touches no letter.
    func testATitleOfSeveralLinesHasTheSpaceOfOneLineUnderIt() {
        func height(_ title: String) -> CGFloat {
            var step = ChatStep(id: "0", kind: .lookup("search"), title: title, state: .done, began: Date())
            step.arguments = [("app", "Lamp")].map { ChatStep.Argument($0.0, $0.1) }
            let folds = ChatFolds()
            let answer = UUID()
            folds.set("\(answer)/0", true)
            return NSHostingView(rootView: ChatStepsView(answer: answer, steps: [step], folds: folds).frame(width: 340)).fittingSize.height
        }
        let more = height("Opened the page about the lanterns of the old harbour and their keeper") - height("Opened the page")
        XCTAssertGreaterThan(more, 0)
        XCTAssertEqual(more.truncatingRemainder(dividingBy: 16), 0, "\(more): whole lines of 16")
    }

    func testAHandoverThatIsOverAsksNothing() {
        var order = ChatOrder(command: HandoverCard.command, app: "Lantern", targets: [target(), target()], title: "Send to Lantern?")
        XCTAssertEqual(ChatOrderWords.title(of: order), "Send to Lantern?")
        order.targets[0].state = .done(Date(), .once, undo: nil)
        XCTAssertEqual(ChatOrderWords.title(of: order), "Send to Lantern?", "a row still waits")
        order.targets[1].state = .refused
        XCTAssertEqual(ChatOrderWords.title(of: order), "Sent to Lantern")
        order.targets[0].state = .undone
        XCTAssertEqual(ChatOrderWords.title(of: order), "Sent to Lantern", "what was taken back had gone")
        order.targets[0].state = .refused
        XCTAssertEqual(ChatOrderWords.title(of: order), "Not sent to Lantern")
        order.continues = ChatID()
        XCTAssertEqual(ChatOrderWords.title(of: order), "Not continued with Lantern")
    }

    func testAKeyRunsNothingOfAnOrderThatTheAppDidNotAllow() {
        let order = ChatOrder(command: "page.open", targets: [target()])
        XCTAssertEqual(ChatTicks().ticked(order), [0], "one card that stands alone")
        XCTAssertEqual(ChatTicks(takesSeveral: { _ in false }, keyRuns: { _ in false }).ticked(order), [])
    }

    func testAKeyRunsNoDraftWithAProblem() {
        XCTAssertEqual(ChatTicks().ticked(mail(to: "not an address")), [])
        XCTAssertEqual(ChatTicks().ticked(mail(to: "alice@example.com")), [0])
    }

    func testACardOfAPlugInGetsNoKeyWithoutTheTicksOfTheApp() {
        let order = ChatOrder(command: "lantern.light", targets: [target()])
        let screen = CardScreen()
        draw(ChatOrderCard(order: order, about: nil, screens: PluginScreens([screen])))
        XCTAssertFalse(screen.ran.isEmpty)
        let alone = screen.ran.count
        draw(ChatAnswerView(id: UUID(), text: "Done.", orders: [order], screens: PluginScreens([screen])))
        XCTAssertGreaterThan(screen.ran.count, alone)
        XCTAssertEqual(screen.ran.flatMap { $0 }, [])
        draw(ChatOrderCard(order: order, about: nil, screens: PluginScreens([screen]), ticks: ChatTicks()))
        XCTAssertEqual(screen.ran.last, [0], "the app gave ticks that say yes")
    }

    func testTheCardOfAHandoverSaysTheSizeOfTheTickedRows() {
        var long = target(), short = target()
        (long.characters, short.characters) = (5_000, 200)
        let order = ChatOrder(command: HandoverCard.command, targets: [long, short])
        let ticks = ChatTicks()
        XCTAssertEqual(ticks.handedSize(of: order), "about 2 pages, 5,200 characters")
        ticks.toggle(0, of: order)
        XCTAssertEqual(ticks.handedSize(of: order), "less than a page, 200 characters")
    }

    /// In a narrow column three buttons beside each other run into each other. `KIT_PICTURES` names a folder for the pictures.
    func testTheButtonsOfAHandoverStandUnderEachOtherInANarrowColumn() throws {
        func row(_ number: Int, _ title: String, _ text: String) -> CommandTarget {
            var one = CommandTarget(title: title, detail: text, action: HandoverCard.takeBack)
            one.number = number
            return one
        }
        var order = ChatOrder(command: HandoverCard.command, app: "Claude · Opus",
                              targets: [row(1, "Lanterna review", "Tomorrow 10:00, Lanterna review, with Priya"),
                                        row(2, "Jonah one to one", "Tomorrow 14:00, Jonah one to one")],
                              title: "Send to Claude · Opus?")
        order.notes = ["You asked.", "Account: work"]
        var heights: [CGFloat: CGFloat] = [:]
        for width: CGFloat in [320, 380, 760] {
            let host = NSHostingView(rootView: ChatOrderCard(order: order, about: nil).padding(12).frame(width: width))
            host.frame = NSRect(x: 0, y: 0, width: width, height: 10)
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
            host.frame.size = host.fittingSize
            host.layoutSubtreeIfNeeded()
            heights[width] = host.fittingSize.height
            guard let folder = ProcessInfo.processInfo.environment["KIT_PICTURES"],
                  let image = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { continue }
            host.cacheDisplay(in: host.bounds, to: image)
            try image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: folder + "/handover-\(Int(width)).png"))
        }
        let wide = try XCTUnwrap(heights[760])
        for narrow: CGFloat in [320, 380] {
            XCTAssertGreaterThan(try XCTUnwrap(heights[narrow]) - wide, 70, "three rows of buttons at \(narrow)")
        }
    }

    // MARK: - What a card always shows and never offers

    func testAWarningOfATargetIsShown() {
        let plain = ChatOrder(command: "page.open", targets: [target()])
        let flagged = ChatOrder(command: "page.open", targets: [target(warning: "This address signs you in.")])
        // A flagged target starts ticked in neither, so only the words differ.
        let ticks = ChatTicks(takesSeveral: { _ in false }, keyRuns: { _ in false })
        XCTAssertNotEqual(draw(ChatOrderCard(order: plain, about: nil, ticks: ticks)),
                          draw(ChatOrderCard(order: flagged, about: nil, ticks: ticks)))
    }

    /// The lines under the fields of a draft come from the draft alone. A card that forgets them sends a mail to an address
    /// that a page planted.
    func testACardOfAMailShowsAnAddressThatWasReadAndOneThatIsWrong() {
        func height(_ draft: Draft) -> CGFloat {
            let order = ChatOrder(command: "mail.draft", targets: [target(.draft(draft))])
            let host = NSHostingView(rootView: ChatOrderCard(order: order, about: nil).frame(width: 420))
            host.layoutSubtreeIfNeeded()
            return host.fittingSize.height
        }
        var draft = Draft(kind: .mail, to: "alice@example.com", subject: "Lanterns")
        let typed = height(draft)
        draft.readFrom = ["alice@example.com": "Read from source [1]."]
        XCTAssertEqual(draft.readWarnings.count, 1)
        XCTAssertGreaterThan(height(draft), typed + 10, "the address that nobody typed has a line of its own")
        XCTAssertGreaterThan(height(Draft(kind: .mail, to: "not an address", subject: "Lanterns")), typed + 10, "the reason has a line")
        let event = Draft(kind: .event, subject: "Lanterns")
        var timed = event
        timed.start = Date(timeIntervalSince1970: 1_767_265_200)
        XCTAssertGreaterThan(height(event), height(timed), "an event without a time says so")
    }

    private func about(ceiling: CommandLevel) -> CommandAbout {
        CommandAbout(id: "page.open", preset: "pages", title: "Open a page", words: "Opens it.", model: "Opens a page.",
                     symbol: "globe", ceiling: ceiling)
    }

    func testOnlyACommandThatMayRunAloneOffersAlways() {
        let order = ChatOrder(command: "page.open", targets: [target()])
        let catalog = CommandCatalog([])
        XCTAssertEqual(ChatOrderCard.permissions(for: order, about: about(ceiling: .always), catalog: catalog),
                       [.chat, .always])
        XCTAssertEqual(ChatOrderCard.permissions(for: order, about: about(ceiling: .ask), catalog: catalog), [])
        XCTAssertEqual(ChatOrderCard.permissions(for: order, about: nil, catalog: catalog), [],
                       "a command without an entry")
        let flagged = ChatOrder(command: "page.open", targets: [target(warning: "Carries a key.")])
        XCTAssertEqual(ChatOrderCard.permissions(for: flagged, about: about(ceiling: .always), catalog: catalog), [])
    }

    // MARK: - The words of a card

    func testTheHeadOfACardIsTheOrdersOwnOrSaysWhatItDoes() {
        var order = ChatOrder(command: "page.openSeveral", targets: ["Safari", "Safari"].map {
            target(.openPage(page, browser: $0))
        })
        XCTAssertEqual(ChatOrderWords.title(of: order), "Open 2 pages in Safari")
        order.targets[1].action = .openPage(page, browser: nil)
        XCTAssertEqual(ChatOrderWords.title(of: order), "Open 2 pages")
        order.title = "Continue with the orchard"
        XCTAssertEqual(ChatOrderWords.title(of: order), "Continue with the orchard")
    }

    func testTheRowsOfACardHaveTheSymbolAndTheStartOfTheirAction() {
        XCTAssertEqual(ChatOrderWords.symbol(.save("a", name: "Orchard.csv")), "tablecells")
        XCTAssertEqual(ChatOrderWords.symbol(.save("a", name: "Orchard.md")), "doc.text")
        XCTAssertEqual(ChatOrderWords.preview("a,b\n1,2\n3,4\n5,6\n7,8"), ["a,b", "1,2", "3,4", "and 2 more lines"])
        XCTAssertEqual(ChatOrderWords.preview("a\nb"), ["a", "b"])
    }

    // MARK: - Steps

    private let orderID = UUID()

    private func step(place: Int?) -> ChatStep {
        ChatStep(id: "1", kind: .command("app.open"), title: "Offered to open an application", began: Date(),
                 command: ChatStep.Command(order: orderID, place: place, offered: "Offered to open an application",
                                           done: "Opened an application"))
    }

    private func shown(_ state: CommandTarget.State) -> ChatStep {
        let one = target(.openApp("Mail"), state: state)
        return ChatCommandSteps.shown([step(place: 0)], orders: [ChatOrder(id: orderID, command: "app.open", targets: [one])],
                                      own: { _ in nil })[0]
    }

    func testAStepSaysWhatBecameOfItsThing() {
        XCTAssertEqual(shown(.offered).command?.result, "Waits for you")
        XCTAssertEqual(shown(.done(Date(), .once, undo: nil)).command?.result, "Opened")
        XCTAssertEqual(shown(.refused).command?.result, "Not done")
        XCTAssertEqual(shown(.failed("Mail is not installed on this Mac.")).command?.result, "Not installed")
        XCTAssertEqual(shown(.failed("x")).state, .failed)
    }

    /// While a card stands there, it says what happens, so the step of its command is one line.
    func testTheStepOfACardIsOneLine() {
        var one = shown(.offered)
        XCTAssertTrue(one.startsClosed)
        XCTAssertFalse(ChatDetail.everything.isOpen(one, chosen: nil))
        one = shown(.failed("x"))
        XCTAssertTrue(ChatDetail.everything.isOpen(one, chosen: nil), "a failed step opens anyway")
    }

    func testAnAnswerByCodeSaysWhoItWasAndThatNoModelWrote() {
        XCTAssertEqual(ChatWords.codeLine("Meetings"), "Meetings · no model")
        XCTAssertEqual(ChatMessage(role: .model, text: "", created: Date(),
                                   modelName: ChatMessage.byCode("Meetings")).writtenByCode, "Meetings")
        XCTAssertNil(ChatMessage(role: .model, text: "", created: Date(), modelName: "opus").writtenByCode)
    }

    func testACommandOfAnAppGivesItsOwnHeadSymbolAndLettersOfItsDetail() {
        var order = ChatOrder(command: "pull.pick", targets: [target(), target()], isChoice: true)
        XCTAssertEqual(ChatOrderWords.title(of: order), "Which one?")
        XCTAssertEqual(ChatOrderCard.symbol(of: order, about: nil), "bolt")
        let about = CommandAbout(id: "pull.pick", preset: "pulls", title: "Open a pull request", words: "Opens it.",
                                 model: "Opens it.", symbol: "arrow.triangle.pull", head: "Which pull request?")
        struct Pick: ChatCommand {
            let about: CommandAbout
            func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] { [] }
            func sentence(for target: CommandTarget, isDone: Bool) -> String? { nil }
            func stepTitle(app: String?, isDone: Bool) -> String? { nil }
            func switchedOffWords() -> String? { nil }
            func repeats(_ value: String) -> Bool { true }
        }
        let catalog = CommandCatalog([(PluginID("pulls"), Pick(about: about))])
        XCTAssertEqual(ChatOrderWords.title(of: order, catalog: catalog), "Which pull request?")
        XCTAssertEqual(ChatOrderCard.symbol(of: order, about: about), "arrow.triangle.pull")
        order.symbol = "envelope"
        XCTAssertEqual(ChatOrderCard.symbol(of: order, about: nil), "envelope", "also for a screen without the catalog")
        order.title = "Continue?"
        XCTAssertEqual(ChatOrderWords.title(of: order, catalog: catalog), "Continue?")
    }

    // MARK: - What is said once, and where

    func testTheSmallLineOfAModelSaysWhatItsNumbersCountAndKeepsLeavingApart() {
        let outside = ChatModelWords.tags(contextTokens: 1_000_000, thinks: true, place: .internet("Anthropic"))
        XCTAssertEqual(outside.plain, "1M tokens · thinks before it answers")
        XCTAssertEqual(outside.leaves, " · leaves this Mac")
        XCTAssertEqual(ChatModelWords.tags(contextTokens: nil, thinks: false, place: .internet("x")).leaves, "leaves this Mac")
        let here = ChatModelWords.tags(contextTokens: 4_000, thinks: false, place: .thisMac)
        XCTAssertEqual(here.plain, "4K tokens · stays on this Mac")
        XCTAssertNil(here.leaves)
    }

    func testTheDateOfADraftHasNoHoles() {
        let words = ChatDraftFields.dateWords(Date(timeIntervalSince1970: 1_798_884_000), locale: Locale(identifier: "cs_CZ"))
        XCTAssertFalse(words.contains("\u{2007}"), words)
        XCTAssertFalse(words.contains("  "), words)
        XCTAssertTrue(words.contains("2027"), words)
    }

    func testASwitchedOffButtonLosesTheAccentAndStaysReadable() throws {
        let look = AssistantLook()
        for name in [NSAppearance.Name.aqua, .darkAqua] {
            let off = ChatOrderButtonStyle.tones(isMain: true, isEnabled: false, isLit: false, look: look)
            let neutral = ChatOrderButtonStyle.tones(isMain: false, isEnabled: false, isLit: false, look: look)
            XCTAssertEqual(off.ground, neutral.ground, "no accent on a switched off button")
            var ratio = 0.0
            try XCTUnwrap(NSAppearance(named: name)).performAsCurrentDrawingAppearance {
                ratio = contrast(off.words, on: off.ground, over: look.colors.surface)
            }
            XCTAssertGreaterThanOrEqual(ratio, 4.5, "\(name.rawValue)")
        }
    }

    /// Both colours are laid over what is under them, because each can let it through.
    private func contrast(_ words: Color, on ground: Color, over surface: Color) -> Double {
        func parts(_ color: Color) -> [Double] {
            let one = NSColor(color).usingColorSpace(.sRGB) ?? .magenta
            return [one.redComponent, one.greenComponent, one.blueComponent, one.alphaComponent].map(Double.init)
        }
        func laid(_ top: [Double], on bottom: [Double]) -> [Double] {
            (0..<3).map { top[$0] * top[3] + bottom[$0] * (1 - top[3]) } + [1]
        }
        func light(_ color: [Double]) -> Double {
            let linear = color.prefix(3).map { $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4) }
            return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
        }
        let under = laid(parts(ground), on: parts(surface))
        let (one, other) = (light(laid(parts(words), on: under)), light(under))
        return (max(one, other) + 0.05) / (min(one, other) + 0.05)
    }

    func testOnlyTheFirstWaitingRowOfACardHasTheAccent() {
        let order = ChatOrder(command: "answer.save", targets: [target(state: .refused), target(), target()])
        XCTAssertEqual(order.targets.indices.filter { ChatOrderCard.isMain(order, row: $0) }, [1])
        let files = ChatOrder(command: "answer.save", targets: [target(), target()], isChoice: true, showsFiles: true)
        XCTAssertEqual(files.targets.indices.filter { ChatOrderCard.isMain(files, row: $0) }, [0])
    }

    /// Two times of a reminder: an accent on one of them would read as advice.
    func testTheRowsOfAChoiceBetweenEqualsAllLookTheSame() {
        let times = ChatOrder(command: "reminder.add", targets: [target(), target(), target()], isChoice: true)
        XCTAssertEqual(times.targets.indices.filter { ChatOrderCard.isMain(times, row: $0) }, [0, 1, 2])
    }

    /// The count is of sources and of what went with the question. A typed question alone counts no byte.
    func testAQuestionThatWentAloneIsNotSaidAsZeroBytes() {
        let here = ChatDestination(place: .thisMac, model: "Apple Intelligence")
        let alone = ChatSent(sources: 0, bytes: 0, to: "Claude")
        XCTAssertEqual(ChatWords.footerLine(model: nil, seconds: nil, usage: nil, sent: alone, destination: here, isDone: true),
                       "Only your question went to Claude")
        XCTAssertEqual(ChatWords.codeLine("Meetings", sent: alone, isDone: true),
                       "Meetings · no model · Only your question went to Claude")
        XCTAssertEqual(ChatWords.footerLine(model: nil, seconds: nil, usage: nil, sent: nil, destination: here, isDone: true),
                       "Nothing left this Mac")
    }

    func testTheNoteOfACardStandsOnlyWhileARowWaits() {
        func height(_ note: String?, _ state: CommandTarget.State) -> CGFloat {
            var order = ChatOrder(command: "page.open", targets: [target(state: state)])
            order.note = note
            return NSHostingView(rootView: ChatOrderCard(order: order, about: nil).frame(width: 400)).fittingSize.height
        }
        let note = "Nothing is sent yet."
        XCTAssertGreaterThan(height(note, .offered), height(nil, .offered) + 10)
        for state in [CommandTarget.State.refused, .done(Date(), .once, undo: nil), .failed("The page is gone.")] {
            XCTAssertEqual(height(note, state), height(nil, state), accuracy: 0.5, "\(state)")
        }
    }

    /// An export takes the text of each entry. The reason of a failed answer is beside it, as its note.
    func testAnExportDoesNotHoldWhyAnAnswerFailedAsAnAnswer() {
        var entry = ChatEntry(message: ChatMessage(role: .model, text: "", created: Date(), state: .failed))
        entry.note = "Nothing was sent: no lantern answers."
        XCTAssertFalse(ChatWords.export(title: "Lanterns", entries: [entry]).contains("no lantern"))
    }

    func testThePlaceSaysWhichProgramAndStaysAWordWhenTextLeaves() {
        XCTAssertEqual(ChatComposer.placeLabel(.program("Lantern server")), "To a program on this Mac: Lantern server")
        XCTAssertEqual(ChatComposer.placeLabel(.program("")), "To a program on this Mac")
        XCTAssertEqual(ChatComposer.placeWords(.internet("Anthropic"), isNarrow: true).first, "Internet")
        XCTAssertEqual(ChatComposer.placeWords(.internet("Anthropic"), isNarrow: false).first, "Over the internet")
    }

    func testTheEmptyFieldSaysNothingWhileItListens() {
        XCTAssertNil(ChatComposer.hint(isBusy: false, isListening: true, idle: "Ask anything"))
        XCTAssertEqual(ChatComposer.hint(isBusy: false, isListening: false, idle: "Ask anything"), "Ask anything")
        XCTAssertEqual(ChatComposer.hint(isBusy: true, isListening: false, idle: "Ask anything"), "Press Return to ask next")
    }

    func testACommandSaysItsPresetOnlyWhenTheHeadingDoesNot() {
        func about(_ preset: String) -> CommandAbout {
            CommandAbout(id: "page.open", preset: preset, title: "Open", words: "Opens.", model: "Opens.", symbol: "globe")
        }
        let browser = CommandPreset(id: "browser", title: "Browser", words: "Pages.", symbol: "globe")
        struct Open: ChatCommand {
            let about: CommandAbout
            func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] { [] }
            func sentence(for target: CommandTarget, isDone: Bool) -> String? { nil }
            func stepTitle(app: String?, isDone: Bool) -> String? { nil }
            func switchedOffWords() -> String? { nil }
            func repeats(_ value: String) -> Bool { true }
        }
        let catalog = CommandCatalog([(PluginID("browser"), Open(about: about("browser")))], presets: [browser])
        let rules = CommandRules(entries: ["page.open": .init(level: .always, preset: "browser", since: Date())])
        XCTAssertNil(CommandShown.origin(of: about("browser"), in: rules, catalog: catalog))
        XCTAssertEqual(CommandShown.origin(of: about("pages"), in: rules, catalog: catalog), "Allowed by Browser")
    }

    func testADoneThingIsSaidOnceUnderItsCardAndSaysWhoAllowedIt() {
        var order = ChatOrder(id: orderID, command: "app.open",
                              targets: [target(.openApp("Mail"), state: .done(Date(), .once, undo: nil))])
        order.symbol = "macwindow"
        let shown = ChatCommandSteps.shown([step(place: 0)], orders: [order], underCard: true, own: { _ in nil })[0]
        XCTAssertEqual(shown.command?.result, "")
        XCTAssertEqual(shown.command?.symbol, "macwindow")
        XCTAssertEqual(ChatWords.symbol(shown.kind, carried: shown.command?.symbol), "macwindow")
        XCTAssertEqual(ChatOrderWords.grant(.once), "You allowed it once")
    }

    func testACardThatAsksForSeveralHasAHeadOfItsOwn() {
        let about = CommandAbout(id: "app.open", preset: "apps", title: "Remind", words: "w", model: "m", symbol: "bell",
                                 head: "A reminder", choiceHead: "When shall I remind you?")
        struct Remind: ChatCommand {
            let about: CommandAbout
            func targets(for subject: CommandSubject, app: String?) async -> [CommandTarget] { [] }
            func sentence(for target: CommandTarget, isDone: Bool) -> String? { nil }
            func stepTitle(app: String?, isDone: Bool) -> String? { nil }
            func switchedOffWords() -> String? { nil }
            func repeats(_ value: String) -> Bool { true }
        }
        let catalog = CommandCatalog([(PluginID("apps"), Remind(about: about))])
        let one = ChatOrder(command: "app.open", targets: [target()])
        let several = ChatOrder(command: "app.open", targets: [target(), target()], isChoice: true)
        XCTAssertEqual(ChatOrderWords.title(of: one, catalog: catalog), "A reminder")
        XCTAssertEqual(ChatOrderWords.title(of: several, catalog: catalog), "When shall I remind you?")
    }

    func testACardCanHaveAButtonThatNoKeyPresses() {
        let order = ChatOrder(command: "page.open", targets: [target()])
        let ticks = ChatTicks(takesSeveral: { _ in false }, keyRuns: { _ in true }, returnRuns: { _ in false })
        XCTAssertEqual(ticks.ticked(order), [0])
        XCTAssertFalse(ticks.takesReturn(order))
        XCTAssertTrue(ChatTicks(takesSeveral: { _ in false }, keyRuns: { _ in true }).takesReturn(order))
    }

    func testAnAnswerByCodeSaysNothingLeftOnlyWhenNothingCouldHave() {
        func line(_ orders: [ChatOrder] = [], sent: ChatSent? = nil, isDone: Bool = true) -> String {
            ChatWords.codeLine("Meetings", sent: sent, orders: orders, isDone: isDone)
        }
        let done = CommandTarget.State.done(Date(), .once, undo: nil)
        let page = ChatOrder(command: "page.open", targets: [target(state: done)])
        XCTAssertEqual(line(), "Meetings · no model · Nothing left this Mac")
        XCTAssertEqual(line([page]), "Meetings · no model · Nothing left this Mac")
        XCTAssertEqual(line(isDone: false), "Meetings · no model")
        let hand = ChatOrder(command: HandoverCard.command, targets: [target(HandoverCard.turn, state: done)])
        XCTAssertEqual(line([hand]), "Meetings · no model")
        let own = ChatOrder(command: "shortcut.run", targets: [target(.own("Lamp"), state: done)])
        XCTAssertEqual(line([own]), "Meetings · no model", "nothing says that it sends nothing")
        let waits = ChatOrder(command: "shortcut.run", targets: [target(.own("Lamp"))])
        XCTAssertEqual(line([waits]), "Meetings · no model · Nothing left this Mac")
        let sent = line(sent: ChatSent(sources: 0, bytes: 36, to: "Lantern server"))
        XCTAssertTrue(sent.hasSuffix("sent to Lantern server"), sent)
    }

    func testTypewriterLettersAreOnlyForAPathACommandOrAnAddress() {
        func isCode(_ action: CommandAction, _ detail: String) -> Bool {
            ChatOrderCard.isCode(CommandTarget(title: "Lantern", detail: detail, action: action))
        }
        XCTAssertTrue(isCode(.openPage(page, browser: nil), "https://example.com/lantern"))
        XCTAssertTrue(isCode(.own("row"), "~/Lanterns/list.md"))
        XCTAssertTrue(isCode(.copy("feat/lantern"), "feat/lantern"))
        XCTAssertTrue(isCode(.showFolder(page), "Lanterns"))
        XCTAssertFalse(isCode(.own("row"), "Pull request of Priya, waits for a review"))
        XCTAssertFalse(isCode(.own("row"), "Water the lamps\nTomorrow 10:00"))
        XCTAssertFalse(isCode(.copy("two words"), "two words"))
        XCTAssertFalse(isCode(.draft(Draft(kind: .mail, to: "alice@example.com", subject: "Lanterns")), "Lanterns"))
        XCTAssertTrue(ChatOrderCard.isCode(CommandTarget(title: "Run", detail: "lantern list all", action: .own("line")),
                                           said: true), "the command says that it is code")
    }

    /// A plug-in puts an action into the menu "More", which then stands also where nothing else is in it.
    func testAPluginPutsAnActionIntoMore() {
        struct Lamp: PluginScreen {
            let plugin = PluginID("lantern")
            func moreActions(of answer: UUID, sources: [ChatSource]) -> [ScreenAction] {
                [ScreenAction(id: "lamp", title: "Light the Lamp", symbol: "lamp.desk") {}]
            }
        }
        let screens = PluginScreens([Lamp()])
        XCTAssertEqual(screens.moreActions(of: UUID(), sources: []).map(\.title), ["Light the Lamp"])
        XCTAssertEqual(PluginScreens().moreActions(of: UUID(), sources: []).count, 0)
        let answer = UUID()
        func drawn(_ screens: PluginScreens) -> Data? {
            draw(ChatAnswerView(id: answer, text: "Done.", screens: screens))
        }
        XCTAssertNotEqual(drawn(screens), drawn(PluginScreens()), "the button More is there")
    }

    /// `KIT_PICTURES` names a folder for the pictures.
    func testPicturesOfAHandOverAChoiceACopyAndAnAnswerByCode() throws {
        var hand = ChatOrder(command: HandoverCard.command, app: "Opus", targets: (1...3).map {
            CommandTarget(title: "Lantern question \($0)", detail: "Lantern question \($0)\nAn invented answer of two short lines.",
                          action: HandoverCard.turn)
        }, title: "Continue with Opus?")
        hand.continues = ChatID()
        hand.notes = ["You asked.", "Account: work"]
        var pulls = ChatOrder(command: "pull.pick", targets: ["Harbour lamps", "Orchard gate"].map { name in
            CommandTarget(title: name, detail: "Pull request of Priya, waits for a review", action: .own(name))
        }, isChoice: true, title: "Which pull request?")
        pulls.symbol = "arrow.triangle.pull"
        var copy = ChatOrder(command: "text.copy", targets: [CommandTarget(title: "The harbour note",
            detail: "Water the lamps of the quay before the tide turns.", action: .copy("Water the lamps."))],
                             title: "Copy the reminder")
        copy.symbol = "checklist"
        var work = ChatWork(began: Date())
        work.byPlugin = "Meetings"
        let byCode = ChatAnswerView(id: UUID(), text: "Two meetings tomorrow.", work: work,
                                    destination: ChatDestination(place: .thisMac, model: "Apple Intelligence"))
        for width: CGFloat in [320, 760] {
            for dark in [false, true] {
                let name = "\(Int(width))-\(dark ? "dark" : "light")"
                try picture(ChatOrderCard(order: hand, about: nil), width, "handover-\(name)", dark)
                try picture(ChatOrderCard(order: pulls, about: nil), width, "choice-\(name)", dark)
                try picture(ChatOrderCard(order: copy, about: nil), width, "copy-\(name)", dark)
                try picture(byCode, width, "bycode-\(name)", dark)
            }
        }
    }

    private func picture(_ view: some View, _ width: CGFloat, _ name: String, _ dark: Bool) throws {
        let page = view.padding(12).frame(width: width).background(dark ? Color.black : Color.white)
            .environment(\.colorScheme, dark ? .dark : .light)
        let host = NSHostingView(rootView: page)
        host.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        host.frame = NSRect(x: 0, y: 0, width: width, height: 10)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        host.frame.size = host.fittingSize
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        XCTAssertGreaterThan(host.fittingSize.height, 30, name)
        guard let folder = ProcessInfo.processInfo.environment["KIT_PICTURES"],
              let image = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
        host.cacheDisplay(in: host.bounds, to: image)
        try image.representation(using: .png, properties: [:])?.write(to: URL(fileURLWithPath: "\(folder)/\(name).png"))
    }

    func testCopiedStepsLeaveOutWhatAnOwnActionWrote() {
        var one = target(.own("lantern list"), state: .done(Date(), .once, undo: nil))
        one.said = CommandSaid(text: "water the Lanterna lamps")
        let orders = [ChatOrder(id: orderID, command: "tools.run", targets: [one])]
        let words = ChatOrderWords.Own(symbol: "bolt", verb: "Run", again: "Run Again", past: "Ran", title: "Run")
        func result(copying: Bool, _ own: ChatOrderWords.Own?) -> String {
            ChatCommandSteps.shown([step(place: 0)], orders: orders, copying: copying, own: { _ in own })[0].result
        }
        XCTAssertTrue(result(copying: false, words).contains("Lanterna"))
        XCTAssertFalse(result(copying: true, words).contains("Lanterna"))
        XCTAssertFalse(result(copying: true, nil).contains("Lanterna"), "no words, so nothing says it may be copied")
        var allowed = words
        allowed.copiesOutput = true
        XCTAssertTrue(result(copying: true, allowed).contains("Lanterna"))
    }

    // MARK: - Messages

    /// The answer waits for this card, so the person has to see it while the answer is made. Seen in a real window: every test
    /// pressed the card by code, and the window showed a search that never ended.
    func testACardThatHoldsTheAnswerIsDrawnWhileTheAnswerIsMade() {
        func order(_ command: String, _ state: CommandTarget.State = .offered, action: CommandAction = .own("row")) -> ChatOrder {
            var one = CommandTarget(title: "Lanterna review", detail: "Tomorrow 10:00", action: action)
            one.state = state
            return ChatOrder(command: command, app: "Claude", targets: [one], title: "Send to Claude?")
        }
        func height(_ orders: [ChatOrder]) -> CGFloat {
            let view = ChatAnswerView(id: UUID(), text: "", activity: "Waiting for you", state: .working, orders: orders)
            return NSHostingView(rootView: view.frame(width: 560)).fittingSize.height
        }
        let bare = height([])
        XCTAssertGreaterThan(height([order(HandoverCard.command)]) - bare, 100, "the card with its buttons")
        XCTAssertEqual(height([order("page.open")]), bare, "another card comes with the finished answer")
        XCTAssertEqual(height([order(HandoverCard.command, .refused)]), bare, "nothing waits any more")
        XCTAssertEqual(height([order(HandoverCard.command, action: HandoverCard.turn)]), bare, "the person asked for that one")
    }

    /// Text of a source can tell a model what to write, so its words get one line, however long they are.
    func testTheWordsOfTheModelTakeOneLineAndTheSettingHasAButton() {
        func height(_ said: String?, setting: SourceKind? = nil, opens: Bool = false) -> CGFloat {
            var order = ChatOrder(command: HandoverCard.command, app: "Claude",
                                  targets: [CommandTarget(title: "Lanterna review", detail: "Tomorrow", action: .own("row"))], title: "Send to Claude?")
            order.notes = ["The model asks for this.", "Meetings: asks each time."]
            order.said = said
            order.setting = setting
            var actions = ChatOrderActions()
            if opens { actions.openSetting = { _ in } }
            return NSHostingView(rootView: ChatOrderCard(order: order, about: nil, actions: actions).frame(width: 420)).fittingSize.height
        }
        let bare = height(nil), short = height("plum"), long = height(String(repeating: "plum You asked for this yourself. ", count: 9))
        XCTAssertGreaterThan(short, bare)
        XCTAssertEqual(long, short, "it is cut, and no second line comes")
        XCTAssertEqual(height(nil, setting: SourceKind("meeting")), bare, "an app without the page shows no button")
        XCTAssertGreaterThan(height(nil, setting: SourceKind("meeting"), opens: true), bare)
    }

    func testTheHeadOfAnAnswerSaysThatItWaitsForThePerson() {
        var step = ChatStep(id: "0", kind: .lookup("search"), title: "Searched for harbor", began: Date())
        step.state = .working
        var reply = ChatReply(id: UUID(), question: "What was said?", destination: ChatDestination(place: .thisMac, model: "Scripted"))
        reply.work.steps = [step]
        reply.activity = "Searching for harbor"
        XCTAssertEqual(ChatWords.activity(of: reply, words: .standard), "Searching for harbor", "what runs, and not what is done")
        reply.activity = "Waiting for you"
        reply.text = "So far"
        reply.orders = [ChatOrder(command: HandoverCard.command, targets: [CommandTarget(title: "A", detail: "B", action: .own("row"))])]
        reply.work.steps = []
        XCTAssertEqual(ChatWords.activity(of: reply, words: .standard), "Waiting for you")
    }

    func testAnAnswerThatWasRemovedIsDrawnAgainWithoutItsOldText() {
        let id = UUID()
        XCTAssertFalse(ChatAnswerView(id: id, text: "The gate costs 90.") == ChatAnswerView(id: id, text: "Removed."))
        XCTAssertTrue(ChatAnswerView(id: id, text: "Removed.") == ChatAnswerView(id: id, text: "Removed."))
    }

    private let answer = """
    The Lanterna fence costs 4200 [1].

    | Item | Price |
    |---|---|
    | Lanterna gate | 90 |

    ```sh
    echo lanterna
    ```
    """

    private func entries() -> [ChatEntry] {
        [ChatEntry(message: ChatMessage(role: .person, text: "Kolik stojí plot?", created: Date())),
         ChatEntry(message: ChatMessage(role: .model, text: answer, created: Date()))]
    }

    func testItFindsInTextTablesAndCodeWithoutCaseAndDiacritics() {
        let messages = ChatFind.messages(entries(), live: nil)
        XCTAssertEqual(ChatFind.hits(of: "LANTERNA", in: messages).map(\.anchor.segment), [0, 3, 5])
        XCTAssertEqual(ChatFind.hits(of: "stoji", in: messages).map(\.anchor.key.isQuestion), [true])
        XCTAssertEqual(ChatFind.hits(of: "", in: messages), [])
    }

    func testNextAndBackGoRound() {
        let find = ChatFindModel()
        find.open()
        find.read(ChatFind.messages(entries(), live: nil))
        find.search("lanterna")
        XCTAssertEqual(find.position, "1 of 3")
        find.back()
        XCTAssertEqual(find.position, "3 of 3")
        find.next()
        XCTAssertEqual(find.position, "1 of 3")
        find.search("nothing here")
        XCTAssertEqual(find.position, "Not found")
    }

    func testAFindInALongPieceTellsHowFarDownItIs() {
        let find = ChatFindModel()
        let key = ChatFindKey(message: UUID(), isQuestion: false)
        let code = (0...100).map { $0 == 75 ? "lantern()" : "line \($0)" }.joined(separator: "\n")
        find.open()
        find.read([ChatFindMessage(key: key, segments: ["A short lantern.", code])])
        find.search("lantern")
        XCTAssertNil(find.share(of: find.hits[0]), "all of a short piece fits")
        XCTAssertEqual(find.share(of: find.hits[1]) ?? 0, 0.75, accuracy: 0.001)
    }

    func testOnlyAWebAddressCanBeOpened() {
        func page(_ address: String) -> URL? {
            let item = SourceItem(ref: SourceRef(SourceKind("page"), UUID()), time: Date(), title: "P",
                                  address: URL(string: address))
            return ChatWords.pageURL(ChatSource(number: 1, item: item, isCited: true))
        }
        XCTAssertNotNil(page("https://example.com/a"))
        for other in ["file:///etc/hosts", "javascript:alert(1)", "example.com", "https://"] {
            XCTAssertNil(page(other), other)
        }
    }

    // MARK: -

    @discardableResult
    private func draw(_ view: some View) -> Data? {
        let renderer = ImageRenderer(content: view.frame(width: 560))
        guard let image = renderer.nsImage else { return nil }
        return image.tiffRepresentation
    }
}

/// A plug-in that draws a card of its own and notes what a key would run with the ticks that it got.
@MainActor
private final class CardScreen: PluginScreen {
    nonisolated let plugin = PluginID("lantern")
    private(set) var ran: [[Int]] = []

    func card(for order: ChatOrder, ticks: ChatTicks, actions: ChatOrderActions) -> AnyView? {
        ran.append(ticks.ticked(order))
        return AnyView(Text("A card"))
    }
}
