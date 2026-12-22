---
status: Accepted
date: 2026-12-22 22:45
---

# The microphone of a recording follows the call

The recorder opened the default input at its start and kept it. A person who put headphones on during a call was then
recorded by the microphone of the Mac, from a distance. Nothing noticed a device that went away: the track went silent
without a word, or the whole sound session failed. The recording did not store which microphone it used, so a quiet
voice could not be explained later.

## Decision

1. **The recording uses the microphone that the call app has open**, else the default input
   (`capture.recorders.native.audio.follow`: `call`, `system` or `off`). A device chosen by name wins while it is there.
   Core Audio's process objects say which input devices a process has open. The call apps are the platform list
   (`observer.bundleIds`). A software device that a call app has open does not count, unless it is the default input:
   Teams opens its own loopback device while it shares sound.
2. 🛑 **The recorder is never the first to open a Bluetooth microphone.** Opening it switches the headphones to the poor
   telephone sound. macOS makes headphones the default input as soon as they connect, so without this rule music would
   sound bad for as long as a recording runs. Such a default is passed over in all three modes, and when the last other
   app gives the microphone back, the recorder leaves it too. Only a device that a person named is exempt. The
   microphone test chooses by the same rule and says which device it tests instead, because a test of another device
   than the one of the recording proves nothing.
3. **Changes are reported, never polled.** Listeners exist for the default input, the device list, the process list, and
   for the running flag and the devices of each process. A change counts once it holds for one second. A device that went
   away is replaced at once.
4. **The new device opens while the old one records and takes over with its first buffer.** The writer trims the overlap
   by capture time, so a change of a device that is still there loses no sound. A new device that gives no sound within
   4 seconds, or does not open, is left out for 5 seconds, then 10, up to 60. The old one records in the meantime.
5. **AVFoundation records the microphone of a recording that follows, also when a display stream records the system
   sound.** Apple's header says of `SCStreamConfiguration.microphoneCaptureDeviceID` only that the "System Default
   Microphone will be used if not specified". It does not say what happens when the default changes. A stream also holds
   one microphone, so it cannot open the new one first. One path means one behaviour.
6. **Every microphone arrives as 48 kHz mono on the host clock.** Headphones give 16 or 24 kHz. A capture session stamps
   its buffers with its own clock (measured: another clock than the host's, 0.011 ms apart after one second), so each
   time is converted. If a buffer has another format in spite of that, a new segment starts.
7. **The record keeps `recording.microphones`**, one row at each start and one for each change, with the reason. Sound
   lost at a change is a lost span that names the cause.
8. **A quiet microphone is a stored span and one silent notice** (`capture.quietMicrophone`: `notify`, `store`, `off`).

## The quiet rule

Windows of 5 seconds. Speech is a window whose level (90th percentile of the 100 ms blocks) is 15 dB or more over its own
10th percentile while the call is silent. The usual level is the median of up to 240 speech windows of the same
microphone, once there are 24. A span is two minutes with at least one minute of speech, all of it 20 dB or more under
the usual level. Two louder windows in two minutes do not end it.

Measured on 33 recordings with 30 to 180 sound files each (loudness only, nobody listened to them): the rule marks 1 of
them, a stretch of 4 minutes that is 26 dB down. Allowing 0, 1, 2 or 4 louder windows gives the same result. Nobody has
checked by ear whether other recordings hold a quiet stretch that it misses. A microphone that is quiet from the start
is not found, because there is nothing to compare it with.

## What does not follow

- **`tools recorder` keeps the microphone of its start.** A movie mixes the microphone into the picture's own file, and a
  person who records one sees and chooses the device. Its movie path takes the microphone from the display stream. It can
  take the setting later: the sound session has the flag (`ax-tool audio-record --mic-follow`).
- **`audio.mode: pieces`**, and a recording that fell back to it. Each piece opens the default input of its own start.

## Considered

- **The default input only.** Rejected as the default: an app can use another device than the system, and the headphones
  become the default input before anybody speaks into them.
- **`microphoneCaptureDeviceID` with `updateConfiguration`.** Rejected: see 5.
- **Restart the sound session with the new device.** Rejected: a restart takes about half a second, starts a new file for
  the system sound too, and the supervisor allows one in a minute.
- **A usual level that is remembered from earlier recordings, to find a microphone that is quiet from the start**
  (added 2026-12-23 00:13). Rejected after a measurement: 26 recordings with the same built-in microphone and 30 or more
  level readings while the call was silent. Loud speech (the 90th percentile) has a median of about -21 dBFS over the
  recordings, and the quietest six are at -30 and -31 dBFS. The limit of 20 dB finds none of them. A limit of 9 dB finds
  six of 26, and there the person only sat further away. The microphone that follows the call is the answer to a
  recording with the wrong device.
