import Foundation

/// The numbers of an argument such as `10,20`, or none when one part is no finite number. A bad part that is left out
/// would turn `10,x,20` into another valid place.
public func commaNumbers(_ raw: String) -> [Double] {
    let parts = raw.split(separator: ",", omittingEmptySubsequences: false)
    let numbers = parts.compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    return numbers.count == parts.count && numbers.allSatisfy(\.isFinite) ? numbers : []
}

/// As `commaNumbers`, for whole numbers.
public func commaIntegers(_ raw: String) -> [Int] {
    let parts = raw.split(separator: ",", omittingEmptySubsequences: false)
    let numbers = parts.compactMap { Int($0.trimmingCharacters(in: .whitespaces)) }
    return numbers.count == parts.count ? numbers : []
}

/// Resolve the caller's coordinate frame before comparing a point with AX's global frames.
/// Window-relative points follow the current window origin, including negative display origins.
public func snapshotCoordinatePoint(_ raw: String, frame: String, window: CGRect) throws -> CGPoint {
    let numbers = commaNumbers(raw)
    guard numbers.count == 2 else {
        throw WindowEventError.unavailable("coordinates require two finite numbers x,y")
    }
    guard frame == "screen" || frame == "window" else {
        throw WindowEventError.unavailable("coordinate frame must be screen or window")
    }
    let given = CGPoint(x: numbers[0], y: numbers[1])
    return frame == "window"
        ? CGPoint(x: window.minX + given.x, y: window.minY + given.y)
        : given
}

/// Incomplete branches cannot validate a target inside them, a containing target, or their pixels.
/// A readable sibling remains subject to the ordinary modal, ownership and hit-test checks.
private func validateReadableTarget(rows: [[String: Any]], target: Int, point: CGPoint?) throws {
    func end(of index: Int) -> Int {
        let depth = rows[index]["depth"] as? Int ?? 0
        var end = index + 1
        while end < rows.count, (rows[end]["depth"] as? Int ?? 0) > depth { end += 1 }
        return end
    }
    for index in rows.indices {
        guard let reason = rows[index]["childrenUnreadable"] as? String else { continue }
        let blocked: Bool
        if let point {
            let frame = CGRect(x: (rows[index]["x"] as? NSNumber)?.doubleValue ?? 0,
                               y: (rows[index]["y"] as? NSNumber)?.doubleValue ?? 0,
                               width: (rows[index]["width"] as? NSNumber)?.doubleValue ?? 0,
                               height: (rows[index]["height"] as? NSNumber)?.doubleValue ?? 0)
            blocked = frame.isEmpty || frame.contains(point)
        } else {
            blocked = (index..<end(of: index)).contains(target)
                || (rows.indices.contains(target) && (target..<end(of: target)).contains(index))
        }
        if blocked {
            throw SnapshotDispatchError.rejected("target cannot be validated: \(reason); refresh before acting",
                                                 category: .missingTarget)
        }
    }
}

public func validateModalTarget(rows: [[String: Any]], target: Int, point: CGPoint? = nil) throws {
    try validateReadableTarget(rows: rows, target: target, point: point)
    for index in rows.indices {
        let row = rows[index]
        let modal = row["role"] as? String == "AXSheet" || ["1", "true"].contains(String(describing: row["AXModal"] ?? ""))
        guard modal, row["visible"] as? Bool != false else { continue }
        let depth = row["depth"] as? Int ?? 0
        var end = index + 1
        while end < rows.count, (rows[end]["depth"] as? Int ?? 0) > depth { end += 1 }
        if let point {
            let frame = CGRect(x: (row["x"] as? NSNumber)?.doubleValue ?? 0,
                               y: (row["y"] as? NSNumber)?.doubleValue ?? 0,
                               width: (row["width"] as? NSNumber)?.doubleValue ?? 0,
                               height: (row["height"] as? NSNumber)?.doubleValue ?? 0)
            if frame.contains(point) { continue }
        } else if (index..<end).contains(target) { continue }
        throw SnapshotDispatchError.rejected("a visible modal blocks this target; inspect and handle the dialog first", category: .missingTarget)
    }
}

public func exactMenuOptionIndex(rows: [[String: Any]], value: String) throws -> Int {
    let matches = rows.indices.filter { rows[$0]["role"] as? String == "AXMenuItem" && rows[$0]["AXTitle"] as? String == value }
    guard matches.count == 1, let index = matches.first else {
        throw SnapshotError.refusal(.missingTarget, "dropdown option is missing or ambiguous")
    }
    let enabled = rows[index]["AXEnabled"].map { String(describing: $0) } ?? "1"
    guard !["0", "false"].contains(enabled), (rows[index]["actions"] as? [String])?.contains("AXPress") == true else {
        throw SnapshotError.refusal(.refused, "dropdown option is disabled or cannot be selected")
    }
    return index
}

public func validatePreparedTarget(before: [String:Any], after: [String:Any], sameElement: Bool) throws {
    guard sameElement else { throw SnapshotError.refusal(.missingTarget,"selected element was replaced during preparation") }
    for key in ["role","AXSubrole","AXIdentifier","AXTitle","AXDescription","AXURL","AXValue","AXSelected","AXExpanded","targetKey"] {
        guard String(describing:before[key]) == String(describing:after[key]) else {
            throw SnapshotError.refusal(.staleObservation,"selected element changed during preparation (\(key))")
        }
    }
    guard (after["AXEnabled"] as? NSNumber)?.boolValue != false else {
        throw SnapshotError.refusal(.missingTarget,"selected element became disabled during preparation")
    }
}

