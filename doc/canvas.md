# Canvas

Open **Canvas** in the company sidebar to create a canvas. The editor saves
changes after a short delay. If someone saved a newer revision first, the editor
reloads their copy and shows a notice. Use **Refresh canvas** to load agent
contributions made since you opened it.

**Add from PPC** embeds a live task, project, goal, loop, agent chat, file, or
Wiki page. Cards use the viewer's permissions for the linked item. Activate a
card to open its link. Choose **Web link** to embed an HTTPS site. The site's
framing policy still applies. On desktop, **Ask about selection** opens a new
chat draft with the selected elements as context. Sending the draft starts the
chat.

## Agent access

Use the normal Paperclip CLI credentials and company selection.

```sh
paperclipai canvas list
paperclipai canvas get <canvas-id>
paperclipai canvas add-note <canvas-id> "Verify the launch checklist" --near <element-id>
paperclipai canvas add-card <canvas-id> issue <task-id>
paperclipai canvas add-frame <canvas-id> --title "Handoff" --note "Current state" "Next step"
```

`canvas_get` returns element IDs and compact text. Use an ID as
`nearElementId` in `canvas_add`, which places content in free space and
attributes it to the authenticated agent when called from an agent run. The run
MCP surface and the connected Paperclip MCP endpoint offer `canvas_list`,
`canvas_get`, and `canvas_add`. Connected MCP writes use the usual request ID
for retry deduplication. The REST API is company-scoped at
`/api/companies/:companyId/canvases`. Use `?format=text` to read a summary or
`POST /:canvasId/add` for an additive edit.
