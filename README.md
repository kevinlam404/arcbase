<p align="center">
  <img src="assets/arcbase-banner.svg" alt="arcbase" width="750">
</p>

<p align="center">Install and run task-specific AI agent harnesses.</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#development">Development</a> ·
  <a href="SECURITY.md">Security</a> ·
  <a href="docs/arcbase%20docs.pdf">Documentation</a>
</p>

# arcbase

AI models are capable, but to do real work reliably they need the right
tools, context, and limits, plus a way to check the results. Setting all
that up yourself takes time.

arcbase packages it into ready-made harnesses, each built for a kind of
task. You don't have to build your own. Install the one that fits what
you want the model to do, then use it with a model provider.

Each harness defines a domain, tools, guardrails, context, memory, and
verification.

## Today

The first harness is `coding`. It lets models read,
search, and edit a Git project in a separate worktree. Required checks
must pass before arcbase returns a patch for your review.

## Where we're headed

We want to offer harnesses for many kinds of tasks, so you can install
the one you need and get to work.

## Quick start

You’ll need Node.js 24 or newer, npm, Git, and a local Docker engine running Linux containers. Running a task requires a Git repository with at least one commit.

### Install the CLI

Install the included tarball from the extracted private prerelease kit.

```sh
npm install --global ./arcbase-cli-0.1.0.tgz
```

From an arcbase checkout, build and install the tarball with pnpm and npm.

```sh
pnpm install --frozen-lockfile
pnpm package:cli
npm install --global ./dist/arcbase-cli-0.1.0.tgz
```

### Configure a model and verification image

Set `ARCBASE_PROVIDER` and the corresponding API key. Use the exact provider model ID in `ARCBASE_MODEL` and configure both upper-bound token rates listed by `arcbase --help`.

| Provider | API key |
| --- | --- |
| `openai` | `OPENAI_API_KEY` |
| `gemini` | `GEMINI_API_KEY` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `grok` | `XAI_API_KEY` |
| `kimi` | `MOONSHOT_API_KEY` |
| `muse` | `META_API_KEY` |
| `deepseek` | `DEEPSEEK_API_KEY` |

Claude, Grok, Kimi, and DeepSeek use preflight estimates with headroom. arcbase reconciles reported usage after each turn. Grok supports `grok-4.3`, `grok-4.5`, `grok-4.6`, and `grok-4.7`. Grok requires enough budget for its published context window before each call because its visible output limit excludes reasoning and function calls.

Use a local Linux image with Node.js at `/usr/local/bin/node`, pnpm on the image’s `PATH`, and the tooling your project’s verification scripts need. The prerelease kit includes an example Dockerfile for its dependency-free smoke project. Run the build from the directory containing your verification Dockerfile.

```sh
docker build --tag arcbase-verification:local .
```

### Install the coding harness and run a task

Install and run the harness from your Git project root.

```sh
arcbase install coding
arcbase run coding --task "Fix the failing parser test" > verified.patch
git apply --check verified.patch
```

The bundled harness expects `pnpm typecheck`, `pnpm build`, and `pnpm test` in the target project. Review approval prompts during the run. Verification results and the review worktree path go to stderr so stdout can be saved as a patch.

## How it works

```mermaid
flowchart LR
    Install["arcbase install coding"] --> Harness["Installed harness"]
    Harness --> Run["arcbase run coding"]
    Run --> Model["Configured model provider"]
    Run --> Worktree["Temporary Git worktree"]
    Worktree --> Verify["Docker checks and Git diff check"]
    Verify -->|Required checks pass| Patch["Verified patch"]
```

The CLI validates the installed harness before configuring the model. The runtime limits the tools and commands the agent can use, prepares edits in the task worktree, and runs checks against the resulting snapshot. [Security policy](SECURITY.md)

During a coding run, the agent can delegate a focused question to a read-only explorer. The explorer searches the task worktree and returns findings under the same task budget and deadline. The main agent makes the edits and runs verification.

## Development

| Path | Responsibility |
| --- | --- |
| [`packages/core`](packages/core) | Shared harness contracts |
| [`packages/registry`](packages/registry) and [`packages/validator`](packages/validator) | Harness loading and validation |
| [`packages/runtime`](packages/runtime) | Agent loop, tools, policy, context, memory, and verification |
| [`packages/sandbox-docker`](packages/sandbox-docker) | Isolated Docker execution, container ownership, and crash recovery |
| [`packages/cli`](packages/cli) | Installation, execution, and CLI entry point |
| [`registry/harness/coding`](registry/harness/coding) | Bundled coding harness |

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
```

The local `tests/` directory is excluded from Git. Run `pnpm test` if you have the local suite. For packaging or sandbox changes, verify the workflow in a disposable Git project.

## License

arcbase is licensed under the [MIT License](LICENSE).
