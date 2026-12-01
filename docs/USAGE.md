# Use tool permissions

For Pi users who want to choose which tools can run and when approval is needed.

## Start with the limit

This extension checks tool calls. It does not isolate processes or restrict the operating system.

Path scope checks explicit tool arguments, such as a file tool's `path`. It does not inspect paths inside shell commands or arbitrary code. An approved command can use your machine's files, credentials, and network. Turn off tools you do not trust, or put them in ask mode.

## Choose tool permissions

Open `/permissions`. The shipped toolsets are `read`, `write`, `execute`, `dev`, `subagent`, and `permissions`.

A toolset is a group of tools selected by name patterns. Patterns are JavaScript regular expressions and match without regard to letter case. For example, `^read$` matches only the tool named `read`.

| Mode | Result |
|---|---|
| Off | The group does not allow the call. Another matching group can still allow it. |
| On | The call needs no toolset approval. Path scope still applies. |
| Ask | You approve the exact tool input before execution. |

When several groups match, on takes priority over ask. If only off groups match, the call is blocked. If no group matches, the extension asks whether to allow the call once, add a group, or block it.

The `permissions` group has only off and on. Settings changes already have a separate confirmation, so ask would add a second prompt.

### Screen controls

- `j` / `k`: move through rows.
- `l`: open a group or submenu.
- `h`: go back.
- Space: cycle the selected group's mode.
- In a pattern list: `a` adds, `d` deletes, and `l` or Enter edits.
- `s`: cycle path scope.

## Choose path scope

| Scope | Allowed explicit paths |
|---|---|
| Project | The current project root and its contents. |
| Custom | The project root and saved extra directories. |
| Everywhere | No path restriction. |

The check resolves symbolic links before deciding whether a path is allowed. A symbolic link is a file-system shortcut to another path.

Open **Custom Paths** to add or remove directories. Adding a directory selects custom scope. Switching back to project scope keeps saved directories but makes them inactive. You cannot remove the project root.

## Let the agent request a change

The agent can use the `permissions` tool when its toolset is on. You confirm each change before it is saved.

Available actions:

| Action | Purpose |
|---|---|
| `status` | Read current settings. |
| `request_tool` | Request approval for a particular tool call. |
| `set_scope` | Select project, custom, or everywhere. |
| `add_path`, `remove_path` | Manage extra directories. |
| `add_toolset`, `remove_toolset` | Manage custom tool groups. |
| `set_toolset` | Change a group's mode. |
| `save_defaults` | Use current settings for new sessions. |

A child asking its parent for a change does not grant consent. The parent must request the change and wait for your confirmation.

## Save settings

Each root session has its own settings. Supported child sessions announced by pi-subagents share their parent's policy. This is not a guarantee that every external or detached agent is covered.

Choose **Make these settings default** to save a template for new sessions. Existing sessions keep their own settings.

By default, the template is `permissions.json` in Pi's agent directory. `PI_CODING_AGENT_DIR` selects that directory. `PI_PERMISSIONS_FILE` selects an explicit settings file instead of the usual per-session files.

## Use Git and SSH

The `git` tool runs `git`, `gh`, or `tea` with separate command arguments. The `ssh` tool supports a command that waits for completion or a managed connection you can inspect and stop.

Both tools use host configuration and credentials. Tool permission is not consent to commit, push, publish an issue, or change remote state. Obtain approval for those actions separately.

## Upgrade from a sandbox version

Sandbox execution has been removed. The extension no longer starts an inner Pi, creates mounts or namespaces, or relays model requests.

Old `sandboxes`, `sandbox_mounts`, and `unsandboxed_tools` fields are ignored. Saving settings drops those fields while keeping toolsets and path scope. Sandbox and mount actions no longer exist.

After installing the updated package, reload Pi to load the new code. Editing the repository alone does not update an installed package or stop an existing sandbox session.

## Related documents

- [README](../README.md): purpose, installation, and core concept.
- [Design notes](DESIGN.md): call checks, saved state, and tests.
