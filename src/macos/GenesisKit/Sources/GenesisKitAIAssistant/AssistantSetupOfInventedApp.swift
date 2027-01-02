// An invented app with neutral values, for the tests and the catalog of this package. A real app writes every value
// itself: what one of these says is no advice.

import Foundation
import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import SwiftUI

/// A microphone that is never there.
private final class NoMicrophone: DictationListening {
    func allowed() async -> Bool { false }
    func start() async throws -> AsyncStream<[DictationReading]> { AsyncStream { $0.finish() } }
    func stop() async {}
    func cancel() {}
}

extension AssistantSetup {
    package static func inventedApp(talker: any ChatTalking, store: any ChatStoring,
                                    catalog: CommandCatalog = CommandCatalog([])) -> AssistantSetup {
        AssistantSetup(
            talker: talker, store: store, keys: AssistantKeys(prefix: "invented."), catalog: catalog,
            dictation: ChatDictation(listener: NoMicrophone()),
            pictureText: { _ in "" },
            isToRemember: { _ in false },
            // A card of a draft has more to read, so no key runs it.
            ticks: { _ in
                ChatTicks(takesSeveral: { _ in true }, keyRuns: { order in
                    !order.targets.contains { if case .draft = $0.action { true } else { false } }
                })
            },
            actionWords: { _ in nil }, lineText: { _ in nil }, lineAction: { _ in nil },
            screens: { _, _ in PluginScreens() },
            mentionRows: { _, _, _ in [] }, dateRows: { _, _ in [] }, datePanel: { _ in AnyView(EmptyView()) })
    }
}
