// Copied from Rewinder/apps/timetravel-app/TimeTravel/TimeTravel/Ask/Attach/AssistantChat+Attach.swift at 2027-01-02T03:27:14+01:00 at commit hash af6c73dd48881611d4ebba8326acf015ec7c7246
//
//  AssistantChat+Attach.swift
//
//  Files that go into the next question, and the one question that is ready for them.
//

import CoreGraphics
import GenesisKitAIAssistantComponents
import GenesisKitAIBorder
import Foundation

extension AssistantChat {
    /// The files that wait above the field.
    public var fileChips: [ChatChip] {
        chips.filter { if case .file = $0.attachment { true } else { false } }
    }

    /// Dropped, pasted or picked. Each that cannot be read says why under the chips.
    /// With `keepingUnread` a file of which no text can be read is taken all the same, so that it can still be opened.
    @discardableResult
    public func addFiles(_ urls: [URL], keepingUnread: Bool = false) -> Task<Void, Never> {
        let picture = desk.setup.pictureText
        let urls = urls.filter(\.isFileURL)
        return add(urls.map { url in { try await AttachReader.read(url, picture: picture) } },
                   unread: keepingUnread ? urls.map {
                       AttachedFile(name: $0.lastPathComponent.precomposedStringWithCanonicalMapping, text: "", url: $0)
                   } : [])
    }

    /// A picture that was copied and is no file, such as a part of the screen. Only its text goes along.
    @discardableResult
    public func addPicture(_ image: CGImage) -> Task<Void, Never> {
        let picture = desk.setup.pictureText
        return add([{ try await AttachReader.read(image, picture: picture) }])
    }

    private func add(_ files: [@Sendable () async throws -> AttachedFile],
                     unread: [AttachedFile] = []) -> Task<Void, Never> {
        let room = max(AttachReader.most - fileChips.count - readingFiles, 0)
        attachNote = files.count > room ? String(localized: "At most five files go with one question.") : nil
        let taken = files.prefix(room)
        readingFiles += taken.count
        focus()
        return Task { [weak self] in
            for (place, read) in taken.enumerated() {
                let result: Result<AttachedFile, AttachRefusal> = await Task.detached {
                    do {
                        return .success(try await read())
                    } catch let refusal as AttachRefusal {
                        return .failure(refusal)
                    } catch {
                        return .failure(AttachRefusal(String(localized: "The file could not be read.")))
                    }
                }.value
                guard let self else { return }
                readingFiles -= 1
                // The person went to another chat meanwhile.
                guard desk.open === self else { continue }
                switch result {
                case .success(let file):
                    attach(.file(file), label: ChatWords.fileChip(file))
                case .failure(let refusal):
                    attachNote = refusal.words
                    if unread.indices.contains(place) { attach(.file(unread[place]), label: unread[place].name) }
                }
            }
        }
    }
}
