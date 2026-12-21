# API Chat

A VS Code extension that runs the Claude CLI (`claude -p`) in an editor panel, billed to your own
Anthropic API key instead of a Claude subscription. Every permission request the CLI makes, from the
main agent or any subagent, is shown in the panel for you to allow or deny. Conversations are saved and
can be resumed; print-mode conversations the CLI saved for the open workspace folders are listed too.

## Requirements

- Desktop VS Code, Cursor or Antigravity IDE. The extension starts a local process and a localhost
  permission server, so it does not run in VS Code for the Web; in a remote window it runs where the
  workspace is.
- The Claude CLI: either the Claude Code extension (its bundled CLI is found automatically) or the
  `claude` CLI installed on its own (`~/.local/bin` or on PATH), or set `apiChat.claudePath`.
- An Anthropic API key.

## Install

Every merge to `main` publishes a ready-made package (with the SDK that direct mode needs) as the
latest release. Download it:

```
https://github.com/tunaria/api-chat/releases/latest/download/api-chat.vsix
```

then run **Extensions: Install from VSIX...** and pick `api-chat.vsix`, or from a terminal use the
editor's command-line launcher, for example `code --install-extension api-chat.vsix` (Cursor: `cursor`,
Antigravity: `antigravity`), and reload the window. The same file works on Windows, macOS and Linux.

To build it yourself: `npm ci`, then `npx @vscode/vsce package`.

## Commands

- **API Chat: Open** opens a chat panel (you can open more than one).
  The **API Chat** button at the right of the status bar does the same.
- **API Chat: Reload Extension Code**, or the round-arrow button beside it, loads this extension's files again
  without restarting the window: other extensions and anything they are running carry on. Open panels are closed and
  reopened on their conversations. It refuses while a run is going. A change to `package.json` (a new palette entry or
  setting) still needs the window restarted.
- **API Chat: Set API Key** stores or replaces the key.
- **API Chat: Clear API Key** removes it.

The key is kept in the editor's SecretStorage, never in settings or files, and is passed to the CLI as
`ANTHROPIC_API_KEY`. All usage is billed to that key; the panel shows the cost of each run and the
panel total. The key is redacted from anything the CLI prints.

## The panel

- The top line picks, starts or removes a conversation.
- The log is grouped by turn: your message, one **Activity** line for what the run did (tool calls,
  subagents, notes, hook blocks and other events), then the answers and the cost. Activity is open while the run is going and folds
  when it ends; click it to read it again. A problem the run reported is counted on the closed line.
- A permission request is one line above the prompt with its buttons. Click the line for the full
  request. A request the line cannot show in full (more than one field, more than one line, or too
  long for the panel) starts open, so nothing is approved unseen.
- The folder line above the prompt shows the working folder, extra folders, saved rules, the budget and
  whether context is set; open it to change them.
- Model, effort and permission mode sit under the prompt. Advisor, auto-allowed reads and Ultracode
  are under **More**, which shows how many are on. Send becomes Stop while a run is going.

## Attaching files

Paste a screenshot into the prompt, drop files on the panel (hold Shift while dropping, or the editor opens them), or use the paperclip. Each file shows above the prompt until you send; files can be sent without any text.

- Images (PNG, JPEG, GIF, WebP; BMP is converted to PNG) up to 10 MB, PDFs up to 30 MB, and text files such as logs and code. Ten files a message.
- Text files picked with the paperclip have no size limit. Claude is told to search a large one, not to read all of it. Pasted and dropped files stop at 30 MB.
- Files dragged from the editor's own file tree may not reach the panel; use the paperclip.
- Picked files are used where they are. Pasted and dropped ones, and the PNG made from a BMP, are saved in `apiChat.attachmentsFolder`. Nothing is deleted automatically, and removing a file from the prompt leaves it on disk.
- Attaching a file lets Claude read and search that one file without a permission card, for that conversation. Any other tool on it follows your usual permissions.
- The camera button attaches your newest screenshot. The first time, it asks which folder they are saved in and remembers it in `apiChat.screenshotsFolder`.
- Both folder settings take a full path, or one that starts with `~/` for your home folder.
- Claude opens the files itself, so images and long files use tokens like any other read. On Windows, PDFs over 10 pages need `pdftoppm` installed.

