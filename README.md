# dsh-todo-realtime

A host-only DeepSeek Harness bundle that keeps the todo list honest while work is running.

## Requirements

- DeepSeek Harness 0.3.0-rc.x (developed and verified against 0.3.0-rc.4, `standard` agent
  preset with the `todo_write` / `todo_write_plus` tools available).
- No build step and no bundled UI: the plugin is plain ESM. It imports `zod`,
  `@deepseek-ai/schemastery` and `@deepseek-ai/dsh-llm`, which the DSH runtime provides.

## Install

1. Clone this repository anywhere outside `$DSH_HOME` (for example `git clone <url> dsh-todo-realtime`).
2. In DeepSeek Harness open **Plugins → Add plugin** and pick the cloned directory (or, when the
   `plugin_manager` tool is available, call it with `action: "install_bundle"` and `target` set to
   the absolute path of the directory). It links the package into the active profile and activates
   the inserted `todo-realtime` row.
3. New sessions get the pre-step check immediately. Existing sessions keep running and the check
   applies from their next model step.

The plugin is configured by the inserted row in the bundle's `cordis.patch.yml`; edit `config`
there and recompose the plugin (`set_plugin` on its row with `enabled: true`) to apply changes.
Disable it from the plugin list or with `set_plugin` / `remove_bundle`; nothing else is modified.

## What it does

The todo panel reads only the last `todo/write` event: the model writes the list. This bundle adds a
check before every model step. If the recorded list still has unfinished items, at least
`intervalSteps` assistant messages passed since the last todo write (or the last reminder), **and**
at least one non-todo tool call happened since the last reminder, the plugin appends one context
message:

```
<system-reminder>
[todo-realtime] Automatic todo check: tool calls happened after the recorded task list was last written.
Since the last todo/write: 8 tool call(s) — pwsh ×3, read ×2, edit ×2, subagent (2 more since the last check: edit, read).
Recorded list: 2 completed, 1 in progress, 3 pending.
Unfinished items:
1. [in_progress] "..."
...
</system-reminder>
```

The agent is asked to reconcile the list with what actually happened (complete verified work, keep
real active work `in_progress`, rewrite stale items, or clear the list if tracking no longer helps).

It never edits the list itself and never invents progress: only the model's own `todo_write` /
`todo_write_plus` call changes the panel. It does not turn read-only investigation into a claimed
completed task. A reminder only starts a new watch window: with no new tool work after it, no
further reminder is sent until the list changes or tool work resumes.

If the unfinished list is too long for `maxReminderChars`, the items that fit are listed and the
rest are replaced by one `[N more unfinished item(s) omitted here ...]` line, so a partial list is
never presented as complete.

## Configuration

| Key | Default | Meaning |
| --- | --- | --- |
| `intervalSteps` | `1` | Minimum assistant-message count since the last todo write or reminder before a new reminder may be sent. `1` checks at the next model step after any real tool work. |
| `maxReminderChars` | `2600` | Upper bound on the reminder text; unfinished items are listed first and omitted items are counted if the list is long. |

## How it works

- Host-only session projection `todoRealtime` (stateVersion 2): folds `todo/write`, `tool/call`,
  `assistant/message` and its own reminder `user/message` events into plain JSON state. It keeps
  both the totals since the last `todo/write` and the delta since the last reminder, so the reminder
  can say "since the last todo/write: N tool calls (M more since the last check)" without
  double-counting; only the delta gate is reset by a reminder.
- An `agent/pre-step` listener appends a `plugin:todo-realtime` snapshot message.
- No UI, no timers, no network, no subagent interception.

## Verification

- `node --check index.js` passes.
- Pure-logic tests cover: config defaults and bounds, schema validation, the delta counters across
  `todo/write` / tool calls / `assistant/message` / reminder events, no reminder without fresh tool
  work, no reminder when everything is completed or the todo tool is unavailable, `intervalSteps`,
  and the character bound with the omission note for long lists.
- Live: installed with `plugin_manager install_bundle` in the `desktop` profile (`applied`), the
  reminder is injected before model steps and persisted as a `user/message` with
  `source.kind = 'plugin:todo-realtime'` in the session log. Panel/icon rendering in the desktop UI
  was not visually verified (no browser control in this environment).
