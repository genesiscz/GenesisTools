/// The first line of a file that came from another repository. It names the repository and the path in it, the time with its
/// zone and the whole commit, so a later change there can be found. It never names a folder of a Mac.
public enum CopiedHeader {
    public static func isWhole(_ line: some StringProtocol) -> Bool {
        let header = #/\/\/ Copied from Rewinder\/\S.* at \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d at commit hash [0-9a-f]{40}/#

        return String(line).wholeMatch(of: header) != nil
    }

    /// The files that say where they come from and do not say it in full.
    public static func broken(in files: [KitSources.File]) -> [String] {
        files.flatMap { file in
            file.text.split(whereSeparator: \.isNewline)
                .filter { $0.contains("Copied from ") && !isWhole($0) }
                .map { "\(file.path): \($0)" }
        }
    }
}
