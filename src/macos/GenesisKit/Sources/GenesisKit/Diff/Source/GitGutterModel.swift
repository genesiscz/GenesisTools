//
//  GitGutterModel.swift
//  GenesisKit
//
//  The hunks of the file on screen against HEAD, for the gutter: HEAD's copy is read when the file opens and again
//  when its repository changes (a commit, a checkout), the hunks a beat after the text stops changing. A file
//  outside a repository, or not in HEAD yet, has none.
//

import Combine
import Foundation

@MainActor
public final class GitGutterModel: ObservableObject {
    @Published public private(set) var hunks: [GitHunk] = []
    /// Lines of the text inside a hunk that was too large to compare line by line (`GitHunks.Comparison`): the
    /// gutter shows such a hunk as one change, and the window says so. 0 while every hunk is exact.
    @Published public private(set) var coarseLines = 0
    private var url: URL?
    private var text = ""
    private var head: String?
    /// A commit or a checkout changes HEAD's copy; a stage does not.
    private lazy var follower = GitRepoFollower(skipFirst: true) { [weak self] in self?.repositoryChanged() }
    /// The commit HEAD named when HEAD's copy was last read: a repository change that left HEAD there reads nothing.
    private var readAtHead: String?
    private var pending: DispatchWorkItem?
    /// One per kind of load, so a text change never drops a HEAD read in flight, nor the reverse.
    private var headTicket = 0
    private var hunkTicket = 0
    var computeHunks: @Sendable (String, String) -> GitHunks.Comparison = { GitHunks.compare(old: $0, new: $1) }
    /// The commit HEAD names for the file's repository, from its shared status (a test names one).
    var headOf: @MainActor (URL) -> String? = { GitRepos.shared.model(for: $0.deletingLastPathComponent())?.status?.head }

    public init() {}

    /// Follows `url` with its current `text` (nil url: nothing).
    public func follow(_ url: URL?, text: String) {
        self.text = text
        guard url != self.url else {
            schedule()
            return
        }
        headTicket += 1
        hunkTicket += 1
        pending?.cancel()
        self.url = url
        head = nil
        readAtHead = nil
        hunks = []
        if coarseLines != 0 { coarseLines = 0 }
        follower.follow(url)
        if url != nil { loadHead() }
    }

    /// The text changed (typing, a reload): the hunks follow a beat later.
    public func textChanged(_ text: String) {
        guard text != self.text else { return }
        self.text = text
        schedule()
    }

    func repositoryChanged() {
        guard let readAtHead, readAtHead == currentHead() else { return loadHead() }
    }

    /// The commit HEAD names in the shared status of the file's repository.
    private func currentHead() -> String? {
        guard let url else { return nil }
        return headOf(url)
    }

    private func loadHead() {
        guard let url else { return }
        headTicket += 1
        let ticket = headTicket
        let provider = GenesisKitGT.provider
        let at = currentHead()
        DispatchQueue.global(qos: .utility).async {
            let read = Result { try provider.contents(of: url, at: .head) }
            DispatchQueue.main.async { [weak self] in
                guard let self, self.headTicket == ticket, self.url == url else { return }
                switch read {
                case .success(let head):
                    // nil: the file is not in HEAD, which is an answer too.
                    self.readAtHead = at
                    self.head = head
                case .failure:
                    // A failed read is no answer: the gutter keeps HEAD's last copy, and the next repository change
                    // (a save, a stage, a retry) reads again even while HEAD stays where it is.
                    self.readAtHead = nil
                }
                self.compute()
            }
        }
    }

    private func schedule() {
        hunkTicket += 1
        pending?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.compute() }
        pending = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }

    private func compute() {
        hunkTicket += 1
        guard let head else {
            if !hunks.isEmpty { hunks = [] }
            if coarseLines != 0 { coarseLines = 0 }
            return
        }
        let text = self.text
        let url = self.url
        let computeHunks = self.computeHunks
        let ticket = hunkTicket
        DispatchQueue.global(qos: .userInitiated).async {
            let compared = computeHunks(head, text)
            DispatchQueue.main.async { [weak self] in
                guard let self, self.hunkTicket == ticket, self.url == url, self.text == text,
                      self.head == head else { return }
                if self.hunks != compared.hunks { self.hunks = compared.hunks }
                if self.coarseLines != compared.coarseLines { self.coarseLines = compared.coarseLines }
            }
        }
    }
}
