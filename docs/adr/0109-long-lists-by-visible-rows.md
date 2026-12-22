---
status: Accepted
date: 2026-12-22 16:11
---

# Read a long list by its visible rows only

`see` and a live session asked an app for its whole window in one request. A table then makes the view of every row,
also far outside the view. A plain AppKit table with 400 rows took 11 s for one picture. Mail and Notes, with thousands
of rows, never answered within the 6 s timeout, so every command in them failed. The timeout did not protect the app
either: it finished the old request first, and Mail stood still for minutes.

A list with more than 40 rows is now read by its visible rows. The way to the list is read attribute by attribute, and
each visible row and each part beside the list gets a bulk read of its own. The row of the list says how many rows were
left out (`childrenOmitted`). The same 400 rows take 0.24 s, and Mail with 4,042 messages takes 1.7 s.

The disadvantage is that a row outside the view is no longer in a snapshot. A caller scrolls the list, or searches all
rows with `see --query`. That search asks for one row after the other, so the app is free between two of them, and 400
rows take 2.3 s. A model that plans steps loses nothing, because it only ever got what is on the screen.

A longer timeout was no answer, because the app stands still for all of it. A limit for the number of children in the
bulk read did not help: Notes did not answer in 3 s with a limit of 5. To keep all names and read the rest of a row
later would still ask for each row, and the names are in the views that are slow to make.
