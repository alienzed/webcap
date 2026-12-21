# Studio Blocks MVP

Studio Blocks is a standalone library of reusable text with **explicit slash insertion in the Chat/Studio Director composer and Project Invariant text fields**. Blocks remain independent of Projects and Scenes.

- Global types: Idea and Guidance (labels only).
- Data: `app_state_root()/studio_blocks.json`, array of `{id, title, type, content}`.
- Backend: `tool/server/studio_blocks.py`. GET/POST `/fs/studio-blocks`; PUT/DELETE `/fs/studio-blocks/<id>`.
- UI: Blocks button in Studio opens a searchable list and text editor; New, Save, Delete, and Copy to Clipboard. Content is copied as plain text.
- Type `/` at the beginning of a word in ordinary Chat, Studio Chat, or an editable Project Invariant to search saved Idea/Guidance Blocks and current Project Invariants where applicable. Select with arrows + Enter/Tab, or click. Esc dismisses. In either Chat mode, WebCap replaces only the slash query with a visible wrapper containing the Block's type, title and content so the assistant can understand it as reusable author material. Project Invariants appear only in Studio Chat; in a Project Invariant editor, only a selected Block's content is inserted. The entire author draft remains editable and is sent only if the author chooses Send.
- On-demand GET only while using `/`; opening either Chat mode does not retrieve the Blocks library. No hidden library injection or LLM calls.
- Blocks are stored globally and do not become linked to a Project or Scene through insertion. Project Invariants are separately persisted on their Project; slash insertion copies text rather than storing a reference. Both Chat modes know the Block artifact and can help draft or revise a type, title and content, while the author saves through the existing Blocks editor. No Block revision tracking or assistant mutation authority.
- Atomic write protects the JSON file from partial writes.

## Verification status
The deterministic Playwright suite covers a Block's create/save/reopen/edit/copy/delete lifecycle, both Chat insertion paths, actual request delivery, slash keyboard selection, Escape, Enter without Send, and draft retention. Existing live tests cover insertion of authored text and its delivery to the model. Project Invariant slash insertion, narrow layouts, and light/dark theme checks remain coverage gaps. Saved Block contents are never injected implicitly.
