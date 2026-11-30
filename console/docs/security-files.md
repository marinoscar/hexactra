# Security: agent files (outline)

**Status:** an outline from the spike (E57.1, #1134, epic E57 #1133). It holds the headings and the threats only. **#1158 (E57.24) finishes it**: each threat gets its "What stops it" and "What does not stop it", in the format of [security-connections.md](security-connections.md) and [security-web-search.md](security-web-search.md). Nothing below describes shipped behaviour yet.

Decisions it rests on: [decisions/agent-files.md](decisions/agent-files.md) (console) and [../../docs/decisions/agent-files.md](../../docs/decisions/agent-files.md) (fabric).

## What an agent file is

- A stored file is data: never an instruction, never a permission.
- Its name is text a page controls.
- It is never executed or opened on the node or the server.
- Its bytes never enter a model's context, a step, a log, a span, a screenshot, an export, a delivery or Hexactra's MCP server.

## Threats

### Prompt injection and content

1. A page tells the agent to upload the owner's file somewhere else.
2. A file's content instructs the agent (`file_read`).
3. A file's name carries markup, a path, bidirectional text or an instruction.
4. A file attacks the parser (a zip bomb, an external entity, a huge PDF).
5. Malware: stored, never run; served only as an attachment; no scanning in v1; Chrome's own block is surfaced as `blocked_dangerous`.

### Isolation

6. One automation gets another's file on a shared profile (the attribution ladder; an uncertain download belongs to nobody).
7. One owner gets another's file: storage, signed links, transfers.
8. Path traversal and symbolic links on the node; a hostile message from the extension.
9. The person's own files in attended mode (their Downloads folder, their download list, their Chrome settings).

### Retention and leakage

10. A file surviving past its expiry: the node, the fabric's spool, storage, orphans, backups.
11. File content or names in logs, spans, metrics, steps, exports, deliveries and recordings.
12. Secret Material inside a file (a key file, a statement): a file is not masked.

### Surfaces

13. Hosted MCP clients: list and delete only. Built in #1137: scope `files:manage` maps to `files:read` and `files:delete`; no scope carries `files:download` or `files:write`; names are marked untrusted ([files.md](files.md#mcp-list-and-delete-only)).
    - The owner's download: a signed link for one file of one owner, 15 minutes, always an attachment as `application/octet-stream` with `nosniff` and a sandboxing policy, so a stored HTML file never runs in the console's origin; the token stays out of logs and traces ([files.md](files.md#download)).
14. Storage exhaustion and cost.
15. An MCP server or a connection receiving a file: always a write with approval.

### Added by the spike (#1134)

16. **The extension can read local files.** Uploads need "Allow access to file URLs" for the extension; on an unattended node the host agent switches it on in the profile. What that adds to an extension that already holds `debugger` and every site, and what a page still cannot do with it.
17. **`download_url` sends the owner's cookies.** It saves any address with the profile's session for that site, including `SameSite=Strict` cookies. Allowed sites bind it; without allowed sites it is as free as a navigation.
18. **The native file dialog step in a session with allowed sites.** The model's desktop tools are refused there; the host agent's own dialog step is not. What ties it to that session's Chrome (window type, process, parent window, an agent-built path), and what a dialog the agent does not recognise does.
19. **One CDP domain during an upload.** `Page.enable` is held on one tab for one action when a site opens its file chooser from script. What a page could learn from it, and that a page calling `showOpenFilePicker` meanwhile sees an error that names the interception.
20. **Preferences written into a profile** (unattended only): the download directory, automatic downloads allowed for every site in that profile, file access for the extension. What a page gains from automatic downloads when nobody sits at that Chrome, and why attended mode writes none.

### Added by #1148 (the page as a PDF, the Save window)

21. **A saved page is not masked.** `save_page_pdf` stores everything the page shows. It is a file the owner asked for, kept in agent storage only (24 hours by default, the owner's signed link, never the trace, an export, a delivery or MCP). The fabric refuses `print_pdf` wherever it refuses a screenshot for a secret's sake: while a handoff is pending and while a provider's secret is typed.
22. **The Save window step types on the node's desktop.** What bounds it: the window must be a dialog of the session's own Chrome process (type, process id, parent window; never a title); the path is built by the node from ids and typed as one `xdotool` argument, never through a shell; the action and the tool have no path and no name parameter; with no such window nothing is typed.
23. **A page chooses the suggested file name.** It is read from the dialog, cut to its last component, stripped of control characters and a leading dot, and the file is opened one level inside a directory the node made, without following a link. A name is data in every step and sentence, as any file name.
24. **Whose Save window it is.** A window that waits for a download that is not the session's is never answered. Residual: a Save window a person opened themselves from a page of their own, in attended mode, at the moment a job calls the tool, cannot be told from the job's; their file would be stored as the job's.
25. **The proposed name is read from the X PRIMARY selection.** Only when the toolkit that drew that dialog owns it; a selection a page or another program owns (text a person selected) is never read, and the clipboard is never touched.

## Not covered yet

- A real node: #1162.
- Scanning stored files.
