import Foundation

/// A continuous change on the recorder service (a slider, a drag, a key repeat): one `gesture.begin` at its first
/// step, a `gesture.preview` per step with the ops from the mark, and one `gesture.commit` (one undo step) once it
/// rests for 0.6 s, another change starts, or the window undoes, saves or closes.
struct EditGesture {
    let key: String
    let id: String
    /// The edit when the gesture began: every preview's ops start from it.
    let mark: EditProject
    /// The mark with the window's own steps on it (`change`): the next step is built on it, not on the service's
    /// answer, so an agent's item or the service's order in that answer never becomes part of the drag's ops.
    var draft: EditProject?
    var ops: [EditOp] = []
    /// The previews sent; only the answer to the newest one is drawn.
    var sent = 0
    /// How far a key-repeated move has gone from the mark, in microseconds.
    var offsetUs: Int64 = 0
    var commit: DispatchWorkItem?
}

/// How the editor changes its edit. The recorder service owns every rule (EditorSession): the window sends ops and
/// draws what the service answers. While no service answers, the same ops run in `tools recorder apply` (the CLI
/// checks the revision too) and the file comes back through the watcher.
extension EditorModel {
    /// `runTools` with a short command's deadline unless the call passes a longer one.
    func runToolsCommand(_ argv: [String], timeout: TimeInterval = ToolsRunner.defaultTimeout,
                         done: @escaping @MainActor (Int32, String, String) -> Void) {
        let span = HubPerf.begin("recorder.tools.run", argv.prefix(2).joined(separator: " "), awaits: true)
        runTools(argv, timeout) { status, stdout, stderr in
            span.end()
            done(status, stdout, stderr)
        }
    }

    /// How long a continuous change rests before it becomes one undo step.
    static let gestureRest: TimeInterval = 0.6

    /// A change the window's controls make on a copy of the edit (a slider, a toggle, a drag of an item's place):
    /// drawn at once, sent as the ops that name it (EditOpDiff), and merged with the steps that follow within 0.6 s.
    func change(_ build: (inout EditProject) -> Void) {
        // The open gesture's draft is the base: the frame draws the service's answers, the ops name only this window's.
        var base = gesture?.draft ?? project
        var candidate = base
        build(&candidate)
        guard candidate != base else { return }
        var parts = Self.changedParts(base, candidate)
        var key = parts.joined(separator: ",")
        if let open = gesture, open.key != key {
            finishGesture()
            base = project
            candidate = base
            build(&candidate)
            guard candidate != base else { return }
            parts = Self.changedParts(base, candidate)
            key = parts.joined(separator: ",")
        }
        let mark = gesture?.mark ?? base
        guard let ops = EditOpDiff.ops(from: mark, to: candidate) else {
            HubPerf.log("recorder.editor: a change of \(key) has no op; it was not sent")
            show("This change cannot be sent to the edit.", error: true)
            return
        }
        step(key: key, ops: ops)
        gesture?.draft = candidate
        adopt(candidate, rebuild: Self.needsNewMovie(project, candidate), debounceAudio: parts == ["audio"])
    }

    /// A continuous change named by its ops (from the gesture's mark): a zoom dragged in time, a clip edge, the camera.
    /// The window draws each step when the service answers it.
    func continuous(_ key: String, _ ops: [EditOp]) {
        if gesture?.key != key { finishGesture() }
        step(key: key, ops: ops)
    }