## Spend guard

- **Budget** is the most one run (one send) may spend, in USD. The run ends when it gets there and
  the panel says so; the CLI lets the step in progress finish, so a run can end a little past it. It is on the folder line above the prompt. Leave the field blank to use `apiChat.maxBudgetUsd`; enter `0` for no cap.
- **Ultracode** is the only way to run multi-agent workflows: the Workflow tool is denied unless the
  box is ticked.

## Permissions

- **Auto-allow reads** lets Read, Glob, Grep, LS and TodoWrite run without asking, but only inside the
  working folder and the extra folders. Reads elsewhere still ask.
- **auto-accept file edits** allows edits only inside those same folders.
- **Always allow** is offered for other tools and is remembered for the working folder, across
  conversations and restarts. It is not offered for file writes/edits, web tools, subagents (Agent),
  workflows or MCP tools: those ask every time. Answering one card with Always also answers the
  waiting cards the new rule covers. Shell commands can be approved by their first two words.
  Active allows and saved prefixes are listed on the folder line above the prompt; open it to remove one.
- **Shell prefixes and chains**: a command chained with `&&`, `||`, `;` or `|` is allowed only when
  every part matches a saved prefix on its own, and never when it holds `$`, backticks, brackets,
  `<`, a lone `&`, more than one line, or a redirect to a file outside the working folders. Always on
  a chain saves one prefix per part. `python`, `node`, `bash` and the other script launchers get a
  script-level prefix such as `python tools/foo.py` (the script must be inside the working folders);
  a bare launcher, `-c`, `-e`, `-m` and other inline code always ask.
- **Auto (Claude decides safe steps)** runs the CLI in its `auto` permission mode: the CLI's own safety
  check approves routine steps; what it refuses goes back to the model as a denial, and what it cannot
  check comes to the panel as a card.
- **Allow everything (no permission cards)**, in the folder settings, is a tick box kept per working
  folder. Runs start with `--permission-mode bypassPermissions` and the panel answers anything the CLI
  still asks with allow, so no card is shown; ticking it also answers the cards already waiting. The
  folder line reads "Allow everything: on" while it is ticked. Unticking takes effect on the next run.
  PreToolUse hooks still run and can block a call; the Budget cap and the Workflow block (Ultracode
  off) still apply. With **Plan only** chosen the run stays in plan mode.

## Events in the panel

Besides the assistant's text and tool calls, the panel shows what the CLI reports about the run
(`apiChat.showEvents`):

- `problems` (default): a hook that blocked or failed, with its message; an MCP server that did not
  start; API retries; conversation compaction; and, when the run ends, the tool calls that were
  denied, including ones refused by a settings rule or a hook without a card in the panel.
- `all`: also every hook result, a line saying what loaded at the start of the run (model, mode,
  tools, MCP servers, CLI version), failed tool calls, hooks the CLI cancelled as the run ended, and the
  CLI's notice that claude.ai connectors are off while an API key is set (always so here, so not an error).
- `off`: assistant text and tool calls only.

## Choosing a model

- **Sonnet 5.5** (default): most work.
- **Opus 5.5**: deep reasoning, hard bugs, design decisions.
- **Fable 5.2**: long-horizon agent runs.
- **Haiku 5.5**: quick, simple tasks where speed matters.

Opus and Fable runs pass `--fallback-model claude-sonnet-5-5`, so an overloaded model doesn't stop the run.

**Advisor** (on by default): the run gets a read-only `advisor` agent (Read, Glob, Grep only) on the advisor model (Opus 5.5 by default). The main model does routine work itself and consults the advisor for plans, reviews and hard calls, so you pay the big-model price only for the parts that need it.

The CLI caches repeated context (system prompt, tools, conversation) automatically. After each run the panel shows tokens in, the share read from cache, tokens out and the cost.

The Batch API (50% off, results arrive asynchronously) is for bulk jobs run by a script, not for this chat panel.

## Cost guard

