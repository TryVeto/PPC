---
name: status-board
description: Show a compact status board in chat or the terminal when someone asks where a batch of work stands, what is running, or what needs them. Use verified evidence. For a Paperclip summary slot, use summarize-status instead.
key: paperclipai/bundled/paperclip-operations/status-board
recommendedForRoles:
  - general
  - manager
tags:
  - reporting
  - status
  - operations
---

# Status board

Use one fixed-width board for a progress update across tasks, agents, or workstreams. Keep the board inside a `text` code block in chat. Do not repeat it in prose. If the person asks for an explanation or requests a different format, answer in that format.

1. Read each relevant task, pull request, or run. Check the source for claims that matter: a test output, merged revision, saved status, or active run. A proposed action is not a running job. A merged change is not necessarily deployed.
2. Group rows by workstream. Give each row a short label, an aligned state, and one concrete note. Use `DONE`, `RUNNING`, `WAITING`, `NEXT`, and `CLOSED`. Mark uncertain items `NEXT` with `not verified`.
3. For any waiting item, name the dependency or exact action. Keep separate a pending automated check and a decision only the reader can make.
4. End with **NEEDS YOU** only if the reader has an action. If work is actually running, show it in the board. Leave out unsupported estimates and dormant jobs.

Aim for about 80 columns. Use small sections and omit rows that do not change what the reader needs to know. A status request is read-only: never change an issue or restart work to make the update look better.

Format inspired by [the Bro status skill](https://github.com/backnotprop/bro/blob/08f40b4ba959d11ce7dcddd13aa2a6ab720be3a5/skills/status/SKILL.md). See [a worked example](examples/rollout.md).
