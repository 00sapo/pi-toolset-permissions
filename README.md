# pi-toolset-permissions

## Why

Change what your Pi agent may do without restarting the session. Keep routine tools available and ask for approval before sensitive calls.

## Features

- Tool groups with **off**, **on**, or **ask** modes.
- Editable name patterns and custom groups.
- Project, custom-directory, or unrestricted checks for explicit path arguments.
- User confirmation for agent-requested settings changes.
- Per-session settings, saved defaults, and policy sharing with supported pi-subagents child sessions.
- Git and managed SSH tools.

## Installation

```sh
pi install npm:pi-toolset-permissions
```

Open `/permissions` to change settings.

## Core concept

A **toolset** groups tools by name. Before a call runs, the extension checks its explicit path arguments and the matching toolsets. Off blocks; on allows; ask requests approval. A matching on group takes priority over ask and off.

**Permissions are not a sandbox.** Tools run on your machine. Path checks do not inspect shell commands or arbitrary code, and do not prevent an approved command from accessing credentials or the network.

See the [usage guide](docs/USAGE.md) for settings and migration, or the [design notes](docs/DESIGN.md) for implementation details.