A conversation is sent to the model again on every step, and the prompt cache is what keeps that cheap.
These settings and notices help avoid writing the same conversation to the cache more than once.

- **Long cache** asks for a 1-hour prompt cache for the conversation. With an API key the CLI's cache
  lasts 5 minutes, so a send after a short pause writes the whole conversation to the cache again. A
  1-hour write costs 2x the input price, not 1.25x; a read costs a tenth or less. Leave it on unless
  every send follows the last within five minutes.
- The line above the prompt says how long the cache stays warm. Once it has expired, the line gives
  the size and estimated cost of the next send.
- **Changing the model** inside a conversation makes the next send write everything to the new
  model's cache, because each model has its own. The panel warns before you send. Changing Effort
  keeps the cache on Fable 5.2, Opus 5.5, Sonnet 5.5 and Haiku 5.5 (Claude Code's prompt caching
  documentation).
- **Auto-allow reads and the folder context** are part of the system prompt. A resumed conversation
  keeps the prompt it started with, so the panel says when a change will wait for a new
  conversation. Changing the **Advisor** can re-write the cache; the panel says so.
- After a run the panel flags a resumed run that read nothing from the cache, says when Long cache
  is on but the CLI wrote only to the 5-minute cache, and from the second run gives the
  conversation's total cost and cache share.
- When the context first passes `apiChat.contextNudgeTokens`, the panel suggests a new conversation
  for the next task.

## Direct mode

Two commands call the Messages API themselves, without the CLI. They are for one question about text
or files you choose, with no tools, so nothing asks for permission and the workspace's hooks and
`CLAUDE.md` do not apply. They give access to request features the CLI does not expose.

- **API Chat: Ask About This Text or File** uses the selection, or the open document, or files you
  pick, then asks for the question and whether you want the answer **Now** or as a **Batch**.
- **Batch** costs half as much and the answer arrives within 24 hours, usually within one.
  **API Chat: Collect Batch Answers** opens the answers that are ready.
- The material is sent before the question with a cache breakpoint after it. When the material is
  large enough to cache (roughly one to four thousand tokens, depending on the model), a second
  question about it within the cache's lifetime reads it from the cache.
- PDFs and images are uploaded once through the Files API and referred to by id afterwards. An
  uploaded file can be read by any key in the same API workspace. The upload asks for the file to
  expire after seven days.
- Text files over 2 MB and files that are not text, PDF or an image are refused with a reason.
- `apiChat.directStopSequences` ends the answer at a string you choose.
- If the model declines a request, Fable, Opus and Sonnet runs fall back to another model inside the
  same call (not in a batch). The answer tab says which model answered.

Direct mode uses the `@anthropic-ai/sdk` package, which the released `api-chat.vsix` includes. When you
run the extension from a copied folder instead, run `npm ci` in it first.

## Settings

| Setting | Default | Meaning |
| --- | --- | --- |
| `apiChat.claudePath` | `""` | Path to the `claude` executable, checked before anything else. |
| `apiChat.defaultModel` | `claude-sonnet-5-5` | Model a new panel starts with. |
| `apiChat.advisor` | `true` | Give the run a read-only advisor agent. |
| `apiChat.advisorModel` | `claude-opus-5-5` | Model the advisor runs on. |
| `apiChat.maxBudgetUsd` | `2` | Most a single run may spend, in USD. The panel's Budget field overrides it; `0` means no cap. |
| `apiChat.backgroundWaitCeilingMs` | `0` | How long a run waits for background tasks (subagents, long commands) before exiting. `0` waits however long they take. |
| `apiChat.longCache` | `true` | Ask for a 1-hour prompt cache for the main conversation. The panel's Long cache box overrides it. |
| `apiChat.subagentModel` | empty | Model for subagents and workflow agents that do not name one. Empty leaves the choice to the CLI. The built-in Explore and Plan agents are not changed. |
| `apiChat.contextNudgeTokens` | `100000` | Context size at which the panel suggests a new conversation. `0` turns it off. |
| `apiChat.showEvents` | `problems` | CLI events shown in the panel: `off`, `problems` or `all`. See Events in the panel. |

## License

MIT
