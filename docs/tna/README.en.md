# TNA (task-native agent system)

[简体中文](README.md) · English

People delegate by task, confirm the acceptance contract, answer decisions and review results. Agents do the work in the background. TNA is the control plane: task state, memory, review and scheduling live here. The code is written by one of the agents in a list: the Claude Code, Codex, OpenCode and others installed on your machine, the built-in pi, and optionally the Perimeter gateway. For the design see [technical-design.md (Chinese)](technical-design.md), for the API see [http-api.md (Chinese)](http-api.md), and for the desktop and phone apps see [apps.en.md](apps.en.md). New here? Start with the [usage guide](usage.en.md).

What is done, what is not, and what has not been measured: [PRD coverage (Chinese)](prd-coverage.md).

## Use the coding agents on your machine

Run `npx tna-cli` inside a git repository (once installed, the command is `tna`). The first run finds the agents that are signed in, recognizes your test command, writes a config under `~/.tna`, and opens an address that carries the sign-in. After you sign in, it is exchanged for a 30-day session cookie, so refreshing the page doesn't ask you to sign in again.

With no agent installed, use the built-in pi, described [below](#the-built-in-pi). A team deployment can run work this way too: put `agents` in the config. If you also put `gateway` there, the gateway becomes one agent in the list with the id `gateway`; see [Use with the gateway](#use-with-the-gateway).

| Key | Description |
|---|---|
| `agents.default` / `workspaceRoot` | Which agent is used by default; where each task gets its own checkout of each repository |
| `agents.list[]` | `id`, `kind` (`claude` / `codex` / `acp` / `pi`), `command`, `args`, `model`, `fastModel` (drafting), `planModel`, `models` (the ones you can pick in the interface), `env`, `passEnv`, `prices` |
| `agents.approvalTimeoutMs` / `stallTimeoutMs` | The longest wait for a person's approval (24 hours by default); how long without activity before the run is stopped (15 minutes by default) |
| `agents.sandbox` | `sbx`: the agent and the acceptance commands both go into Docker Sandboxes, see below; `none` by default. An agent without an official template needs `agents.list[].kit` to say which one to use |
| `agents.web` / `auditFile` / `stateDir` | Whether web access is allowed, off by default; the hash-chained audit file; the session state directory |
| `projects[].executor` | The project's default `{ agent, model }` |

- Every tool call is judged first. Between the list in `config/policy.yaml` and the built-in recognition of irreversible actions, the stricter one applies, and what needs a person's approval goes to the inbox. What the rules can't settle is looked at by the filter agent first. By default it uses the default agent's `fastModel`. If none is set, the filter agent is off; unclear steps are then let through as before, and the review card is marked "no filter agent". `models.approvals` switches it to another agent or model, and `off` turns it off. `tna project filter <project> --no-on` disables it for a single project; after that, every unclear step asks a person. **This is a decision layer, not a sandbox**: agents run as the user who started TNA. For code you don't trust, turn on [the sandbox below](#isolation-with-docker-sandboxes).
- When you delegate you can pick the agent and the model. You can also switch halfway: the new agent continues from the existing changes, the contract and the feedback.
- Independent verification uses a different agent by default. With only Claude Code installed, it uses another of its models (opus by default). `models.verifier.different` changes this. When execution and verification use the same model, independent verification of a high-risk task is recorded as unavailable, and the risk level goes up accordingly.
- Some agents don't report cost (Codex, some ACP agents). Their cost is recorded as 0, so a dollar budget has no effect. Give the agent `prices` and cost is worked out from usage. The time budget always applies. When this shows up in a task's usage, the task page, `tna show` and the brief say outright that the cost budget does not limit it.

### The built-in pi

The earliest executor in this repository was built on [pi](https://github.com/earendil-works/pi). Now it is an ordinary agent in the list and takes the same path as Claude Code and Codex: the same policy, approvals, audit, memory, separate checkouts, switching agents midway, parallel versions and sandbox. The engine ships with the package and adds no install-time dependencies.

```bash
tna key openrouter
```

- **Keys.** `openrouter`, `anthropic`, `openai`, `google`, `deepseek`, `moonshotai`, `zai` and `xai` work. The key isn't shown as you paste it. Before saving it, TNA asks the model a real question, and doesn't save the key if that fails. It is kept in `keys.json` next to the database (permissions 600). `tna key` shows what is saved, and `tna key <provider> --remove` deletes one. In scripts, pass it on standard input with `--token -`. When no key has been saved, environment variables such as `OPENROUTER_API_KEY` are recognized too, but pi then ranks after the signed-in agents, so you don't end up paying by usage without noticing.
- **Local models.** If Ollama or LM Studio is running, it is recognized automatically. No key is needed.
- **How to write a model.** "provider/model", such as `openrouter/anthropic/claude-sonnet-5.6` or `ollama/qwen3-coder`. For another OpenAI-compatible endpoint, give `baseUrl` and `keyEnv`; `model` is then the model name on that side. Models newer than this version of TNA still work, and are priced like others in the same family for now. Amazon Bedrock isn't included.
- **Commands can't reach the key.** It is handed to pi's process on standard input and never enters an environment variable, so the commands an agent runs can't read it. The policy also denies agents reading or writing `keys.json` and the sign-in files of Claude Code, Codex and OpenCode. In local mode commands still run as you. To separate them completely, turn on the sandbox: pi's process and the key stay on your machine, and only the commands go into the sandbox.
- **Cost.** Every model call is recorded, and the run stops when the task budget is reached. Local models and custom endpoints have no price, so their cost is recorded as 0; you can set `prices`.

What has been tested for real is a few models on OpenRouter. The other providers and local models have been tested against a simulated service, not one by one.

### Use with the gateway

With both `agents` and `gateway` set, the gateway sits alongside the local agents: you can pick it when you delegate, switch to it or away from it halfway, and it can take part when several agents each do their own version. TNA prepares the workspace and both share it, so `gateway.workspaceRoot` must be the same as `agents.workspaceRoot`. What it changed is re-checked against the policy at the end in the same way, and anything out of bounds is reverted. Gateway runs don't have TNA's memory tools, and autonomy level L1 becomes approving the plan first, then acting. An old config with only `gateway` needs no change.

### Isolation with Docker Sandboxes

```bash
tna sandbox on
```

Install [`sbx`](https://docs.docker.com/sandboxes) (0.48 or newer) and run `sbx login` first. Then hand the agent's sign-in to it for safekeeping with `sbx secret set anthropic` (for Codex, `sbx secret set openai --oauth`): a sandbox can't read `~/.claude` and the other sign-ins on your machine. If you use a Claude subscription rather than an API key, Docker's instructions say to run `/login` inside `sbx run claude`. Whether other sandboxes can then reuse that sign-in is something we haven't verified; the safe choice is to give it an API key. `tna doctor` checks whether `sbx` is installed, whether the version is new enough and whether it works. `--probe` asks the agents on your machine and can't see the sign-in inside the sandbox.

| In the sandbox | Stays on your machine |
|---|---|
| The agent and the commands it runs; this task's checkout | The task ledger, contracts, policy decisions, approvals, the audit log, the credentials used for pushing |
| Acceptance commands, previews and performance comparisons: in separate sandboxes the agent can't reach | The independent verification verdict and the risk assessment |

- **Why `sbx` and not plain `docker run`.** An ordinary container shares the host's kernel. If the agent also has to build images itself, you have to hand over `docker.sock`, which amounts to handing over the whole machine. `sbx` gives each sandbox a microVM with its own kernel and its own Docker. Credentials are injected by a proxy on the host and can't be obtained inside the sandbox, and outbound network access is allowed per domain. Putting these together yourself with `docker run` means writing and maintaining each of them separately. Plain Docker is still used to deploy the team server (`deploy/tna.Dockerfile`).
- Each task's sandbox is deleted when the task ends. The policy still judges every call: the sandbox governs "what can be reached", and the policy governs "whether it should be done".
- Supported on macOS 14+ (Apple silicon), Windows 11, and Linux with KVM. Most cloud hosts have no nested virtualization, so run `tna doctor` before deploying a server.
- Implemented from Docker's public documentation and tested against a simulated `sbx`. **It has not been run on the real `sbx`.**

## Command line

Anything the interface can do, the command line can do too: `tna help` lists everything, and `tna help <command>` shows the arguments. Arguments are generated from the structure of the API, and a test guarantees that every endpoint has a command.

```bash
tna delegate "Rate-limit the login endpoint"
```

- **Starting.** When a command needs the service and it isn't running, it is started in the background automatically. `tna up` / `stop` / `restart` / `status` / `logs` manage that background process. Stopping it loses no tasks; they continue next time.
- **IDs.** The first few characters of a task ID are enough. The 8 characters shown by `tna tasks` can be used as they are.
- **Scripts.** `--json` prints the API's JSON as is, and `--out <file>` writes it to a file (permissions 600). For long text use `--<field>-file <path>`, where `-` means standard input. The whole request body can also be given with `--data '{…}'`. Success returns 0, a refusal or an error returns 1, and bad arguments return 2. `tna wait` waits until the task needs you or ends; failure and cancellation return 1.
- **Accepting.** In a terminal, `tna accept` has you confirm the must-read content item by item. Scripts must name each section with `--inspected`. There is no one-step skip, and an acceptance done this way is recorded as not viewed. Irreversible tasks still need two confirmations.
- **Connecting to a team server.** `tna login https://tna.example.internal` is confirmed in the browser. The command line gets the same session, so it stops working when the browser signs out. In CI, set `TNA_URL` and `TNA_ACCESS_TOKEN`; what it can do is decided by the token's permissions.
- **Connecting to your own always-on machine.** See [Run it on an always-on machine](#run-it-on-an-always-on-machine): `tna login https://… --pair <pairing code>`.
- **Agents can't use it.** The policy refuses to let an agent run `tna`, and the command line itself refuses to run inside an agent's process: accepting and granting can only be done by a person. These two barriers stop casual calls. To guard against deliberate circumvention, turn on the sandbox.

## What it didn't tell you

`tna tonight` (experimental): while you're away, a few people who have never seen this product come and use it. The problems they hit are fixed in a copy, and then someone else who doesn't know about the fix walks the same route. What still isn't smooth isn't shown to you. Nobody is there to say yes, so irreversible commands are never run, unclear ones are judged by another model, and if that isn't sure the step is skipped. Only Claude Code is supported for now. With real models it has run only once, on one open-source to-do app: 3 people hit 4 snags, and all 4 were fixed and walked through by someone else, in about 11 minutes for the equivalent of $3.5. `tna morning` goes through before and after one by one. What you keep is committed to a separate branch, and what you drop means more of the same won't be shown to you again.

`tna decided` lists what the agent settled for you, each with the results of really running it before and after the change. One line answers everything: Enter accepts them all; `2` changes item 2 to the other option on the list; `2 use the pre-discount price, 4` says what you want yourself. What you changed is put together as a passage for the agent that writes the code. After it makes the change, running the command once more checks only those items.

- **Asking automatically.** `tna guard --ask` installs it into Claude Code, which then asks you with its own selection box every time it finishes. Changed test expectations are also handed to this step to be judged against your own words, and are no longer blocked separately. Skipped and deleted tests are still sent back.
- **Where the request comes from.** By default it takes the most recent session recorded by the prompt hook. Without the hook, use `--asked "what you said at the time"`.
- **Whose model it uses.** The sign-in of the first installed agent; on Claude Code it uses Sonnet. `--model` picks another. The change and the surrounding source code are sent to it.
- **Where it is recorded.** What you agreed to is in `.tna/decisions.jsonl`, which travels with the repository; committing it is recommended. How far you have read and the list of unanswered items are only in `.git/tna/`.
- **Scripts.** `--json`; it exits with 1 when something is unanswered and 2 when the check couldn't be done.

## Record of end-of-turn checks

Once `tna guard` is installed, `tna check --stats` shows how many turns were checked in the last 30 days and how many needed nothing from you (`--days`, `--json`). The record is kept only in this repository's `.git/tna/`.

Compared with the PRD's "zero-attention tasks" share, it counts finished turns in which the agent changed code, not tasks auto-accepted by policy. It counts only the turns where the hook didn't come to you (everything else is left out), so it is only a lower-bound proxy. The server's metrics are computed separately.

## Sessions you open yourself get memory too

Run `tna guard` in the repository. After that, while the local TNA is running, Claude Code sessions you open yourself get the memory recorded for this project. The one-line note at the start of the session contains a manifest ID: `tna context show <manifest ID>` shows what was included, and `tna context remove <manifest ID> <memory ID>` leaves that memory out from then on.

- TNA isn't running, or the repository isn't registered: nothing happens. The service is too busy and doesn't answer within about four seconds: the session starts as usual, with only a note that memory wasn't included this time.
- At most about ten thousand characters (Claude Code's limit). What doesn't fit is listed by title only, and the agent opens it with a command. If the titles don't fit either, it says how many more there are, and the agent searches with a command.
- If you have paired with another machine of your own using `tna login --pair`, that machine is asked. Signing in to a team's TNA doesn't ask it by default; it is asked only if you add `--sessions` when signing in. With neither, the TNA running on this machine is asked. When asking elsewhere, the project is identified only by the repository's origin: paths on the two machines don't count, and a checkout without an origin isn't asked about. If that machine can't be reached or the sign-in is no longer valid, the session starts as usual, with only a note that memory wasn't included this time.
- When asking elsewhere, what is sent is the repository's origin, the session ID and how the command line is invoked on this machine. Paths and code aren't sent. Every repository with `tna guard` installed sends this, including ones that machine hasn't registered, which is why a team's TNA has to be turned on by you. To stop, run `tna logout`.
- Claude Code only.
- Don't want it: `tna guard --no-memory`.

### An inbox item when a finished turn needs a look

After the same Stop hook finishes its check, if the result has something for you to look at, one item is recorded in your inbox. You can see it on your phone and on other computers:

| Result when the turn ends | In the inbox |
|---|---|
| A test's expectation was changed, and it is still changed after one round back | An item for you to look at, with a reminder |
| Some changes have no test watching them | A notice that doesn't disturb you |
| Checked with no problem, couldn't be checked, or still being fixed | Nothing is recorded |

- For items you need to look at, one batch of changes takes only one item. It goes away by itself only when the problem is really gone: the change was undone without being committed, or further edits cleaned it up. If, after it was reported, you switched branches, rolled back commits or stashed changes, not seeing it in front of you doesn't mean it is gone, so the item stays until you click it (changes moved away with a patch or by copying files can't be detected). What was committed without anyone looking also stays: later turns only check new changes. For notices, a session keeps only the latest one. Once you have looked, click "Seen" or run `tna session done <ID>`: the same batch of spots isn't raised again. A different batch, or the same thing done again after being undone without a commit, is raised again. Problems that can't be pinned to one spot (tests not passing, something you settled having changed) are raised every time. During quiet hours it goes into the digest. With `--ask` installed, that asks you first; an item is recorded only if it stopped without making the change and without getting your answer. Items not looked at for two weeks are no longer shown.
- It isn't a task: the code is on the machine where you opened the session. TNA can't see it and doesn't verify it. There is no contract, evidence or acceptance, and it doesn't count toward metrics. For details, run `tna check` in that repository.
- Only these are sent: the repository's origin (plus the checkout path, for a local TNA), the session ID, the one-line result, fingerprints of those spots (hashes mixed with the session ID, used to recognize what you've seen), the branch name and the machine name. Code and conversation aren't sent. Only you can see it (reading the inbox with your access token shows it too).
- Which TNA is used is the same as for memory: if you paired, or added `--sessions` when signing in, it is reported there; otherwise it is reported to the one running on this machine. With none, nothing is reported. If that machine can't be reached for the moment, the report is sent the next time a turn ends, and only to the same machine.
- A session in progress isn't in the inbox; for that part, look at Claude Code's own session list. Claude Code only.

Run on the real Claude Code 2.1: for the same question, it answered correctly with the service running, and said it didn't know with the service off.

## Run it on an always-on machine

To have your phone, laptop and desktop see the same inbox and the same memory, put TNA on a machine that is never turned off (a small box at home, or your own cloud host) and have every other device connect to it.

On that machine:

```bash
npx tna-cli ~/code/myapp                       # register the repository and start
tna remote set proxy --url https://tna.example.com   # listen on loopback only; your own reverse proxy or tailscale serve brings traffic in
tna device pair                                # a QR code for the phone to scan; a pairing code to show another computer
```

On another computer:

```bash
npx tna-cli login https://tna.example.com --pair ABCDE-23456
tna inbox                                      # from now on, commands ask that machine
tna guard                                      # install once in each repository: Claude Code sessions opened by hand here get that machine's project memory
```

- This computer is registered as a device, and the credential stays only in `~/.tna/remote.json` (permissions 600). `tna device list` shows it, and `tna device remove <id>` revokes it at once. After 30 days without use it has to be paired again. `tna logout` goes back to the local machine, and if that machine can be reached it also removes this computer there.
- The address must be https. The repository on that machine must have the same origin as the one here for memory to match up.
- Work handed off with `tna delegate` runs on that machine by default, using the agents on that machine and their sign-ins. To have an agent on this computer do it, see the next section. Sessions opened by hand on this computer get memory, and when a finished turn has something for you to look at, [an item goes to the inbox](#an-inbox-item-when-a-finished-turn-needs-a-look). Sessions in progress aren't in the inbox.
- Tested on a single machine through an https reverse proxy. Tailscale Serve and two real machines haven't been tried yet.

### Connect the agents on this computer

The always-on machine is often a small box, while your Claude Code and Codex subscriptions are signed in on the computer you use every day. A computer that only takes work doesn't need to sign in. Get a pairing code on the always-on machine, then run one command on this computer:

```bash
tna runner https://tna.example.com --pair <pairing code>    # stays running; Ctrl-C disconnects. Afterwards just run tna runner
```

On a computer where you have already run `tna login`, just run `tna runner`.

It finds the agents installed and signed in on this computer (Claude Code, Codex, OpenCode, Gemini CLI, Goose) and reports them to the always-on machine. After that, choosing "Run by" on any device shows a few more entries, such as `Claude Code @ macbook` (id `claude-at-macbook`). On the command line it is `tna confirm <id> --executor '{"agent":"claude-at-macbook"}'`.

| | Where it happens |
|---|---|
| The agent's work (reading and writing files, running commands) | On this computer, in a workspace under `~/.tna/runner/workspaces/` |
| Whether each step may be done | On this computer, by the policy that ships with the package; what needs a person's approval is approved in the inbox |
| The after-the-fact re-check of paths that must not change, acceptance commands, independent verification, review and delivery | On the always-on machine, on the same path as work done by its local agents |

- **The connection is made by this computer** (long polling), so it works behind a router, and the always-on machine doesn't need to be able to find it.
- **The workspace here looks the same as the one on that machine**: `git log` and `git blame` show the repository's real history, HEAD is the same commit, and `git status` shows this task's changes so far. History is kept once per repository on this computer (`~/.tna/runner/history/`). It is downloaded in full the first time, and after that only the new part is fetched. Tasks share it, so it doesn't take up space twice.
- **The workspace content is sent over before the run starts, and the changes are handed back when it finishes.** What travels is a git bundle carrying only what the other side lacks. Files ignored by `.gitignore` aren't sent: each side uses its own installed dependencies, and the `setup` command configured for this repository on the always-on machine runs once when the workspace here is first created.
- **Its credential can only take work and hand work back.** It is stored in `~/.tna/runner/login.json`, and appears in the device list as a separate entry, "Computer that takes work". Even if an agent reads it, it can't approve, can't accept, and can't sign in to anything else.
- **When this computer also still holds a `tna login` sign-in, that one can approve and accept.** The policy keeps agents from reading the sign-in files in `~/.tna`, but it does so by looking at how a command is written, and it can't stop someone set on getting around it (by writing a script to read them, for example). So on a computer that only takes work, use the command with the pairing code above, or run `tna logout` first. For harder isolation, create a separate system user for `tna runner`.
- **Disconnected**: those entries in the list are marked "not connected". Work handed to it then fails after waiting 30 seconds, with the reason, and goes to the inbox, where you can retry or switch agents. If the connection drops for more than 1 minute in the middle of work, the run counts as lost and TNA restarts it by itself; the half-done changes from that run on this computer aren't kept. On Ctrl-C or closing the terminal window, half-done changes are handed back first. When `tna runner` is killed, there is no time to stop the agents, so the next start first stops the ones left over from last time.
- **Changes can't be handed back** (it stays unreachable, or that machine can't take them in): they are saved separately as `~/.tna/runner/undelivered/<run ID>.bundle` and kept for 30 days. The output of `tna runner` says how to get them out.
- **A command that needs approval is too long** (over 16000 characters): the inbox shows only the beginning and says how long it is in total. If you aren't sure, reject it.
- **The always-on machine restarts**: work on this side carries on. When that machine comes back up, the run is picked up again by the same run ID, and the work is handed back as usual when it is done.
- `tna runner --name <name>` changes the machine name (the hostname by default). `tna runner --leave` stops taking work, removes the machine from the list and invalidates the credential along with it. Removing it in the always-on machine's device list does the same, and the one that is running exits by itself. Tasks that already chose it aren't quietly moved to another agent: they fail and go to the inbox, saying which machine is missing. When a task ends, the workspace on this side is deleted with it.
- A computer can run only one `tna runner`. Several computers belonging to the same person each take their own work and don't affect one another.
- Only an admin can connect a machine: a connected machine receives all the work handed to it within this team (prompts, the whole workspace, the `setup` command), which is the same thing as a self-hosted CI machine.

Costs, and what isn't done:

- The agents on this side don't have TNA's memory retrieval tool; memory is written into the prompt as before.
- History is only the one line going back from the starting commit: other branches and tags aren't brought over. Not getting the history (a dropped connection, repository history over 2 GB, the other machine timing out while packing) doesn't count as a failure. The workspace for that round has only a snapshot, the output of `tna runner` says so, and it is filled in the next round once the history arrives.
- A connected machine gets the whole history, including things later deleted from the code. That is one of the reasons only an admin can connect one.
- Step-by-step approval (L1) becomes approving the plan first here, the same as with the gateway executor.
- One sync of workspace content is capped at 48 MB (compressed, not counting ignored files; history is counted separately). Over that, it fails and says why.
- The built-in pi doesn't go through this path. Docker Sandboxes isolation exists only on the always-on machine; the agents on this side run directly on this computer.
- Acceptance commands run on the always-on machine, so that machine has to be able to install this repository's dependencies. That machine itself also needs at least one working agent (the built-in pi with one key is enough) to start at all: drafting contracts and independent verification are done there.
- Walked through with real `tna` processes on a single machine (pairing, connecting, handing off work, verification, sending for review, disconnecting). Two real machines and the real Claude Code haven't been tried yet.

## Run the demo

```bash
npm run tna:demo
```

No Docker, network or credentials are needed: mock model → model gateway → gateway → TNA, with five real git repositories created in a temporary directory (four sites and one API gateway). The terminal prints the address, the token and the user name `lin`. After starting, it delegates one cross-repository requirement and one single-repository bug through the public API, and records a few memories. All the data in the database comes from running the real flow. Ctrl-C ends it and deletes the temporary directory.

Suggested route: confirm the requirement's contract (click "Drop" on the legacy campaign page) → answer the version-conflict decision for the admin console → review the combined result → correct the old tracking convention in the context manifest and watch only the shop subtask rerun → accept.

The mock model only knows the demo scenario. Any other task you type in only adds a line to `CHANGES.md`. Only obvious greetings and questions are treated as chat. If it gets that wrong, click "Create a task anyway" on the result.

| Variable | Purpose | Default |
|---|---|---|
| `PORT` | Listening port | 8788 |
| `PERIMETER_TOKEN` | Sign-in token | Randomly generated |
| `TNA_DEMO_DELAY_MS` | Delay for each step of the mock model | 3000 |
| `PERIMETER_DEMO_REAL=1` | Connect a real model gateway | Off |

For real models, use any OpenAI-compatible endpoint. Execution and verification must use two different models:

```bash
PERIMETER_DEMO_REAL=1 TNA_DEMO_UPSTREAM_URL=https://<endpoint>/v1 TNA_DEMO_UPSTREAM_KEY=<key> \
PERIMETER_MODEL=<executor model> PERIMETER_VERIFIER_MODEL=<verifier model> npm run tna:demo
```

Usage is billed by `TNA_DEMO_PRICES=input,output,cache-read` (US dollars per million tokens); left empty, it is 3,15,0.3. If you already have a model gateway, use `PERIMETER_MODEL_GATEWAY_URL` and `PERIMETER_MODEL_PROXY_TOKEN` instead. **The demo gateway doesn't isolate the commands agents run.** Run it on a throwaway machine or in a container.

Real models have completed the full loop once (two low-priced reasoning models, the demo repositories): drafting two contracts, three subtasks in parallel, independent verification, a rerun after a memory was corrected, then accepting and pushing four branches. That round made 65 model calls in total, and the provider actually charged about 0.025 US dollars. A few things to know:

- Reasoning models count their thinking toward the output limit, which is why the limit for drafting and verification is 16000 tokens. When the endpoint's balance can't cover the limit, it returns 402; the contract page states the reason and offers a generic template.
- The model gateway's egress check blocks strings that look like real keys, including fake tokens made up in tests. A retry after a block gets a brand-new workspace.
- Frontier models haven't been run through the full loop.

## Interface

The left sidebar holds all tasks, grouped as "Needs you / In progress / Finished". An orange dot means a task is waiting for you, and clicking it takes you straight to the page you need (review, contract or task). The content and order of "Needs you" match the inbox and are sorted by the server. Subtasks are folded into their parent task and appear on their own only when the inbox names them.

The left side of the task page is the process: what you asked for and the key milestones. Intermediate steps are folded into one line and shown only when you open them. Failed evidence and independent verification that didn't pass aren't folded. What you need to do is docked above the input box at the bottom. A message sent from the task page is added to this task by default; only when you switch to "Something else" is it decided afresh where the message belongs.

| Key | Action |
|---|---|
| ⌘K / Ctrl+K | Search tasks, pages and actions |
| ⌘B / Ctrl+B | Hide or show the sidebar |
| C | Delegate a new task |
| 1–9, ↑ ↓ | Select a decision option; only Enter submits, because a decision can't be undone |
| J / K | Move up and down in a list; on the review page, go to the previous or next item |
| A / R / E | Review page: go to "Accept" (only Enter counts, and if something is still unread it takes you there) / write a change request / expand or collapse all evidence |
| Enter / Shift+Enter | Send / new line |

**Settings.** The settings icon at the bottom left of the sidebar (or search "Settings" with ⌘K) lets you choose the language, the color (Graphite, Ocean, Forest, Dusk, Amber, Rose), the appearance (System / Light / Dark) and whether to use frosted glass. The choices are stored on the server and follow the person, so they are the same on another computer. When the system has "Reduce transparency" or "Increase contrast" turned on, or the browser doesn't support background blur, it switches to solid panels automatically. Risk colors, the orange for "waiting for you" and chart colors don't change with the theme.

**Language.** Chinese or English, following the browser by default; you can also switch at the top right of the sign-in page. The interface, system-generated messages and history all follow it. What is stored in the database is still the Chinese original, and changing the language doesn't change the data. Content written by people and agents (task titles, criteria, feedback, reports) isn't translated; agents write in the language the task's goal is written in. The `message` of an API error is also still in Chinese.

**Notifications.** When the tab is in the background, new decisions, reviews and exceptions pop up as system notifications, and clicking one takes you straight to that item. When many arrive at once they are merged into one. This needs the browser's permission and can be turned off in settings. Once installed as an app, the icon shows the number of items waiting.

**Install as an app.** When you open it in Chrome or Edge, settings has "Install". Once installed it is a standalone window (https is required, except for local addresses). You can also use the [desktop app](apps.en.md#desktop-app), which includes Node.js, so you don't have to start anything in a terminal first.

**Review.** The first screen answers whether you can accept. The facts follow, and you go to whichever one you click. What wasn't verified is as visible as what passed. For interface changes you can slide left and right to compare before and after. You can leave a comment by drawing a box on the picture, clicking a paragraph of a document or a line of the diff. The position is passed to the agent doing the rework, and the new version shows whether that comment was addressed. "How to check it yourself" gives steps you can copy, and "Live preview" runs the version sent for review so you can click through it. Tasks of the same kind can go through "Review on one card": identical changes are read once, and differences are listed item by item. Screenshot comparison, performance comparison and live preview need `preview` / `perf` configured for the repository first. When `tna add` recognizes a common dev server or static pages, it proposes a config, which is written once you confirm.

**Take over.** When you access it on your own machine in demo mode, taking over shows the workspace path. You can copy the `cd` command, or open it directly in VS Code, Cursor, Zed or JetBrains. When you're done, click "Done, submit result"; it goes through the same checks and review as an agent's work.

**Voice.** When the browser supports it, there is a microphone next to the input box (https or a local address is required). Recognition is done by the browser, and most browsers send the recording to the vendor's servers; the first use shows a notice first. The recognized text only lands in the input box and is never sent automatically.

**Phone.** The [phone app](apps.en.md#phone-app) is the first choice. A browser alone works too: after you turn on "Push to this device" in settings, you receive notifications even with the page closed. On an iPhone, "Add to Home Screen" first. The phone suits decisions and low-risk reviews: R2 and R3 tasks can't be accepted on a phone (nor in a batch), and the page gives you a link so you can review them on a computer first. Requesting changes, rejecting and answering questions work as usual. This is only a limit in the interface, not a security boundary: the server can't tell what device you're using. Narrowing a window on a computer doesn't trigger it.

**Trace.** "Trace" in the icon strip on the right of the task page answers three questions: where the time went (how much went to waiting for people, the model, tools and the queue), when each step started and how long it took, and which step went wrong. Long gaps with no step running are narrowed by default and marked; click "True scale" to restore them. A requirement gets one lane per subtask. "Export" gives the OTLP JSON and the trace ID; the model gateway's audit log has the same ID.

**Observability.** "Observability" on the left shows the overall picture over a period: run slots, the queue, errors, actions blocked by policy, the time each kind of step takes, and (for admins) API latency. When there are local agents but no filter model, the top of the page says so: "No filter model is set up: unclear commands are recorded, not stopped." "Verify" recomputes the hash chain of the event log and points out the first entry from which it stops matching.

**Metrics.** Each team's multiple against its own baseline, the weekly trend and the target line, and all the metrics in PRD §11. Each one states its definition, numerator and denominator. With no data it says "No data yet". A multiple needs all of the following, and "Not calibrated" says which is missing: the locked baselines of all teams add up to 200 records; the team's own baseline has at least 30; at least 5 requirements are past their observation period with recorded viewing time; and time spent outside TNA is recorded for every requirement counted, or in two-week stretches that cover the whole period. Meetings, offline talks and watching over work don't show up on their own: record them on the Metrics page after picking a project, or run `tna outside-time add`. The system can't verify those hours, so the total recorded outside TNA is shown next to the multiple.

**Admin.** Tokens, baselines and size re-checks, billing, outgoing webhooks, audit and export. Ordinary members see only their own tokens. Project owners also get members and baselines. The rest is for admins only. Members and owners are changed in the config file; the page is read-only.

**Interruptions.** In settings you can set your daily limit lower than the admin's, and set quiet hours and digest times. Once you reach the daily limit, only R3 (irreversible) items and commands the agent is waiting for you to approve still interrupt you. The rest go into the digest by importance, with a count of how many are waiting and how many of those block other tasks. A release waiting for your confirmation counts as R3. A command waiting for approval shows the risk of that command itself. During quiet hours you're still told about irreversible confirmations and things that block other people.

**When nobody answers.** By default the agent's questions wait for you. The recommended option is used only if autonomy is L2 or higher, neither the question nor any option mentions something that can't be undone or a loosened check, `models.irreversible` is configured, and that model says the recommended option can be undone. Even then it waits 30 minutes from when you first open the inbox or the task and actually see the question. If you never look, it keeps waiting. That model can't be the one doing the work or the planning, and both must be written as full names with a version. An alias such as `sonnet` can't be told apart, so the question waits for you. Once you leave a message on the task, nothing is chosen for you: pick an option, or choose "Follow my message" (`tna task follow <task> <request>`). A task where the system chose this way is never auto-accepted, and the review page says in a separate block that no person approved it.

**Calibration.** While a project has an active L4 (auto-accept) grant, a change with a planted defect is sent out every 30 days by default, to see whether the verifier and people catch it. The verifier's samples really call the model. Project owners can change the interval under Calibration in Knowledge, or enter 0 to turn it off. If it is off, runs less than once every 90 days, or covers only the verifier or only people, the Autonomy grants section of the cockpit keeps saying so. You can start one by hand at most once an hour. The spot-check rate for L4 is at least 5%.

**Context manifest.** Memories are picked for the task: organization rules, pinned ones and those that match the task are given in full, and each of the rest as a one-line title that the agent opens itself. Anything that doesn't fit in full is also reduced to its title. The manifest says why each item is there, and whether it was opened and read, the agent said it used it, or it wasn't seen being used. A line in the index doesn't mean it was used, and whether a real model opens the right line hasn't been tested yet.

**Knowledge.** Contract templates, Import conventions, Skills, Loading policy and Calibration each have a tab, maintained by the project owner. For a new project, go to "Import conventions" first to scan the repository and confirm the entries to keep. For a kind of task you have done a few times, use "Save as template" on the contract in the task page; next time you can confirm in the inbox once you have read the content. "Calibration" mixes fake tasks with known defects into the review queue and tells the person right after they decide. It is off by default in projects without an auto-accept grant; tell the team before turning it on.

Apart from settings, the interface saves no state and writes nothing to browser storage: the sidebar's collapsed state and drafts aren't kept after a refresh.

## Deploy the server

```bash
npm run tna -- /etc/tna/tna.yaml      # or set TNA_CONFIG
```

See the example in [config/tna.example.yaml](../../config/tna.example.yaml). Start the model gateway and the Perimeter gateway first, then TNA. The config is strictly validated at startup: unknown fields and missing environment variables both make it exit with an error at once. On SIGTERM / SIGINT it stops HTTP, the scheduler, the executors and the database, in that order.

**Customers who don't trust each other must not share a server**: local agents and acceptance commands run as the service's system user and can read the whole database. Teams inside one company that trust each other can share one. See the [tenant isolation review](isolation-review.en.md).

### Sign in with company accounts

Add `oidc` under `auth` (see the example in the config file), and register the callback address `https://<your domain>/auth/oidc/callback` with the IdP. The mapping from groups to tenants still uses `groupTenants`; the IdP has to put groups into the id_token. For sessions to outlast the id_token's lifetime, the IdP has to be willing to issue a refresh token (most need `offline_access` added). Tested only against a local fake IdP; never connected to a real one.

### Let other agents delegate to TNA

Create one under "Admin → Tokens", then configure it for each tool. A token can only delegate, comment, answer multiple-choice questions and request changes. Acceptance is still yours.

```bash
# Claude Code: remote HTTP
claude mcp add --transport http tna https://tna.example.internal/mcp --header "Authorization: Bearer $TNA_ACCESS_TOKEN"
```

```toml
# Codex: ~/.codex/config.toml, over stdio
[mcp_servers.tna]
command = "tna"
args = ["mcp"]
env = { TNA_URL = "https://tna.example.internal", TNA_ACCESS_TOKEN = "tna_tok_…" }
```

```json
// Cursor: .cursor/mcp.json
{ "mcpServers": { "tna": { "url": "https://tna.example.internal/mcp", "headers": { "Authorization": "Bearer tna_tok_…" } } } }
```

`TNA_URL` must be https except on the local machine. The three snippets above follow each tool's public config format. In this repository the protocol has been tested only with a hand-written MCP client, and nothing has actually been run in these three tools.

### Billing

Once unit prices are set in `billing`, "Admin → Billing" lists by month the reviewer seats (people with a review action that month) and the accepted requirement points, downloadable as CSV or JSON. Model costs of rework and failed tasks are listed but not charged. Requirements that were accepted and then had a defect within 14 days are credited back. **No payment provider is connected. Nothing is charged and no invoices are issued.** Reaching 80% and 100% of the budget puts a reminder in the admins' inbox.

### Full tenant export and verification

Download the NDJSON under "Admin → Audit and export", then verify it offline:

```bash
tna verify-export tna-export-2026-01-31.ndjson
```

Personal memories aren't included; only their count is reported. Each person exports their own from the Memory page.

## Configuration reference

| Field | Description |
|---|---|
| `server.host` / `port` | `127.0.0.1:8788` by default |
| `server.allowedOrigins` / `allowedHosts` | Production must give exact https origins |
| `server.publicUrl` | Optional; used for the task links written into PR bodies and issue comments |
| `db` | Path to the SQLite file; relative paths are resolved from the config file's directory (the same goes for other paths) |
| `policyFile` | `config/policy.yaml` by default; it should be the same file the gateway uses |
| `tenants[].id` / `admins` / `projects` | Tenants and projects |
| `projects[].owners` / `members` / `aliases` / `taskTypes` | Members and routing. `aliases` should list every name people use in conversation (including each site's name); otherwise, with several projects, you are asked to name the project |
| `projects[].templates[]` | Contract templates, at most one per task type; see the example config for the format. They can also be saved, edited and disabled in the interface |
| `projects[].defaults.budget` / `autonomy` / `maxAutonomy` | Default budget (minutes, dollars, number of interruptions) and autonomy |
| `repos[].id` / `source` / `checks` | Repository ids are globally unique; `source` is a git repository on this machine; `checks[].command` must be a command the policy allows directly. At most one repository globally may have no `source` |
| `repos[].github` | Optional, see [Code hosting, requirement tools and releases](#code-hosting-requirement-tools-and-releases). `repo` (owner/name), `tokenEnv`, `base` (defaults to the repository's default branch), `apiUrl` (Enterprise), `mergeIsRelease` (`true` means merging into the target branch is going live; can't be set together with `release`) |
| `repos[].release` or `projects[].release` | Optional. `label`, `command`, `checks[]`, `passEnv[]`, `timeoutMin` (30 by default); the one on the repository takes precedence |
| `projects[].requirements[]` | Optional. `id`, `provider: github` (`repo`) or `linear` (`team`, the team key such as `ENG`), `tokenEnv`, `label` (`tna` by default), `pollMinutes` (5 by default), `states` (Linear state names: `working`, `review`, `accepted`, `cancelled`), `apiUrl` |
| `repos[].setup` / `preview` / `perf` | Optional, used for review evidence; see the example config for the format. One checkout from before the change and one from after are made in a temporary directory and run there. The commands must be allowed by the policy, and previews may only listen on loopback. Screenshots use Playwright or the local Chrome / Chromium / Edge (`TNA_BROWSER` can give the path); with none of them it is recorded as unverified |
| `previews` | For live previews: `max` (how many at once) and `idleMinutes` |
| `push` | Phone push: `subject` (mailto or https), `privateKeyEnv`, `includeTitle`. Generate the private key with `tna push-key`; after changing the key, every device has to turn the switch on again |
| `auth` | `mode: demo` (`tokenEnv`, `tenant`, loopback addresses only) or `mode: production` (`issuer`, `audience`, `jwksUrl`, `groupsClaim`, `groupTenants`, and optionally `oidc`: `clientId`, `clientSecretEnv`, `redirectUri`, `scopes`, `sessionHours`, `endpoints`) |
| `gateway` | Can be set together with `agents`. `name`, `model`, `url`, `workspaceRoot`, `backend: local`, `serviceActor`, `credentials`, `stallTimeoutMs`, `prices` and so on |
| `models.executor.model` | Name of the executor model |
| `models.drafter` / `attribution` | Optional; `baseUrl`, `tokenEnv`, `model`, `prices`, `stream`, `timeoutMs` |
| `models.approvals` | The filter agent. Same format as above, or write `{ agent, model }` to use a signed-in agent; `off` turns it off. Only local agents use it; the gateway makes its own decisions |
| `models.irreversible` | The irreversible-action review: at submission, a model reads the diff and the commands that were run again, looking for irreversible actions the rules miss. Same format as above. A cheap small model is enough, ideally not the one that did the work; `off` turns it off. It can only raise the risk. If it is set up but can't finish, the task isn't accepted automatically. It also decides whether an unanswered question may go ahead with the recommendation (see "When nobody answers"), and for that it must not be the model doing the work. With local agents it uses the default agent's `fastModel` by default, and is off if none is set |
| `models.verifier.different` | Required; the model must differ from the executor model. `same` is optional |
| `webhooks.<name>` | `secretEnv` (value of at least 16 characters), `tenant`, `project`, `kind` (`generic` by default, `github`, `linear`, `alertmanager`, `sentry`) |
| `scheduler` | `slots`, `interruptLimit`, `askLimit` (the most times per person per day to ask when it isn't sure where a message belongs, 5 by default), `requireTwoPeople`, `checkTimeoutMs`, `modelTimeoutMs`, `counterMs` (how long each submission spends breaking the code on purpose to see whether the checks notice, 60000 by default, 0 = off), `baseline` (run the checks on the starting point before work begins and ask about any that already fail; on by default, `false` = off), `sweepMs` |
| `billing` | Optional. `currency`, `seatPrice`, `pointPrice`, `monthlyBudget`, `alertAt`, `hourlyRateUsd` (hourly rate of a person's work) |
| `outbound` | Optional; without it there are no outgoing webhooks. `hosts` (exact hostnames, open to every tenant), `tenantHosts` (`{ tenant: [hostnames] }`, only for that tenant), `signingKeyEnv` (value of at least 32 characters), `allowPrivate` |
| `schedules[]` | `id`, `tenant`, `project`, `title`, `everyMinutes` or `daily` + `timeZone` |

Secrets are written only as environment variable names (`*Env`). In production mode a user's identifier is `issuer|sub`, and `owners` / `members` / `admins` must be written in that format.

## Code hosting, requirement tools and releases

None of these is required: without them, delivery ends at the `tna/<task ID>` branch in `source`. Connection status, the latest sync and errors are on the "Integrations" page of the interface, where owners and admins can retry at once.

**GitHub delivery.** After acceptance, the commit is pushed to `source` first, then the same commit is pushed to GitHub and a PR is opened. The body lists the verdict for each acceptance criterion, the risk, the independent verification verdict and what wasn't verified. On failure the task is still accepted, and you can retry or give up in the inbox. It never force-pushes: if the remote branch of the same name has other content, it stops and asks a person. The token needs read and write access to code and PRs. When the change touches `.github/workflows` it also needs the workflow permission. Without permission to read check results, the only loss is that CI status isn't visible. The token is handed to git through an environment variable and never enters command-line arguments, logs or `.git/config`.

**PRs and CI.** Checked every 1 to 15 minutes (the longer without activity, the slower); a webhook with `kind: github` makes it faster. New commits that appear on the branch after the review are flagged on the task page.

**Releases.** Once the branches under a requirement are all in place (with GitHub, once the PRs are all merged), `checks` run in a clean checkout of the commit to be released. After they pass, it waits for two confirmations from a person and then runs `command`. With `scheduler.requireTwoPeople` on, they must come from two people. If the service stops, or the command is interrupted or times out, halfway through, it isn't rerun; a person looks at production and draws the conclusion. `command` and `checks` run directly on this machine as the TNA service, with no isolation, and should come only from a trusted config file. With no `release` configured, merging doesn't count as going live. For a repository that deploys on merge, set `mergeIsRelease: true` under `github`. Otherwise the person who delegated the task or a project owner records it on the task page, or runs `tna release record <task ID> <how you know it went live>`. That has to wait until no PR is open and every delivery is done. If a PR was closed without merging, check first and then confirm it (`--ack-closed` on the command line). A requirement that changes several repositories is recorded automatically only once every one of them is seen going live, and the task page says which are missing. The 14-day observation period starts when it is recorded. Merges recorded as going live before the upgrade no longer count: record them, or set `mergeIsRelease`. Requirements not seen going live don't count towards VOAH.

**Requirement tools.** A labelled issue becomes a requirement, and work starts only after a person confirms the contract. Before confirmation, edits to the issue are synced over, and closing it or removing the label cancels the requirement. After work has started, only a note is recorded and a person decides. Task status is written back to the same comment. GitHub additionally gets a `tna:<status>` label, and Linear is moved to a state of the corresponding type. Without a webhook it relies on polling, and then a removed label isn't noticed (the query returns only labelled issues), though closing is.

**Triggers.** In each service's own console, enter `https://<TNA address>/hooks/<name>` and the same secret:

| kind | Events to select | Effect |
|---|---|---|
| `github` | Workflow runs, Check suites, Issues, Pull requests, Statuses | A failed pipeline creates a fix task (only one per pipeline and branch); issues and PRs sync immediately |
| `linear` | Issues | Requirements sync immediately |
| `alertmanager` | `webhook_configs`, with the secret in `http_config.authorization.credentials` | One task per alert, deduplicated by fingerprint |
| `sentry` | issue, event_alert, metric_alert | One task per issue |

On recovery, tasks not yet confirmed are cancelled automatically, and those already started get a note. Failures on `tna/` branches and on external forks don't create tasks.

Tasks created by triggers wait for a person to confirm the contract by default. A project owner can turn on `autoConfirm` in a contract template for specified sources, so that work starts straight from the template. Acceptance still needs a person, and an event that mentions anything high-risk never starts automatically. If a drafting model is configured, it is also asked whether the work touches anything that can't be undone; if it says yes or doesn't answer, the task waits for a person. For the conditions see [technical-design.md](technical-design.md) 6.0.1.

## Required gateway settings

TNA supports only a gateway in demo mode with `LocalBackend` (see the limits below), and the two must be on the same machine.

| Gateway environment variable | Requirement |
|---|---|
| `PERIMETER_MODE` / `PERIMETER_TOKEN` | `demo`; the token is the value that `gateway.credentials.tokenEnv` points to. The page exchanges it for a session cookie, and the token itself isn't kept in the browser |
| `PERIMETER_WORKSPACES` | Equal to `gateway.workspaceRoot`, and TNA and the gateway must see the same file system |
| `PERIMETER_MODEL` | Equal to `models.executor.model` |
| `PERIMETER_MODEL_GATEWAY_URL` / `PERIMETER_MODEL_PROXY_TOKEN` | Point to the model gateway |
| `PERIMETER_APPROVAL_TIMEOUT_MS` | `86400000` (24 hours) recommended. 120000 by default; the maximum is 2147483647 |
| `PERIMETER_MAX_SESSIONS` | `500` recommended. 50 by default |

TNA can't read the gateway's settings. At startup it can only print the reminder above.

**Approval timeout.** Steps such as writing to sensitive paths need a person's approval. If nobody approves in time, it is treated as a rejection: the step doesn't run. When the run finishes, TNA holds back the result and asks you: try again, or submit for review with the result of not having run it (recorded as unverified). The timeout still has to be long enough for a person to get back to it, to avoid an extra round. While waiting, the run doesn't occupy a run slot, the stall check (`stallTimeoutMs`) doesn't count the time, and the gateway doesn't reclaim the session as idle (tested with values of a few seconds; never actually waited 24 hours). Restarting the gateway while waiting for approval hasn't been tested.

**Sessions.** Each repository of a task takes one session, released on acceptance or cancellation. A session idle for 30 minutes is reclaimed by the gateway (the workspace is kept); rework and acceptance afterwards work as usual. `PERIMETER_MAX_SESSIONS` has to cover the tasks active within the last 30 minutes plus the tasks waiting for approval; beyond that, new runs fail. The idle timeout isn't configurable in demo mode (the gateway command line reads `PERIMETER_IDLE_TIMEOUT_MS` only in production mode).

## Limits

- **The production gateway (docker / kubectl backends) isn't supported yet.** Criterion commands and change snapshots are run by TNA directly in the local workspace, with no isolation. Supporting it needs: criterion commands and snapshots run in the sandbox instead (TNA assembles the same backend, or the gateway provides an execution API); clone and delivery through the git proxy when the workspace isn't on TNA's machine; a gateway that can pick the repository per session (today one instance has only one `PERIMETER_REPO_URL`); and automatic renewal of the bearer for the service identity and for approvers.
- Code hosting supports only GitHub. Without GitHub, delivery ends at the `tna/<task ID>` branch in the local `source`. TNA doesn't merge automatically. Later tasks start from the default branch of `source`, so after a PR is merged you have to bring `source` up to date yourself.
- The GitHub, Linear, Alertmanager and Sentry integrations have been tested only against fake servers on the local machine (signatures and formats implemented from the official documentation) and have never been run with real accounts. The minimum permissions the tokens need haven't been checked on real accounts either.
- PR bodies and issue comments are written in the language of the task's original wording: Chinese if it contains Chinese, otherwise English.
- After a token's owner leaves the company, the token has to be revoked by hand, or you wait until they are removed from the members in the config: TNA doesn't check back with the IdP.
- TNA's production sign-in and gateway credentials with a bearer haven't been tested against a real IdP. The bearer is read from an environment variable and isn't rotated.
- A single process and a single SQLite database; horizontal scaling isn't supported. Tenants are separated only logically, so customers who don't trust each other shouldn't share a server; see the [tenant isolation review](isolation-review.en.md).
- Push has never been sent to a real vendor's push service (encryption was checked against the example in RFC 8291, and receiving messages was tested in a real Chromium). Speech recognition has been tested only with a stand-in.
- End-to-end tests use a mock model. The output quality of no real model has been verified.
- Imported and distilled memories are written in Chinese, and show in Chinese in the English interface too.
- Seeded-defect samples and skill loading checks haven't been verified with real models or real reviewers. Detection rates only mean something once it is running.
- An approval that is both requested and timed out while TNA is down goes unnoticed by TNA: the step didn't run, and the task may still be submitted for review as complete.

## Scale check

```bash
npm run tna:load
```

100 tasks are delegated and confirmed at the same time, with 8 run slots; the gateway and TNA are one child process each. It checks that all of them reach "To review", that no run is lost or duplicated, and that during the run the slowest inbox request is < 1 s and the slowest context manifest request is < 2 s (PRD §10.2). If it falls short, the exit code is 1. `TNA_LOAD_TASKS` (at most 100) and `TNA_LOAD_SLOTS` can be adjusted. The mock model has zero delay, so the result only shows the control plane's own overhead.

## Offline evaluation

```bash
npm run tna:eval                        # routing (no model calls), risk engine, contract drafting (frozen answers)
npm run tna:eval -- --model claude      # also run the two report-only routing sample sets and contract drafting with a model (really calls the model); claude/haiku, codex, or the path of a config file or a single endpoint { baseUrl, model } work too
npm run tna:eval -- --high-risk [--model claude]   # only high-risk recognition: the word list, plus a "word list + model" column when a model is given
npm run tna:eval -- /var/lib/tna/tna.sqlite --history [--actor <id>] [--model claude]   # score against the routing you corrected and the contracts you confirmed
npm run tna:eval -- /var/lib/tna/tna.sqlite   # also replay memory compilation
npm run tna:eval -- /var/lib/tna/tna.sqlite --policy change.json --project shop [--tenant default]   # also compare loading policies
npm run tna:eval -- --contradictions pairs.json   # memory contradictions only: how many are found, and how many false alarms, without a model
npm run tna:eval -- --contradictions pairs.json --model model.json --max-usd 1   # also report rules plus model (really calls the model)
```

The contradiction sample file is `{ "contradictions": [[earlier, later], …], "compatible": [[…], …] }`. `model.json` can be the server's configuration file, or describe just one model: `{ "baseUrl", "model", "tokenEnv"?, "prices"? }`, with the token in the environment variable that `tokenEnv` names. The run stops as soon as spending reaches `--max-usd` or the provider answers 401, 402 or 403. Pairs that couldn't be compared are counted separately: they aren't treated as compatible and aren't in the denominators. `--at-once` is how many requests run at the same time; use 1 if your provider limits concurrency.

Without a model, only literal contradictions are recognized. On the second blind set written by another model (60 contradictory and 60 compatible pairs), the rules alone found 2/60 with 0/60 false alarms; rules plus model found 60/60 with 3/60 false alarms (measured by proxy, not a formal measurement).

Routing accuracy (threshold 95%) and the risk engine's R3 recall / precision (100% / 95%) use synthetic labelled samples and don't represent real traffic. The two gated routing sample sets are **development samples** (looked at while tuning the rules); the other two are only reported, not gated. One was written before the code, but the prompt was changed after looking at its misses; the blind samples were never tuned against, so look at those for accuracy. The risk engine's 100% is on samples the rules were tuned against. Another 113 samples were fixed before the rules were written, but the rules were later changed to cover its misses too (now 111 are judged R3 and the other 2 R2). Both only show that nothing got worse; neither is a recognition rate. Of 200 irreversible actions the rule writer never saw, the rules recognize 180 (90%). That set isn't in the repository; how it was measured and what is still missing is in the [PRD coverage (Chinese)](prd-coverage.md#数字怎么来的). Contract drafting uses 16 synthetic tasks to guard the drafting logic: criteria cover the points they should (threshold 100%), share of criteria filled in by the system (at most 45%), hits and precision of high-risk goals (100% / 85%), and high-risk drafts that only have filled-in criteria are blocked (100%). High-risk goals are recognized by a word list. Its 100% is on sentences the list was tuned against and is not a recall rate: on another 80 sentences fixed before the list was written and never tuned against, it catches only 7 of the 40 it should (17.5%) and wrongly flags 1 of the 40 ordinary ones. A different phrasing can slip through, so write clear criteria yourself for anything dangerous. If a drafting model is configured, it is asked as well: on the same 80 sentences, the word list plus the model catches 39 and still wrongly flags 1. That was measured by proxy (a small model in a session answering in batches), not formally, and the current drafting prompt hasn't been through the formal run with a real model. The report says whether it has; to measure it yourself, use `--high-risk --model`. The answers are hand-written, so this says nothing about how good the prompt is; add `--model` for that. `--history` doesn't print message text by default; `--show-text` prints it. It rebuilds the candidates of the time from the tasks' current titles, so it is an approximation. When a database file is given, every context manifest is recompiled, and each one must match exactly. The database file is only copied, never modified, and manifests containing memories that were permanently deleted are skipped. The report includes sample sizes, and any item that falls short makes the exit code 1. The thresholds are at the top of `scripts/tna-eval.ts`. `change.json` holds only the parameters to change, such as `{"tokenBudget": 9000}`. The command only compares; switching is done in the interface.

## Tests

```bash
node --test tests/tna-server-config.test.ts
node --test tests/tna-e2e-loop.test.ts      # the PRD §9 loop, about 30 seconds
node --test tests/tna-e2e-crash.test.ts     # kill -9 recovery and gateway restart, about 20 seconds
node --test tests/tna-e2e-idle.test.ts      # session reclaim and long waits for approval, about 15 seconds
node --test tests/gateway-cli-env.test.ts   # the gateway's two environment variables
```
