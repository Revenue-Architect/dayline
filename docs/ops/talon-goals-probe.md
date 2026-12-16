# Talon 5.40.1 goals across a restart

Can Talon's own goals carry ongoing work from one background run to the next, without Dayline tasks? Checked on 16 December 2026 with Talon 5.40.1 (native frontend, OpenAI Agents backend, `deepseek-flash`) on a scratch `TALON_HOME`.

## Result: no

| Step | Result |
|---|---|
| A chat asks Talon to create a goal with `add_goal` | Stored in `talon.db`, keyed by the native chat key (`d_1797435792065_1d71h0`). |
| Talon restarts | The goal is still there, still active. |
| The heartbeat calls `update_goal` with no chat | `No active chat context`. |
| The heartbeat calls `update_goal` with the chat id shown next to the goal | The id becomes the number `1797435792065`, and Talon refuses with `Goal belongs to a different chat`. |

The heartbeat sees the goal and tries, but a background run cannot write to a goal that belongs to a native chat: explicit chat ids are numeric, native chat keys are strings. So Dayline keeps ongoing work on its own tasks (`tasks` + `watches.task_id`), and **Agent → Overview → Follow-through** says **Dayline tasks**. A runtime that declares the `goals` capability with `background_update` would show **Native runtime goals** instead.

To make the test fair, the background tool surface included `list_goals` and `update_goal` (`openaiBackgroundTools: ["dayline-tools", "list_goals", "update_goal"]`). Dayline's default is `["dayline-tools"]`, and `connect-talon` keeps any list a person sets.

## Rerun it

Use a scratch Talon you can restart, never one with real chats.

1. Start Talon with its own `TALON_HOME` and connect Dayline (`DAYLINE_TALON_AUTOCONNECT=1`). Add `list_goals` and `update_goal` to `openaiBackgroundTools` in its `config.json`.
2. In a chat, ask: *Use your own add_goal tool (not Dayline tasks) to create one goal titled "Probe goal: survive a restart" with description "On your next background run, call update_goal to mark this goal completed with the note probe ok."*
3. Check `select id, chat_id, status from goals` in `TALON_HOME/data/talon.db`.
4. Restart Talon. Turn the heartbeat on at 5 minutes in Agent → Overview, wait for one tick, and turn it off.
5. Read the goal row again, and grep Talon's log for `update_goal`.

If a later Talon completes the goal in step 5, declare `goals` / `background_update` in the Talon adapter and the row changes by itself.