    private func step(key: String, ops: [EditOp]) {
        if gesture == nil {
            HubMainBusy.measure("recorder.edit.change")
            let id = "g" + UUID().uuidString.prefix(8).lowercased()
            gesture = EditGesture(key: key, id: id, mark: project)
            if session.isOnline {
                session.gesture("gesture.begin", ["gesture": id]) { [weak self] result in
                    if case let .failure(error) = result { self?.show(EditorSession.reason(error), error: true) }
                }
            }
        }
        guard var open = gesture else { return }
        StepPace.step("recorder.edit.drag")
        open.ops = ops
        open.sent += 1
        open.commit?.cancel()
        let commit = DispatchWorkItem { [weak self] in self?.finishGesture() }
        open.commit = commit
        gesture = open
        edited = true
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.gestureRest, execute: commit)
        guard session.isOnline else { return }
        let sent = open.sent
        let id = open.id
        session.gesture("gesture.preview", ["gesture": id, "ops": EditOp.objects(ops)]) { [weak self] result in
            guard let self, let current = self.gesture, current.id == id, current.sent == sent else { return }
            switch result {
            case let .success(answer):
                guard answer.superseded != true else { return }
                self.adopt(answer.project, rebuild: Self.needsNewMovie(self.project, answer.project),
                           debounceAudio: answer.project.clips == self.project.clips)
            case let .failure(error):
                self.show(EditorSession.reason(error), error: true)
            }
        }
    }

    /// Ends the open continuous change: its last ops become one change and one undo step.
    func finishGesture() {
        guard let open = gesture else { return }
        StepPace.end("recorder.edit.drag")
        gesture = nil
        open.commit?.cancel()
        edited = false
        // Another writer's undo or redo during the drag came before the drag's commit on the service: its history move
        // goes first, so it moves the step it took and not the drag's.
        let outside = outsideDuringGesture
        outsideDuringGesture = []
        for action in outside { moveHistory(for: action, from: open.mark) }
        if !outside.isEmpty { refreshUndoState() }
        guard !open.ops.isEmpty else {
            if session.isOnline { session.gesture("gesture.cancel", ["gesture": open.id]) { _ in } }
            drawOutsideAfterGesture(outside)
            return
        }
        savingGestures += 1
        if session.isOnline {
            // The step goes on the Edit menu's stack now: a ⌘Z right after the drag (its commit not answered yet)
            // must name and undo the drag, and the service takes the commit before that undo.
            record(before: open.mark)
            session.edit("gesture.commit", ["gesture": open.id]) { [weak self] result in
                guard let self else { return }
                switch result {
                case let .success(answer):
                    // Ops that changed nothing make no step on the service (an older service: the edit is the
                    // drag's start), so the step the drag put on the stack goes too, or the next ⌘Z would name
                    // "Changes" and take back the change before it.
                    if answer.changed == false || (answer.changed == nil && answer.project == open.mark),
                       let at = self.undoStack.lastIndex(of: .edit(open.mark)) {
                        self.undoStack.remove(at: at)
                        self.refreshUndoState()
                    }
                    self.adopt(answer.project, rebuild: Self.needsNewMovie(self.project, answer.project))
                    if answer.project != open.mark { self.onSaved?(Self.changeName(from: open.mark, to: answer.project).name) }
                case let .failure(error):
                    if let at = self.undoStack.lastIndex(of: .edit(open.mark)) { self.undoStack.remove(at: at) }
                    self.refreshUndoState()
                    self.show(EditorSession.reason(error), error: true)
                    // The service's edit, not the mark: an agent's change it holds stays drawn.
                    self.session.refetch { [weak self] next in
                        guard let self else { return }
                        self.adopt(next, rebuild: Self.needsNewMovie(self.project, next))
                    }
                }
                self.drawOutsideAfterGesture(outside)
                if case .success = result { self.gestureSaved(true) } else { self.gestureSaved(false) }
            }
        } else {
            applyOffline(open.ops, before: open.mark) { [weak self] result in
                if case let .failure(failure) = result {
                    self?.show(failure.reason, error: true)
                    self?.adopt(open.mark, rebuild: true)
                }
                if case .success = result { self?.gestureSaved(true) } else { self?.gestureSaved(false) }
            }
        }
    }

    /// Waits for both the open gesture and any earlier commit whose answer is still pending.
    func afterGesturesSaved(_ done: @escaping (Bool) -> Void) {
        finishGesture()
        if savingGestures == 0 { done(!gestureSaveFailed); gestureSaveFailed = false }
        else { gestureWaiters.append(done) }
    }

    private func gestureSaved(_ succeeded: Bool) {
        gestureSaveFailed = gestureSaveFailed || !succeeded
        savingGestures -= 1
        guard savingGestures == 0, !gestureWaiters.isEmpty else { return }
        let waiters = gestureWaiters
        gestureWaiters.removeAll()
        let succeeded = !gestureSaveFailed
        gestureSaveFailed = false
        for done in waiters { done(succeeded) }
    }

    /// One change named by its ops: one undo step. `then` gets the edit before and after, to select what was added.
    func edit(_ ops: [EditOp], then: ((_ before: EditProject, _ after: EditProject) -> Void)? = nil,
              failed: ((String) -> Void)? = nil) {
        finishGesture()
        HubMainBusy.measure("recorder.edit.apply")
        let before = project
        let refused = failed ?? { [weak self] reason in self?.show(reason, error: true) }
        if session.isOnline {
            session.edit("edit.apply", ["ops": EditOp.objects(ops)]) { [weak self] result in
                guard let self else { return }
                switch result {
                case let .success(answer):
                    self.took(answer.project, before: self.project)
                    then?(before, answer.project)
                case let .failure(error): refused(EditorSession.reason(error))
                }
            }
            return
        }
        applyOffline(ops, before: before) { [weak self] result in
            guard let self else { return }
            switch result {
            case .success: then?(before, self.project)
            case let .failure(failure): refused(failure.reason)
            }
        }
    }

    /// The window's own change, saved by the service (or the CLI): one undo step in the Edit menu's names.
    func took(_ next: EditProject, before: EditProject) {
        guard next != before || next != project else { return }
        record(before: before)
        adopt(next, rebuild: Self.needsNewMovie(project, next))
        onSaved?(Self.changeName(from: before, to: next).name)
    }

    /// One undo step in the Edit menu's names; the service (or the CLI's undo file) holds the step itself.
    func record(before: EditProject) {
        undoStack.append(.edit(before))
        if undoStack.count > 200 { undoStack.removeFirst() }
        redoStack.removeAll()
        historyGeneration += 1
        canUndo = true
        canRedo = false
    }

    /// Draws `next`: the zoom filter told, the movie made again when an input the renderer reads once changed
    /// (needsNewMovie; a sound slider's steps once it rests for 0.2 s), the paused frame drawn again otherwise.
    func adopt(_ next: EditProject, rebuild rebuildMovie: Bool, debounceAudio: Bool = false) {
        guard next != project else { return }
        project = next
        zoom.update(next)
        refreshUndoState()
        guard rebuildMovie else {
            refreshFrame()
            return
        }
        if debounceAudio {
            rebuildSoon?.cancel()
            let work = DispatchWorkItem { [weak self] in self?.rebuild() }
            rebuildSoon = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2, execute: work)
        } else {
            rebuild()
        }
    }

    // MARK: Undo

    /// An undo or redo in flight: its step left one list when it started (`beginMove`), and `counterpart` (the step
    /// that takes it back) went onto the other.
    struct HistoryMove {
        let undoing: Bool
        let step: UndoStep
        let counterpart: UndoStep
        /// Where `step` was in its list.
        let index: Int
        let generation: Int
    }

    /// Moves the last step of the undo (or redo) list to the other list now, before the slow part runs (the service's
    /// answer, the CLI, a movie made again), so a change made meanwhile lands above it and no answer pops a list it
    /// did not read (2026-11-05 review R1.1: a redo answered after an edit popped the emptied list and crashed).
    func beginMove(undoing: Bool, counterpart: UndoStep) -> HistoryMove? {
        guard let step = undoing ? undoStack.popLast() : redoStack.popLast() else { return nil }
        if undoing { redoStack.append(counterpart) } else { undoStack.append(counterpart) }
        refreshUndoState()
        return HistoryMove(undoing: undoing, step: step, counterpart: counterpart,
                           index: undoing ? undoStack.count : redoStack.count, generation: historyGeneration)
    }

    /// The undo or redo did not happen: its counterpart leaves the list it went onto, and the step goes back where it
    /// was; to the redo list only while no new step came since (one empties that list).
    func failMove(_ move: HistoryMove) {
        if move.undoing {
            if let at = redoStack.lastIndex(of: move.counterpart) { redoStack.remove(at: at) }
            undoStack.insert(move.step, at: min(move.index, undoStack.count))
        } else {
            if let at = undoStack.lastIndex(of: move.counterpart) { undoStack.remove(at: at) }
            if historyGeneration == move.generation { redoStack.insert(move.step, at: min(move.index, redoStack.count)) }
        }
        refreshUndoState()
    }

    func undo() {
        finishGesture()
        HubMainBusy.measure("recorder.history.undo")
        guard let step = undoStack.last else {
            undoEarlierStep()
            return
        }
        let change = name(of: step, undoing: true)
        if case .display = step {
            undoDisplaySwitch(step, change: change)
            return
        }
        if session.isOnline {
            guard let move = beginMove(undoing: true, counterpart: .edit(project)) else { return }
            session.edit("edit.undo", [:]) { [weak self] result in
                guard let self else { return }
                switch result {
                case let .success(answer):
                    self.adopt(answer.project, rebuild: Self.needsNewMovie(self.project, answer.project))
                    self.announce("Undid", change)
                case let .failure(error):
                    self.failMove(move)
                    self.show(EditorSession.reason(error), error: true)
                }
            }
            return
        }
        // Without the service each change is its own `tools` process: an undo started beside a running apply could
        // reach the file first.
        guard ownOpsRunning == 0 else {
            show("The last change is still saving; press ⌘Z again in a moment.", error: false)
            return
        }
        guard let move = beginMove(undoing: true, counterpart: .edit(project)) else { return }
        ownOpsRunning += 1
        runToolsCommand(["recorder", "undo", store.url.path]) { [weak self] status, _, stderr in
            guard let self else { return }
            defer { self.ownOpsRunning -= 1 }
            guard status == 0, let next = self.readOwnFile() else {
                self.failMove(move)
                self.show(stderr.split(separator: "\n").last.map(String.init) ?? "The undo failed (exit \(status)).", error: true)
                return
            }
            self.store.noteWritten(next.revision)
            // The CLI keeps no redo: nothing to redo until the service runs.
            if let at = self.redoStack.lastIndex(of: move.counterpart) { self.redoStack.remove(at: at) }
            self.refreshUndoState()
            self.adopt(next, rebuild: Self.needsNewMovie(self.project, next))
            self.announce("Undid", change)
        }
    }

    /// ⌘Z with none of this window's own steps left: a step the service kept from before the window opened. The step
    /// that redoes it goes onto the redo list at once, as `beginMove` does, and comes off again if the service refuses.
    private func undoEarlierStep() {
        guard earlierSteps > 0, session.isOnline else {
            show("Nothing to undo.", error: false)
            return
        }
        let counterpart = UndoStep.edit(project)
        earlierSteps -= 1
        redoStack.append(counterpart)
        refreshUndoState()
        session.edit("edit.undo", [:]) { [weak self] result in
            guard let self else { return }
            switch result {
            case let .success(answer):
                self.adopt(answer.project, rebuild: Self.needsNewMovie(self.project, answer.project))
                self.announce("Undid", (name: "an Earlier Change", tool: nil))
            case let .failure(error):
                if let at = self.redoStack.lastIndex(of: counterpart) { self.redoStack.remove(at: at) }
                self.earlierSteps += 1
                self.refreshUndoState()
                self.show(EditorSession.reason(error), error: true)
            }
        }
    }

    func redo() {
        HubMainBusy.measure("recorder.history.redo")
        finishGesture()
        guard let step = redoStack.last else { return }
        let change = name(of: step, undoing: false)
        if case .display = step {
            redoDisplaySwitch(step, change: change)
            return
        }
        guard session.isOnline else {
            show("Redo needs the recorder service (tools recorder serve); it is not running.", error: true)
            return
        }
        guard let move = beginMove(undoing: false, counterpart: .edit(project)) else { return }
        session.edit("edit.redo", [:]) { [weak self] result in
            guard let self else { return }
            switch result {
            case let .success(answer):
                self.adopt(answer.project, rebuild: Self.needsNewMovie(self.project, answer.project))
                self.announce("Redid", change)
            case let .failure(error):
                self.failMove(move)
                self.show(EditorSession.reason(error), error: true)
            }
        }
    }

    // MARK: Without the service

    /// The edit file as the CLI left it.
    func readOwnFile() -> EditProject? {
        let span = HubPerf.begin("recorder.edit.readFile")
        defer { span.end() }
        guard let data = try? Data(contentsOf: store.url) else { return nil }
        return try? EditProject.decode(data, at: store.url)
    }

    /// The ops through `tools recorder apply`, which checks the revision and keeps its own undo file.
    func applyOffline(_ ops: [EditOp], before: EditProject, done: @escaping @MainActor (Result<EditProject, ApplyFailure>) -> Void) {
        runOps(EditOp.json(ops)) { [weak self] result in
            guard let self else { return }
            switch result {
            case let .success(next):
                self.took(next, before: before)
                done(.success(next))
            case let .failure(failure): done(.failure(failure))
            }
        }
    }

    /// Edit ops (a JSON op or list) on the service, or through `tools recorder apply` while none answers; the saved
    /// edit is this window's own change. `done` gets how much shorter the edit got, or the reason it was refused.
    /// The answer is the call's id while the service makes the edit.
    @discardableResult
    func applyOps(_ ops: String, onProgress: ((LiveRecordingRPCClient.CallProgress) -> Void)? = nil,
                  done: @escaping @MainActor (Result<Int64, ApplyFailure>) -> Void) -> Int? {
        finishGesture()
        let before = durationUs
        guard let parsed = try? JSONSerialization.jsonObject(with: Data(ops.utf8)) else {
            done(.failure(ApplyFailure(reason: "the ops are not JSON")))
            return nil
        }
        let list = (parsed as? [Any]) ?? [parsed]
        if session.isOnline {
            return session.edit("edit.apply", ["ops": list], timeout: 15 * 60, onProgress: onProgress) { [weak self] result in
                guard let self else { return }
                switch result {
                case let .success(answer):
                    if let loudness = answer.loudness { self.measuredLufs = loudness.measuredLufs }
                    self.took(answer.project, before: self.project)
                    done(.success(before - self.durationUs))
                case let .failure(error): done(.failure(ApplyFailure(reason: EditorSession.reason(error))))
                }
            }
        }
        let start = project
        runOps(ops) { [weak self] result in
            guard let self else { return }
            switch result {
            case let .success(next):
                self.took(next, before: start)
                done(.success(before - self.durationUs))
            case let .failure(failure): done(.failure(failure))
            }
        }
        return nil
    }

    private func runOps(_ ops: String, done: @escaping @MainActor (Result<EditProject, ApplyFailure>) -> Void) {
        ownOpsRunning += 1
        let target = FileManager.default.fileExists(atPath: store.url.path) ? store.url.path : project.source.video
        runToolsCommand(["recorder", "apply", target, ops]) { [weak self] status, stdout, stderr in
            guard let self else { return }
            defer { self.ownOpsRunning -= 1 }
            guard status == 0 else {
                done(.failure(ApplyFailure(reason: stderr.split(separator: "\n").last.map(String.init) ?? "exit \(status)")))
                return
            }
            guard let next = self.readOwnFile() else {
                done(.failure(ApplyFailure(reason: "the edit file did not read after the change")))
                return
            }
            // `normalize` prints what it measured.
            let answer = stdout.split(separator: "\n").last.flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any] }
            if let measured = (answer?["loudness"] as? [String: Any])?["measuredLufs"] as? NSNumber { self.measuredLufs = measured.doubleValue }
            self.store.noteWritten(next.revision)
            done(.success(next))
        }
    }

    /// A REPL method of the recorder (`movie.<name>`) on the service, else the same work through `tools`; the edit it
    /// saved is this window's own change (no outside-edit banner). `done` gets the method's answer, or the reason.
    func movie(_ name: String, _ params: [String: Any] = [:], recording: String? = nil, argv: [String], timeout: TimeInterval = 10 * 60,
               done: @escaping @MainActor (Result<Any?, ApplyFailure>, _ stdout: String) -> Void) {
        finishGesture()
        ownOpsRunning += 1
        let target = recording ?? store.url.path
        if session.isOnline, session.offers("movie.\(name)") {
            session.call("movie.\(name)", params.merging(["recording": target, "holder": session.holder]) { $1 }, timeout: timeout) { [weak self] result in
                guard let self else { return }
                defer { self.ownOpsRunning -= 1 }
                // The method changed the edit through the service, and a failed one maybe a part of it: the window takes it
                // here, because the news of a change with its own holder is no news.
                self.session.refetch { [weak self] next in
                    guard let self, next != self.project else { return }
                    self.took(next, before: self.project)
                }
                switch result {
                case let .success(value):
                    done(.success(value), "")
                case let .failure(error): done(.failure(ApplyFailure(reason: EditorSession.reason(error))), "")
                }
            }
            return
        }
        runToolsCommand(argv) { [weak self] status, stdout, stderr in
            guard let self else { return }
            defer { self.ownOpsRunning -= 1 }
            guard status == 0 else {
                done(.failure(ApplyFailure(reason: stderr.split(separator: "\n").last.map(String.init) ?? "exit \(status)")), stdout)
                return
            }
            if let next = self.readOwnFile(), next != self.project {
                self.store.noteWritten(next.revision)
                self.took(next, before: self.project)
            }
            done(.success(nil), stdout)
        }
    }

    /// A REPL method of the recorder that only reads (`movie.lineWords`, `movie.findOnScreen`) on the service, else the
    /// same command through `tools`; `done` gets the answer as JSON, or the failure's last line.
    @discardableResult
    func ask(_ name: String, _ params: [String: Any] = [:], recording: String? = nil, argv: [String], timeout: TimeInterval = 120,
             onProgress: ((LiveRecordingRPCClient.CallProgress) -> Void)? = nil,
             done: @escaping @MainActor (Result<Data, ApplyFailure>) -> Void) -> Int? {
        if session.isOnline, session.offers("movie.\(name)") {
            return session.call("movie.\(name)", params.merging(["recording": recording ?? store.url.path]) { $1 }, timeout: timeout, onProgress: onProgress) { result in
                switch result {
                case let .success(value):
                    let wrapped: Any = value ?? NSNull()
                    let data = JSONSerialization.isValidJSONObject(wrapped) ? (try? JSONSerialization.data(withJSONObject: wrapped)) : nil
                    done(data.map { .success($0) } ?? .failure(ApplyFailure(reason: "the answer is not JSON")))
                case let .failure(error): done(.failure(ApplyFailure(reason: EditorSession.reason(error))))
                }
            }
        }
        // The CLI gets the call's deadline too (a first screen read of a long movie takes minutes), never less than a
        // short command's own, since its process start and file reads cost more than the service's call.
        runToolsCommand(argv, timeout: max(timeout, ToolsRunner.defaultTimeout)) { status, stdout, stderr in
            guard status == 0 else {
                done(.failure(ApplyFailure(reason: stderr.split(separator: "\n").last.map(String.init) ?? "exit \(status)")))
                return
            }
            done(.success(Data(stdout.utf8)))
        }
        return nil
    }

    // MARK: Writers outside the window

    /// The service says another writer changed the edit: draw its version (one undo step away), after any drag.
    func outsideChanged(action: String? = nil) {
        guard gesture == nil else {
            outsideDuringGesture.append(action)
            return
        }
        session.refetch { [weak self] next in self?.adoptExternal(next, action: action) }
    }

    /// The outside changes heard during a drag, whose history moves `finishGesture` already made: the edit as the
    /// service holds it now is drawn and named (the drag's own answer may already show it).
    private func drawOutsideAfterGesture(_ actions: [String?]) {
        guard !actions.isEmpty else { return }
        session.refetch { [weak self] next in
            guard let self, next != self.project else { return }
            self.drawExternal(next, action: actions.last ?? nil)
        }
    }

    /// The file changed on disk. With the service the session is the edit (its own saves and the agents' changes come
    /// as answers and notifications), so only a writer that went round it reaches the window here. A save the service
    /// already announced waits for its refetch, which carries the change's action.
    func fileChanged(_ next: EditProject) {
        let known = max(session.revision ?? .max, session.notifiedRevision ?? .min)
        if session.isOnline, next.revision <= known { return }
        guard session.isOnline || ownOpsRunning == 0 else {
            changedMeanwhile = next
            return
        }
        adoptExternal(next)
    }

    /// Without the service the watch can see the change of a command before the command ends. The answer of the command
    /// carries that change, so taking it from the watch too made two steps back of one. What another writer saved after
    /// the command, or beside one that failed, is taken here.
    func takeMeanwhile() {
        guard let next = changedMeanwhile else { return }
        changedMeanwhile = nil
        if next.revision > project.revision { adoptExternal(next) }
    }

    /// An agent changed the edit file: its version replaces this one, and this one stays one undo away.
    /// `action` is the service's word for the change: an outside undo moves the step it took back to the redo list
    /// (⇧⌘Z makes it again), a redo moves it back, and an edit is one more undo step.
    func adoptExternal(_ next: EditProject, action: String? = nil) {
        guard next != project else { return }
        moveHistory(for: action, from: project)
        drawExternal(next, action: action)
    }

    /// The window's lists after another writer's change to the edit as it was at `before`: an undo moves the
    /// service's last edit step to the redo list, a redo moves it back, an edit is one more undo step. A display
    /// switch is the window's own step, which the service does not keep: an outside undo or redo never takes it.
    func moveHistory(for action: String?, from before: EditProject) {
        switch action {
        case "undo":
            if let at = undoStack.lastIndex(where: \.isEdit) {
                undoStack.remove(at: at)
            } else if earlierSteps > 0 {
                earlierSteps -= 1
            }
            redoStack.append(.edit(before))
        case "redo":
            if let at = redoStack.lastIndex(where: \.isEdit) { redoStack.remove(at: at) }
            undoStack.append(.edit(before))
        default:
            undoStack.append(.edit(before))
            redoStack.removeAll()
        }
        historyGeneration += 1
    }

    /// Draws another writer's version of the edit and names the change.
    private func drawExternal(_ next: EditProject, action: String?) {
        let previous = project
        adopt(next, rebuild: Self.needsNewMovie(project, next))
        // An agent that transcribed the movie and turned captions on: read the transcript it cached now, before the
        // file watch's pause ends.
        if next.captions != nil { reloadTranscript() }
        refreshUndoState()
        // The window's own op names itself in its notice.
        guard ownOpsRunning == 0 else { return }
        if !announceExternal(old: previous, new: next, action: action) {
            show("The edit changed on disk (\(next.updatedBy ?? "another process")); ⌘Z brings this version back.", error: false)
        }
    }

    /// The service holds the edit: its version replaces the window's when the session opens.
    func sessionOpened(_ next: EditProject) {
        earlierSteps = max(0, (session.undoDepth ?? 0) - undoStack.count)
        refreshUndoState()
        guard next != project else { return }
        HubPerf.log("recorder.editor: the service's edit (revision \(next.revision)) replaces the window's (revision \(project.revision))")
        adopt(next, rebuild: Self.needsNewMovie(project, next))
    }

    /// ⌘S: the open change ends now; the service saves it a moment later (the CLI at once).
    func saveNow() {
        finishGesture()
    }

    /// The id of the item of `kind` that `after` has and `before` did not.
    static func addedID(_ before: EditProject, _ after: EditProject, _ list: (EditProject) -> [String]) -> String? {
        let had = Set(list(before))
        return list(after).first { !had.contains($0) }
    }
}
