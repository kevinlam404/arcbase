# Security policy

## Reporting a vulnerability

During the private prerelease, report suspected vulnerabilities directly to the maintainer through the private channel used to arrange your access. If the repository’s Security tab offers **Report a vulnerability**, you can use that form to send a private report.

Include the arcbase version or commit, operating system, Docker version, affected command, and the impact you observed. A minimal reproduction in a disposable project helps with triage. Redact credentials, private source code, and sensitive output, and keep the report private while it is being investigated.

## Workspace and tool access

- Coding tasks use a detached Git worktree. Supported local changes are copied into that worktree, so it can contain project files beyond the last commit. Successful edits are returned as a patch, and the CLI reports the worktree path for review.
- Workspace tools check path confinement. The runtime excludes paths such as `.git`, `.arcbase`, `.env` files, and common key files from the agent’s workspace snapshot.
- The bundled harness restricts commands to approved IDs and requires approval for actions covered by its policy. Review the installed harness configuration before running it with sensitive projects.

## Docker and verification

Project commands run against a disposable snapshot in a Linux container with networking disabled, a read-only root filesystem, a non-root user, and writable temporary filesystems. The container does not inherit the host environment. arcbase tracks its containers and attempts cleanup after commands finish, time out, or are cancelled.

Required checks must pass for the current workspace snapshot before arcbase returns a verified patch. Failed or unavailable checks can block completion.

## Model providers and local data

| Data | Where it goes |
| --- | --- |
| Task, selected project context, tool definitions, and selected tool results | The configured Gemini, OpenAI, or Anthropic API during a live run |
| Provider API key | From the process environment to the configured provider’s authentication header |
| Project snapshots and verification output | The local Docker engine and arcbase runtime |
| Task files and checkpoints | Local worktree and runtime state used for review and recovery |

The provider adapters screen requests for recognizable credentials. This is a pattern-based check, so review the project and task context before sending it to a provider. Provider terms govern how submitted data is handled. [Gemini API terms](https://ai.google.dev/gemini-api/terms) · [OpenAI API data controls](https://platform.openai.com/docs/guides/your-data)

## Supported versions

Report issues against the latest private prerelease build and include its commit or package version.
