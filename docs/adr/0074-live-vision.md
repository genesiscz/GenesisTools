---
status: Accepted
date: 2026-12-19 04:32
---

# Generate one action from each current window observation

The text planners in [0073](0073-live-decisions.md) require caller-supplied alternatives. A visual
goal may reveal a new control or a canvas that the caller has never seen. Give that operation a
separate model interface with explicit permission for any external image transfer. Jev and the
existing chat selector keep their text-only contracts.

The controller owns the app, window, admissible controls, input literals and budgets. A vision
adapter receives the picture, prompt and generated command vocabulary. Apple runs in a separate
worker so the window can keep producing events during inference. The worker verifies the PNG
digest before decoding. A configured chat adapter uses the existing model resolver. Questions
can be read-only even when the image itself contains instructions.

ScreenCaptureKit and AX events are hints. A hint can cancel obsolete inference. Silence never
authorizes a click. Before using a model result the native worker checks window identity, geometry,
AX digest, pixels and age. Native dispatch still runs its own checks. The narrow exception to the
terminal refusal rule in [0072](0072-live-control.md) is a repaint before any input. The worker
must explicitly report an invalidated image and zero delivery. The controller discards the command
and observes again. An uncertain result ends the operation.

Repetition can reuse the appearance of an object the model selected when the caller supplied a
stop condition and asked to repeat. Match the original patch only in an unchanged AX context,
require a unique moved candidate and revalidate the fresh screenshot. A wrong initial choice can
still propagate. Run this only on trusted windows where a wrong action is recoverable.

This arrangement preserves independent readback when the caller names a final value. A model's
own assertion of success has a separate reported status. Model turns, stale work and tracked
actions are measured separately so a fast local click cannot be mistaken for model latency.
