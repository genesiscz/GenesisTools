import Foundation

/// The answers of a process that another program started and reads over a pipe.
package enum AnswerPipe {
    /// Writes to the program that asked. When it is gone, nobody wants this answer or the next one, so the process ends
    /// quietly. `FileHandle.write(_:)` raises an Objective-C exception then, which Swift cannot catch: each time a service
    /// stopped in the middle of a picture, its helper left a crash report behind (four on 29 December 2026).
    package static func write(_ data: Data, to handle: FileHandle = .standardOutput, whenGone: () -> Void = { exit(0) }) {
        do { try handle.write(contentsOf: data) } catch { whenGone() }
    }
}
