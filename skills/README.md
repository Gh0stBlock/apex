# Agent workflow harness (`skills/`)

This folder contains the agent skills used to plan, audit, review, orchestrate and release software with **Claude Code** and **Google Antigravity (Gemini)** inside Apex. They are open-source, generic templates stripped of any private repository details so you can inspect how the workflow works or adapt it to your own repositories.

> [!IMPORTANT]
> These workflow skills automate git, pull request, cloud review, and release actions. They are provided **"AS IS"** at your own risk and are not affiliated with Anthropic, OpenAI, Google, or any cloud host. Always review and adapt them before running against your repositories or production environments. See [../DISCLAIMER.md](../DISCLAIMER.md).

## What is included

| Skill | Purpose | Ready out of the box? |
| --- | --- | --- |
| [`/spec`](spec/SKILL.md) | Plan a feature before writing code: two-pass codebase study, smallest design, state and money-path test matrix, adversarial pre-mortem and external fact check. | Yes (any git repo). |
| [`/audit`](audit/SKILL.md) | Audit a reported bug before writing a fix: failing reproduction test first, real error chain, second pass from scratch, adversarial review of the root cause. | Yes (any git repo). |
| [`/orchestrate`](orchestrate/SKILL.md) | Run several parallel worker conversations inside Apex until each PR merges into your integration branch, monitoring quotas and merging one PR at a time. | Yes inside Apex (uses Apex conversation MCP tools). |
| [`/ship`](ship/README.md) | Cloud-verified PR review loop: written intention, code-computed risk grade (A/B/C), cloud review rounds (Claude Cloud or Google Remote Agents), deterministic pre-push and squash-merge guards. Also ships [`mission-in-cloud.sh`](ship/README.md#a-task-whose-commits-come-back), which runs a whole task in a Claude cloud session and brings its commits back. | Requires a small `ship.config.json` + cloud account setup. See [skills/ship/README.md](ship/README.md). |
| [`/release`](release/SKILL.md) | Production release flow: cut `dev` with cloud gates and local prod build, open a frozen `release/<run> -> main` PR, smoke test the staged build, promote and check the error monitor. | Requires `ship.config.json` and a staged-deploy host (for example Vercel). |

## Typical lifecycle

1. **New feature**: run `/spec` to agree on the smallest design and test matrix, implement the code, then run `/ship` to review in the cloud and squash-merge into your integration branch (`dev`).
2. **Bug report**: run `/audit` to prove the root cause with a failing test before touching code, fix it as a class, then run `/ship`.
3. **Several tasks in parallel**: open a coordinator chat in Apex and run `/orchestrate` to supervise workers, watch account quotas and merge PRs sequentially.
4. **Ship to production**: run `/release` to cut the integration branch, open the release PR, smoke-test the staged build and promote.

## Quick start: install into Claude Code or Google Antigravity

Clone this repository, then symlink the skills you want into your agent skills directory.

### Claude Code (`~/.claude/skills/`)

```bash
mkdir -p ~/.claude/skills
for s in spec audit ship orchestrate release; do
  ln -s "$PWD/skills/$s" "$HOME/.claude/skills/$s"
done
```

### Google Antigravity (`~/.gemini/config/skills/` or Apex's Antigravity profile)

```bash
mkdir -p ~/.gemini/config/skills
for s in spec audit ship orchestrate release; do
  ln -s "$PWD/skills/$s" "$HOME/.gemini/config/skills/$s"
done
```

Restart your agent session (or open a new conversation in Apex) so the new slash commands appear.

## Adapting `/ship` and `/release` to your own repo

`/spec` and `/audit` work immediately with sensible defaults (`baseBranch: dev`, state in `~/.ship/`).

To use `/ship` and `/release` with your own CI, test commands and cloud review environments:

1. Copy [`skills/ship/ship.config.example.json`](ship/ship.config.example.json) to `~/.ship/config.json` (or point `SHIP_CONFIG` at a per-repo file).
2. Fill in your `baseBranch`, `releaseBranch`, lint/typecheck/test commands, and cloud environment settings.
3. Follow the full setup and cloud launcher guide in [`skills/ship/README.md`](ship/README.md).

## Running the harness self-tests

All scripts under `skills/ship/scripts/` have offline unit tests:

```bash
NODE_PATH="$PWD/node_modules" node --test skills/ship/scripts/*.test.mjs skills/ship/scripts/*.test.cjs
for f in skills/ship/scripts/*.test.py skills/ship/scripts/google/*.test.py; do
  python3 "$f"
done
```
