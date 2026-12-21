# Changelog

Changes compared to the original API Chat (tunaria/api-chat, main at 42f11cb, version 0.0.2).

Across the changes, package.json `files` ships every root `.js` file (`*.js`) and an `npm test` script runs `test/run.js`.

## Attach screenshots and files

- Paste, drop or pick images, PDFs and text files; they show above the prompt and are named in it for Claude to open.
- Read and Grep on exactly an attached file need no permission card in that conversation.
- A button attaches the newest screenshot. It asks for the folder on first use and saves it.
- New settings `apiChat.attachmentsFolder` and `apiChat.screenshotsFolder`: full paths, or `~/` for the home folder.
- A message that could not be sent is no longer lost: the prompt and its files stay, or come back if the CLI does not start.
- Two quick sends can no longer start two runs, and closing the panel while the key is being read starts none.
- Reopened conversations no longer show the CLI's own notes as messages from you.
- Tests: `test/attachments.test.js`.

## Per-run spend cap and Workflow gate

- New setting `apiChat.maxBudgetUsd` (default 2, 0 = no cap) and a Budget field in the panel, passed to the CLI as `--max-budget-usd`.
- When a run finishes past its cap, the panel says it reached the budget even if the CLI reports success.
- The Workflow tool is refused (`--disallowedTools Workflow`) unless Ultracode is ticked.
- Tests: `test/spend.test.js` (plain node, no API calls).

## Always-allow rules kept per working folder

- "Always" rules are saved per working folder and kept between conversations and restarts.
- One "Always" answers every waiting permission card it covers.
- Never offered for Agent, Task, Workflow or MCP tools. Rules saved by older conversations move to their folder when opened.
- Panels open on the same folder share one saved list, so one cannot undo another's change.
- A failed save is reported in the panel.
- Tests: `test/allows.test.js`.

## Hook results and CLI events in the panel

- New setting `apiChat.showEvents`: off, problems (default) or all.
- Problems: hooks that blocked or failed, MCP servers that failed to connect, API retries, context compaction, and the run's permission denials counted by tool.
- All: also every hook result, a Loaded line (model, mode, tools, MCP, CLI version) and failed tool results.
- Passes `--include-hook-events` unless the setting is off. CLI stderr is read by whole lines.
- Tests: `test/events.test.js` with sample stream lines.

## Cleaner panel layout

- The prompt box comes first, settings sit under it, and the log is grouped by turn with an Activity fold for tool and event rows.
- Messages between the panel and the extension are unchanged; only `media/chat.html` changes.
- Tests: `test/panel.test.js` (panel HTML in a stand-in webview).

## Fewer permission cards

- Allow everything tick box, kept per working folder: runs start in `bypassPermissions` mode and no card is shown (Plan mode stays Plan). Hooks still apply.
- New permission mode in the menu: auto, the CLI's own safety check decides each step.
- Chained shell commands are allowed only when every part matches a saved prefix; `$`, backticks and redirects outside the working folders always ask.
- Script launchers (python, node, bash and others) get script-level prefixes such as `python tools/foo.py` for scripts inside the working folders; inline code (`-c`, `-e`, `-m`) always asks.
- Tests: `test/permit.test.js`.

## Prompt cache and cost guard

- New settings: `apiChat.longCache` (1-hour prompt cache, default on), `apiChat.subagentModel` and `apiChat.contextNudgeTokens`.
- Warns before a send that would rewrite the cache (model, advisor, read setting or folder context changed) and gives a cold-cache notice.
- Run line shows cache detail; a conversation total line; a one-time nudge when the context grows large.
- The conversation's cache baseline moves to each completed run's settings.
- Tests: `test/cost.test.js` and `test/cost-panel.test.js` (editor API and CLI replaced by stand-ins).

## Direct mode through the Messages API

- Optional one-shot questions sent straight to the Messages API, beside the CLI mode: cache breakpoints, stop sequences, Files API uploads and Message Batches.
- New settings `apiChat.directStopSequences`, `apiChat.directEffort` and `apiChat.directLongCache`.
- Adds the `@anthropic-ai/sdk` dependency (with a lock file).
- Tests against a stand-in SDK, not the live API.

## Status bar buttons and reload

- A status bar button that opens a panel.
- A reload button that loads the extension's own code again without restarting the window.
- The extension now activates on startup (`onStartupFinished`) so the buttons are there.
- New command `apiChat.reload`.
- Tests: `test/button.test.js` and `test/reload.test.js` (the reload test runs in its own process).

## Ready to install on a new machine (0.1.0)

- Version 0.1.0. package.json `files` now includes `node_modules/**`, so the package carries the `@anthropic-ai/sdk` that direct mode needs (it was left out before).
- A Build workflow tests on Windows, macOS and Linux, packages `api-chat.vsix` on every pull request, and on every merge to `main` publishes it as the latest release, so `https://github.com/tunaria/api-chat/releases/latest/download/api-chat.vsix` is always the newest build.
- Fable 5.2 (`claude-fable-5-2`) replaces Fable 5.1 in the model and advisor lists, the fallback list and the cost estimates; a saved Fable 5.1 choice moves to 5.2.
- The bundled Claude CLI is also looked for under `~/.antigravity/extensions`.
- On macOS and Linux a shell prefix never treats a Windows drive-letter (`C:/x`) or UNC (`\\server`) script path as inside the working folders (the permit test failed there before); Windows reads those paths as before.
