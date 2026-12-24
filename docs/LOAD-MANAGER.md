# Load Manager

Many conversations working at once start many type checks, test suites and builds at once. The Load Manager makes these
heavy commands take turns, so the Mac keeps free cores, and can send some of them to your own machines.

It is an optional module, **off by default**: **Settings > Modules > Load Manager**. **Activity > Load Manager** shows what
runs, where, what waits and why.

## What it does

- **Queues heavy commands**: type checks, linters, tests, web builds, browser tests, `forge`, `cargo`, `go` and
  `xcodebuild` started by the agents of any conversation. Other commands run as before.
- **Keeps cores free**: a fifth of them by default, at least one. You can change this number.
- **Never changes a result**: a command keeps its arguments, output and exit code. A test suite may start fewer workers.
- **Fails open**: with no answer from the queue for 45 seconds, commands run on this Mac one at a time.
- **Holds new delegated conversations** while the Mac is busy (24 at most, never under 4).

Below 20 GB of free disk builds run one at a time. Below 10 GB none starts until you free some space.

## Remote machines

Nothing leaves this Mac until you do both of these, each in a native dialog:

1. choose a **connector**, a program of yours that reaches your machines;
2. **allow the project**, a git repository.

A command that uses a private variable stays on this Mac. Apex only uses machines that already run: it never starts one.
What is copied to a machine is decided by your connector: make it leave `.env` files, keys and private documents out.

## Writing a connector

An executable with two verbs.

`connector info` prints one JSON object within 10 seconds:

```json
{"name":"Build machines","machines":[{"id":"one","name":"Machine 1","state":"ready","places":8,"free":8}]}
```

`state` is `ready`, `starting`, `silent` or `gone`. One place is one thread. `unit`, `left` and, per machine, `perHour` are
optional and only shown.

`connector run --job <id> --machine <id> --places <n> --result <file> -- <tool> <arguments>` runs one command from the
current folder, passes its output through, and writes the result file:

```json
{"started":true,"finished":true,"exit":0}
```

- Write `"finished":true` only for an end the machine itself reported. A lost connection is not a result.
- `"started":false` gives the command back to the queue.
- A command lost on the way runs once more when running it twice is harmless. Otherwise it ends with exit code 76 and a
  message.

## Known limits

- A command started by a full path to another copy of `node`, or by a program Apex did not start, does not meet the queue.
- An engine whose sandbox forbids the queue's local socket runs its commands directly.
