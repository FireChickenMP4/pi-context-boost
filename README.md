# pi-context-boost

Two context optimizations for the [Pi](https://github.com/earendil-works/pi) coding agent: a static workspace tree in the system prompt, and a head+tail rebuild of long `bash` output.

## What it does

1. **`<workspace_tree>` section injection.** `before_agent_start` renders the working directory tree into `sections.workspace_tree`. The tree is scanned once per session root and rendered with absolute UTC timestamps, so repeat runs produce byte-identical sections. Pi only appends a section patch when the text actually changes, so a stable tree keeps the prompt-cache prefix intact. Noise directories (`node_modules`, `.git`, `dist`, `target`, …) and gitignored paths are pruned.
2. **`bash` output rebuild.** Pi keeps only the tail of long command output (last 2000 lines / 50KB) and spills the full output to a temp file. On `tool_result` this extension reads `details.fullOutputPath` and rebuilds the visible output as head + tail with a middle-elision marker, so the command echo and the first errors stay in context alongside the final lines. `details` and `structuredContent` are passed through unchanged, so codemode's structured `bash` result keeps its full 1 MiB output. Non-`bash` tools (`grep`, `find`, `ls`, `read`) are left alone.

Rebuilt output looks like this:

```text
1
2
...
1500
[…17001ln elided…]
18502
...
20000

[Showing lines 1-1500 and 18502-20000 of 20000. 17001 middle lines (91.3KB) elided. Full output: /tmp/pi-bash-1ae255e54c8ce801.log]
```

## Install

```fish
# try it for one invocation, no settings change
pi -e ~/Projects/pi-context-boost

# install as a package: npm, git tag, or a local path
pi install npm:pi-context-boost
pi install git:github.com/FireChickenMP4/pi-context-boost@v0.1.5
pi install ~/Projects/pi-context-boost
```

Requires Pi 1.8.0 or newer. The package only uses the public `@earendil-works/pi-coding-agent` API.

## Defaults and boundaries

| Knob | Default | Effect |
| --- | --- | --- |
| `maxDepth` | `3` | Directory depth included in the tree; root children are depth 1 |
| `perDirLimit` | `12` | Children per directory: newest `limit - 1`, an `… N more` marker, then the oldest entry |
| `lineCap` | `120` | Rendered tree lines; deepest trailing lines are dropped first and counted in `[…Nln elided…]` |
| `maxEntries` | `10000` | Hard stop for very large repositories; sets `truncated` |
| `timeoutMs` | `5000` | Scan deadline; a timeout yields an empty tree rather than an error |
| `maxBytes` / `maxLines` | `50KB` / `3000` | Total inline budget for rebuilt `bash` output |
| `headBytes` | `20KB` | Head share of the budget; the tail gets the remainder, `0` falls back to tail-only |
| `maxFullOutputBytes` | `8 MiB` | Larger logs are not read back; Pi's own tail view is kept |

Behaviour boundaries:

- Only `bash` tool results are rewritten. Everything else, including the built-in `grep`/`find`/`ls` definitions, stays untouched.
- The full log file is never deleted or rewritten; the rebuilt text names its path so the model can read more.
- An empty or unreadable workspace, or a scan timeout, injects nothing instead of an empty tag.
- Every handler is wrapped: a failure degrades that one optimization and never fails the tool call or the run.

## Attribution

The design is informed by [oh-my-pi](https://github.com/can1357/oh-my-pi): its `workspace-tree` module for the depth/entry/line budgets, noise-directory pruning and prompt-cache-stable timestamps, and its output-notice design for head/tail elision. This repository is an independent, clean-room TypeScript implementation targeting stock Pi 1.8.0; it is not affiliated with oh-my-pi or the Pi project, and it shares no code with either.

## License

MIT. See [LICENSE](LICENSE).
