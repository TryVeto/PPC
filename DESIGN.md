# Paperclip design rules

Paperclip should feel like a quiet work ledger: people see what needs them, what is running, and what got done. Use the page’s order and typography to establish that hierarchy.

## Information

| Rule | Why |
| --- | --- |
| Put **Needs you** first on Overview. Use the shared attention feed for Inbox, Approvals, and Decisions. Show one title and one right-aligned date per item; put evidence and actions in the detail view. | A person can scan one list without sorting the same work into three mental buckets. |
| Use one term per concept: **task**, **Routines**, **Artifacts**, **Board chat**, and **Apps**. Sidebar, shortcuts, breadcrumbs, and page headings agree. Keep API names and established URLs stable. | People should recognize where a link takes them, and old links should keep working. |
| Use sentence case for headings, labels, and table columns. Keep acronyms, identifiers, and literal code in their real case. | Words carry the distinction; uppercase should not have to do it. |
| Set costs, token counts, durations, dates, and relative times in tabular figures. Use shared formatters; use the monospace token for IDs and machine output. | Changing values stay aligned and comparable. |
| Save shareable filters and sorting in the URL. Give navigating rows and cards real links. | Refresh, Back, keyboard focus, and opening a new tab should work as expected. |

## Visual system

| Rule | Why |
| --- | --- |
| Reuse the shared primitive before making a new one. Add a variant only when its job differs. | Shared defaults make changes consistent and reviewable. |
| Use the token layer for color, spacing, radius, type, shadow, and motion. Start in [`ui/src/index.css`](ui/src/index.css); use its [visual palette](ui/src/rational.css) and [motion tokens](ui/src/motion-tokens.css). Use Tailwind utilities that reference those tokens. | A change to a shared value should update all of its uses. |
| Use semantic status colors: blue for Open, teal for Running, amber for Waiting or attention, green for Done, red for failure. Pair a marker with text when it carries meaning. Use neutral ink for ordinary content. | Color means the same thing on a list, a chart, a detail panel, and a log. |
| Give content a single surface. Use a hairline for rows, subdued secondary ink, and an amber outline for the attention ledger. Avoid stacked cards, decorative gradients, and redundant pills. | The layout reads as a work ledger and amber tells you where a person is needed. |
| Use 1.5px strokes for standard icons. Keep brand marks as supplied. Icon-only controls need accessible names; compact controls use the shared 40px hit target and a visible focus state. | The icon grid stays coherent and the controls work without a mouse. |
| A panel owns its layout and its spacing. Form footers keep the secondary action on the left and the primary action on the right in the same shared row. | Actions stay where the person expects them, including on mobile and between wizard steps. |
| Keep the mobile composer mounted and the bottom navigation opaque. Use the visible viewport for task conversations and the shared 16px input text token on touch devices. | The keyboard and background refreshes should not shift the draft or hide navigation. |

## Motion and feedback

| Rule | Why |
| --- | --- |
| Cap each transition and animation at 300ms. Make the command palette instant. Use the shared Drawer motion for sheets and short, property-specific press and hover feedback. | The UI responds before motion becomes a wait. |
| Honor reduced motion at the app and component layers. Preserve focus, completion callbacks, and final states. Reserve shortcut space; show keycaps on keyboard focus and hide them on coarse pointers. | Removing motion should not remove a cue or change how a control works. |
| Running list rows use a steady dot and label. Use a spinner only for a specific load or run the person is waiting on; distinguish work that is queued or held. | A roomful of moving dots cannot tell a person where to look. |
| Reversible actions can apply immediately with Undo. Confirm irreversible or sensitive actions in context. Keep mutation failures actionable, and never imply an Undo the server cannot perform. | Fast feedback is only useful when it accurately describes what happened. |
| Preserve conversation and draft state while data refreshes. Load recent messages first, fetch history on demand, and keep logs and run receipts separate from the authored answer. | A background update should not interrupt reading, writing, or recovering a failed send. |
| Use whole graphemes for avatar initials and user-visible truncation. Test long strings, empty states, large values, and narrow screens using invented data. | Real names and data should not break layout or lose characters. |

## Verification

- Start with the shipped [Storybook stories](ui/storybook/stories) and update the current example rather than creating a parallel visual system. This keeps the review tied to the component people use.
- Check narrow and wide viewports, light and dark modes, keyboard focus, and reduced motion when relevant. A screenshot at one width is not proof of interaction.
- Use the [UI change guide](doc/design/CHANGING-THE-UI.md), [token decisions](doc/design/DECISION-SHEET.md), and [repository verification rules](AGENTS.md) for implementation details. These describe how to ship; the rules above describe what users should see.