public enum SnapshotDispatchOperation: Equatable {
    case read
    case mutation
    case focus
    case pointer(background: Bool)
    case input
}

public enum SnapshotDispatchError: Error, LocalizedError {
    case rejected(String, category: SnapshotRefusal = .refused)
    public var category: SnapshotRefusal {
        switch self {
        case .rejected(_, let category): return category
        }
    }

    public var errorDescription: String? {
        switch self {
        case .rejected(let message, _): return message
        }
    }
}

public func validatePointerHitEnabled(_ enabledStates: [Bool?]) throws {
    guard !enabledStates.contains(false) else {
        throw SnapshotDispatchError.rejected("element is disabled; no action dispatched", category: .missingTarget)
    }
}

public struct SnapshotDispatchContext {
    public let token: SnapshotToken
    public let observedPID: Int32
    public let observedProcessLaunch: Double
    public let observedWindowID: Int
    public let observedTreeDigest: String
    public let observedElementIndex: Int
    public let observedElementCount: Int
    public let observedAt: Double
    public let targetEnabled: Bool
    public let windowFocused: Bool
    public let inputFocused: Bool
    /// Deliver input to an app that is NOT frontmost. Keys already go through CGEvent.postToPid,
    /// which cannot leave the target process, so the key window is not what makes delivery safe —
    /// the pid routing is. Requiring it only forced every text action to steal the user's focus.
    public let allowUnfocusedInput: Bool
    /// False for a non-activating panel. The frontmost guard below is then skipped, because the
    /// window it would wait for can never arrive.
    public let windowCanBecomeKey: Bool
    public let operation: SnapshotDispatchOperation
    /// What holds keyboard focus instead of the target (role and label), named in an input
    /// refusal so the caller can see why, rather than retrying blind.
    public let focusHolder: String?

    public init(
        token: SnapshotToken,
        observedPID: Int32,
        observedProcessLaunch: Double,
        observedWindowID: Int,
        observedTreeDigest: String,
        observedElementIndex: Int,
        observedElementCount: Int,
        observedAt: Double,
        targetEnabled: Bool,
        windowFocused: Bool,
        inputFocused: Bool,
        allowUnfocusedInput: Bool = false,
        windowCanBecomeKey: Bool = true,
        operation: SnapshotDispatchOperation,
        focusHolder: String? = nil
    ) {
        self.token = token
        self.observedPID = observedPID
        self.observedProcessLaunch = observedProcessLaunch
        self.observedWindowID = observedWindowID
        self.observedTreeDigest = observedTreeDigest
        self.observedElementIndex = observedElementIndex
        self.observedElementCount = observedElementCount
        self.observedAt = observedAt
        self.targetEnabled = targetEnabled
        self.windowFocused = windowFocused
        self.inputFocused = inputFocused
        self.allowUnfocusedInput = allowUnfocusedInput
        self.windowCanBecomeKey = windowCanBecomeKey
        self.operation = operation
        self.focusHolder = focusHolder
    }
}

@discardableResult
public func dispatchSnapshotAction<Result>(
    context: SnapshotDispatchContext,
    primitiveDispatch: () throws -> Result
) throws -> Result {
    _ = try context.token.validate(
        pid: context.observedPID,
        launch: context.observedProcessLaunch,
        window: context.observedWindowID,
        digest: context.observedTreeDigest,
        element: context.observedElementIndex,
        count: context.observedElementCount,
        now: context.observedAt
    )
    guard context.operation == .read || context.targetEnabled else {
        throw SnapshotDispatchError.rejected("element is disabled; no action dispatched", category: .missingTarget)
    }
    if case .pointer(background: false) = context.operation, !context.windowFocused,
       context.windowCanBecomeKey {
        throw SnapshotDispatchError.rejected("wrong frontmost app/window; focus explicitly and refresh", category: .focusMismatch)
    }
    // 🛑 Only the KEY WINDOW requirement is waived. The focused-element check below stays, because
    // that is what decides where the text lands inside the app; without it an unfocused send would
    // type into whatever field the app last had, which is a different bug entirely.
    if context.operation == .input, !context.windowFocused, !context.allowUnfocusedInput {
        throw SnapshotDispatchError.rejected("wrong frontmost app/window; focus explicitly, or pass --no-activate to deliver without taking focus", category: .focusMismatch)
    }
    if context.operation == .input, !context.inputFocused {
        let holder = context.focusHolder.map { "; focus is on \($0), not the target" } ?? ""
        throw SnapshotDispatchError.rejected("focus changed before input; no action dispatched\(holder)", category: .focusMismatch)
    }

    return try primitiveDispatch()
}

/// Only the supplied read closure is repeated; callers keep process/window identity pinned.
public func recoverSnapshotRead<T>(
    now: () -> TimeInterval = { ProcessInfo.processInfo.systemUptime },
    isTransient: (Error) -> Bool,
    read: () throws -> T
) throws -> (value: T, retries: Int) {
    let deadline = now() + 1
    var retries = 0
    while true {
        do { return (try read(), retries) }
        catch {
            guard retries < 2, now() < deadline, isTransient(error) else { throw error }
            retries += 1
        }
    }
}
