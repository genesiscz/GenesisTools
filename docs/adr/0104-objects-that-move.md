---
status: Accepted
date: 2026-12-22 07:19
---

# Click an object that moves in the newest frame, and not in the picture that was checked

[0082](0082-live-control.md) sends a click only when the window is exactly as observed. An object that moves makes
every observation old after one frame, so a live drive never clicked one: 0 of 50 moving dots in our bench.

The caller now describes the object and the native side finds it. The driver knows the color and the size of the object
from its picture. When only pixels changed since then, it sends `chase` with this look. The live session looks for the
object in its last two frames, takes the speed from them, and clicks where the object is when the app handles the click.
That takes no picture and no model call.

Nothing is sent when the frames show no such object or more than one, when a control or another window is at that place,
when a sheet is open, or when the accessibility tree changed. A check of the pixels is not possible here, and this is the
main disadvantage: an object of the same color and size that takes the place of the first one gets the click. So
`chase` is only for objects without a name in the accessibility tree. A named control never needs it, because its element
says where it is.

The alternative was a looser check of the whole window, with a limit for how many pixels may differ. It would allow a
click on an old place for every kind of target. The other one was a loop in the driver that takes a new picture and
clicks at once. One round of it takes 0.1 to 0.2 s, and in this time the dot of the bench moves by half of its size.
