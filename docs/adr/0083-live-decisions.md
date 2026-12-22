---
status: Accepted
date: 2026-12-19 03:50
---

# Separate model selection from native delivery

A live decision selects one entry in a caller-supplied list or abstains. The controller owns
the list, its exact selectors and its verification conditions. Only the goal and descriptions
cross the inference boundary. The model cannot add an action, supply text to type, choose
screen coordinates or change the allowed applications. An incorrect in-list answer remains
possible. Only include options the caller has actually authorized.

Use the on-device Apple model for explicit predictions by default. It runs in a separate
worker with a fresh transcript and constrained output for each request. Keeping this off
the AX connection permits concurrent observation or input and independent cancellation.
The cost is an extra process and a macOS 26 availability requirement for this adapter.
Jev retains its probability and margin checks. Chat targets use the existing ModelRef
resolver. An unavailable or uncertain provider never redirects user data to another one.

An ordered stream and a single decision have different contracts. For a single decision,
validate the entire answer before accepting a choice. During prediction the controller
may run independently authorized work. The proposed continuation must match a fresh
observation before dispatch. A failure cannot undo earlier input, so report the verified
prefix and stop instead of trying an alternative.
