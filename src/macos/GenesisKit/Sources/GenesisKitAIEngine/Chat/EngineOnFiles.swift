// Copied from Rewinder/apps/timetravel-app/TimeTravel/Packages/RecallKit/Sources/AnswerKit/Commands/CommandOnFiles.swift at 2027-01-02T03:39:29+01:00 at commit hash b6bb847e99a7274de739e5ecc16d0b7323b0b123
import Foundation
import GenesisKitAIBorder

extension ChatEngine {
    /// The files of a question that have a place on this Mac.
    public static func files(of attachments: [ChatAttachment]) -> [(url: URL, name: String)] {
        attachments.compactMap {
            if case .file(let file) = $0, let url = file.url { (url, file.name) } else { nil }
        }
    }

    /// A request about a file that the person gave: code has the file, so nothing is searched for.
    public func commandOnFiles(_ intent: CommandWords, _ doing: Doing) async -> String? {
        let files = Self.files(of: doing.asking.attachments)
        guard let desk = commands, !files.isEmpty, let id = intent.onFiles(files.map(\.name)),
              let command = desk.catalog.command(id) as? any PlainCommand else { return nil }
        let named = files.filter { intent.names($0.name) }
        let meant = intent.isAll || named.isEmpty ? files : named
        let targets = meant.compactMap { command.target(for: .givenFile($0.url, name: $0.name), app: intent.app) }
        guard !targets.isEmpty else { return nil }
        let about = command.about
        guard desk.rules().level(of: about) != .off else { return switchedOff(about, desk.rules()) }
        let order = await offer(about, app: intent.app, targets: targets, isChoice: targets.count > 1 && !intent.isAll,
                                byPerson: true, doing)
        return sentence(command, order)
    }
}