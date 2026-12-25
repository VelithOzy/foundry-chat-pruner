# Chat Pruner

A Foundry VTT module (v13–v14) that keeps the chat log short so long sessions stay fast.

A long chat log makes every screen update slower: each message adds elements the browser has to restyle whenever anything on screen changes. This module deletes the oldest messages for everyone, and does it in a way that doesn't cause its own stutter.

> **Warning:** deletion is permanent. As soon as the module is active, a world with a long chat history is cut down to the limit (30 messages by default). Back up the world or export the chat log first if you want to keep it.

## Install

In Foundry, go to *Add-on Modules → Install Module* and paste this manifest URL:

```
https://github.com/VelithOzy/foundry-chat-pruner/releases/latest/download/module.json
```

## What it does differently

- **Quiet, batched pruning.** The log may grow to *limit + batch*, then drops back to *limit* in one request, after a quiet moment (no new message for 1.5 s, then idle time). It never prunes in the middle of a roll.
- **No race errors.** Only one GM prunes (Foundry's designated active GM), only one prune runs at a time, and ids are re-checked right before the request. No more `ChatMessage "X" does not exist!`.
- **No per-message animation.** When Foundry removes a message from the log, it measures the row and animates its height away, which forces a full style + layout pass for each row. For pruned rows this module skips that, on every client, and detaches the whole batch at once. Foundry's own bookkeeping (oldest-loaded message, notifications, popout) still runs.
- **Lightweight chat rendering (experimental, off by default, per computer).** Lets the browser skip drawing chat messages that are off-screen. Turn it off if a chat card looks cut off or scrolling jumps.

## Settings

| Setting | Default | |
|---|---|---|
| Messages to keep | 30 | The log is cut back to this many messages. |
| Prune in batches of | 10 | Extra messages allowed before a prune. 0 prunes as soon as the log goes over the limit. |
| Lightweight chat rendering | off | Client setting, experimental. |

If Depruner is also active, the GM gets a warning: disable it, or both will delete messages.

## Development

```
npm test
```

The tests stand in for Foundry with a copy of v14's chat delete logic, and check batching, race safety, retries and the number of forced layout passes.

To release: bump `version` (and the `download` URL) in `module.json`, then push a tag `vX.Y.Z`. The workflow attaches `module.json` and `module.zip` to a GitHub release.

## Credits

Inspired by [Depruner](https://github.com/ChasarooniZ/auto-chat-message-pruner) by ChasarooniZ.
