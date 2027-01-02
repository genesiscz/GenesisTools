import { existsSync } from "node:fs";
import { logger } from "@genesiscz/utils/logger";
import { poolDir } from "@genesiscz/utils/pool/state";

/**
 * Waits for the end of one process and writes `<epoch ms> <wait status>` into a file. The shim becomes the command, so
 * nobody else sees how it ends, and a look each minute would make a test of 20 s one of 60 s.
 *
 * Perl, because it is on every Mac, takes 5 MB and sleeps in the kernel: 362 and 363 are `kqueue` and `kevent`, and
 * NOTE_EXITSTATUS gives the status also to a process that is not the parent. Without it the length is only less exact.
 */
export const WATCH_END = `#!/usr/bin/perl
# Written by \`tools pool\` from src/pool/lib/watch-end.ts. Do not edit.
use strict; use warnings; use Time::HiRes qw(time);
my ($pid, $file) = @ARGV;
my $queue = syscall(362);
exit 1 if $queue < 0;
my ($PROC, $ADD_ONCE, $EXIT_WITH_STATUS, $GONE) = (-5, 0x11, 0x84000000, 0x4000);
my $event = "\\0" x 32;
my $wanted = pack('Q s S L q Q', $pid, $PROC, $ADD_ONCE, $EXIT_WITH_STATUS, 0, 0);
my $seen = syscall(363, $queue, $wanted, 1, $event, 1, 0);
my $at = int(time * 1000);
my (undef, undef, $flags, undef, $status) = unpack('Q s S L q Q', $event);
exit 1 if $seen != 1 or ($flags & $GONE and $status == 3);
open(my $out, '>', "$file.part") or exit 1;
print $out "$at $status\\n";
close $out and rename("$file.part", $file);
`;

export const watcherPath = (): string => poolDir("watch-end.pl");
const PERL = "/usr/bin/perl";

/** Starts the watcher in a session of its own, so neither the end of the front nor a signal to the command ends it. */
export function watchEnd(pid: number, file: string): void {
    if (!existsSync(watcherPath()) || !existsSync(PERL)) {
        return;
    }

    try {
        const watcher = Bun.spawn([PERL, watcherPath(), String(pid), file], {
            cwd: "/",
            env: {},
            stdio: ["ignore", "ignore", "ignore"],
            detached: true,
        });
        watcher.unref();
    } catch (error) {
        logger.warn({ error }, "pool: nobody watches for the end of this job, its length is less exact");
    }
}
