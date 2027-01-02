# TNA usage guide

[简体中文](usage.md) · English

Step by step, from installing to troubleshooting. For what TNA is, see the [front page](../../README.md). To look up one setting or a deployment detail, see the [reference](README.en.md).

TNA can be used in three ways. They don't depend on each other, so start with the one you need:

| You want to | Use | Needs | Go to |
|---|---|---|---|
| Know whether "all tests pass" means anything | `tna check`, `tna guard` | Node.js, git | [Section 3](#3-check-whether-passing-tests-mean-anything) |
| Have strangers use your product while you sleep, with the snags fixed that night | `tna tonight`, `tna morning` | Plus a signed-in Claude Code | [Section 4](#4-overnight-tonight-and-morning) |
| Hand a whole task to agents and be called only when the decision is yours | `tna`, `tna delegate` … | Plus any agent, or one model API key | [Section 5](#5-the-full-tna-hand-off-confirm-review-accept) |

## 1. Requirements

| Needed | Notes |
|---|---|
| Node.js 22.19 or later | Check with `node --version` |
| git | Use it in a git repository with **at least one commit** |
| macOS or Linux | On Windows, run it inside WSL |

Docker is not needed. Install these only for the features that use them:

| Optional | Where it is used |
|---|---|
| A coding agent: Claude Code, Codex, OpenCode and others | The full TNA uses them to do the work. `tna tonight` supports only Claude Code for now. `tna guard` installs into Claude Code |
| A model API key, or Ollama / LM Studio running locally | For the built-in pi, when no agent is installed |
| Chrome, Chromium or Edge | `tna tonight` on web products; before and after screenshots in review |
| Docker Sandboxes (`sbx` 0.48+) | Puts agents in microVMs, see [5.8](#58-put-agents-in-a-sandbox) |

Then check this machine:

```bash
npx tna-cli doctor
```

It lists the state of Node.js, git, every agent and the sandbox. Once a configuration exists (see [5.3](#53-first-start)), `--probe` really asks every agent in it one question, to confirm the sign-in works.

## 2. Install

Without installing, one run at a time:

```bash
npx tna-cli check
```

As a global command, so you can write `tna`:

```bash
npm install -g tna-cli
```

```bash
tna --version
```

The rest of this guide writes `tna`. Without a global install, replace `tna` with `npx tna-cli`.

- **Desktop app** (experimental): installers are on [Releases](https://github.com/sundjly/TNA-agent/releases) and include Node.js. See [desktop and phone apps](apps.en.md).
- **From source**: see [section 9](#9-run-from-source).
- **Language**: the command line follows the system language. Set `TNA_LANG=en` or `TNA_LANG=zh` to choose. The web interface has a switch in Settings.
- **Where data lives**: everything is in `~/.tna`. The `TNA_HOME` environment variable moves it. The full list is in [section 8](#8-files-and-environment-variables).

## 3. Check whether passing tests mean anything

These commands need no account, API key, model or configuration, and start no server. Tests run in a copy, and none of your files are touched.

### 3.1 See an example first

```bash
tna check --demo
```

It uses a small built-in project: the agent says "done, all tests pass", but they pass only because one expected value was changed.

### 3.2 Check the change in front of you

In your repository:

```bash
tna check
```

Which change it checks is decided in this order: uncommitted changes if there are any; otherwise the current branch against the main line; otherwise the last commit. The output looks like this:

```
  TNA check  2 changed files compared with HEAD · npm test
  ? Passes only because 1 expected value was changed. Did you ask for that?

  ? Your original tests fail on the new code
      expected value changed  fee.test.js:2
        - assert.equal(fee(50), 8);
        + assert.equal(fee(50), 10);

  ! Broke the new code 1 way. The tests missed 1
      fee.js:1
          export const fee = (n) => n > 100 ? 0 : 10;
        → export const fee = (n) => n >= 100 ? 0 : 10;  tests still pass

  1.2s. None of your files were touched
  Text to hand to your agent: tna check --for-agent
  Receipt d3167ca2 · tree 2f4c603 on base 2d87797
```

The first line is the verdict. It did three things: ran **your original tests** on the new code, ran the **new tests** on the old code, and **broke the new code on purpose**, one place at a time, to see whether a test notices.

| Exit code | Meaning |
|---|---|
| 0 | The tests were not bent |
| 1 | Something to look back at: a test was skipped, deleted or loosened, your original tests no longer pass, or a decision you kept has changed. It also counts when the tests could not run but the change alone shows they were touched. With `--strict`, lines no test is watching count too |
| 2 | It could not run the tests and the change alone shows no problem, or time ran out before it tried any new code |

Common flags:

| Flag | What it does |
|---|---|
| `--base main` | Compare with another version |
| `--command "npm test"` | Set the test command. Found automatically when left out |
| `--seconds 120` | How long to spend breaking the code on purpose (480 at most). A whole check takes at most 9 minutes. When time runs out it reports what it has found and how many spots were left untried. If your tests are slow, use `--command` to run only the related ones |
| `--strict` | Count lines no test is watching as a problem too |
| `--for-agent` | Write the result as text you can paste to any agent to fix |
| `--ok "why"` | You wanted the tests changed: approve the listed changes so the same place isn't asked about again. Terminal only, and it asks first |
| `--trust 'path:value'` / `--untrust` | Stop asking about changed expected values at that place / take that back |
| `--json` | JSON output for scripts |

### 3.3 Look through history

```bash
tna check --history
```

It only reads git history and runs nothing. It reads the last 300 commits and picks out at most five that changed code and also loosened, skipped or rewrote a test. Changing a test is often right, so treat it as a short list to look back at, not a verdict.

### 3.4 Have Claude Code check before it says it is done

Run once in the repository:

```bash
tna guard
```

It adds three hooks to `.claude/settings.local.json` (stop, prompt, session start) and puts two skills in `.claude/skills/`. Only this repository on this computer is affected. From then on, whenever Claude Code says it is done, the check runs first. If tests were bent, Claude Code is sent back once, to restore them or explain why. It is sent back at most once per turn. Lines no test is watching are only reported to you, not blocked.

| Form | What it does |
|---|---|
| `tna guard --strict` | Also send back lines no test is watching |
| `tna guard --ask` | Also have it list what it decided for you, so you can answer once. See [3.5](#35-what-did-it-decide-for-you) |
| `tna guard --no-prompts` | Don't record your prompts (by default the last 200 are kept, only inside this repository's `.git`) |
| `tna guard --no-memory` | Don't bring TNA's memory for this project into new sessions |
| `tna guard --no-skills` | Don't install the skills |
| `tna guard --off` | Remove it |

These flags can be combined. Running `tna guard` again only adds: `--ask` does not drop an earlier `--strict`, and what you turned off stays off. The output names what was kept. To drop `--strict` or `--ask`, run `tna guard --no-strict` or `tna guard --no-ask`; nothing else changes. To turn something you switched off back on, run `tna guard --off` and install again. `--off` also deletes your recorded prompts and the installed skills.

`tna check --stats` shows how many turns were checked in the last 30 days and how many needed nothing from you.

Other agents have no hooks to attach to. Run `tna skills <its skills directory>` to put the two skills there. For an agent without skills, tell it to run `tna check --for-agent` before it finishes.

### 3.5 What did it decide for you?

Passing tests don't tell you which choices the agent made on its own.

```bash
tna decided
```

It reads the change and what you asked for, and finds behaviour your request left open and the agent settled on its own. For each one it writes a small example and really runs it before and after the change. You answer in one line: Enter keeps everything; a number asks for that one to change. What you keep is recorded in `.tna/decisions.jsonl` (worth committing), and you aren't asked again. If a later change alters it, `tna check` tells you.

This step uses a model: the sign-in of the first installed agent. The change and the surrounding source are sent to it. Your request comes from the latest session recorded by the `tna guard` prompt hook. Without the hook, give it with `--asked "what you said"`; with neither, the model infers it from the change. `--model` picks another model. If you installed `tna guard --ask`, Claude Code asks you by itself every time it finishes, and then the agent's closing report is also checked for what it left out or got wrong.

### 3.6 Keep a receipt

Every `tna check` writes a receipt (in this repository's `.git/tna/receipts/`): which code was checked, what was run, and what the verdict was.

```bash
tna receipt --md
```

Paste the output into a pull request. Anyone can use the command below to see whether it was edited and whether it covers the code as it is now. Add `--rerun` to run it again. Format: [receipt](../receipt.md).

```bash
tna receipt verify <id or file>
```

### 3.7 On pull requests

```yaml
on: pull_request
permissions:
  contents: read
jobs:
  tna:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v5
        with: { node-version: 24 }
      - run: npm ci
      - uses: sundjly/TNA-agent@v1.0.0-rc.3
```

Results are marked on the changed lines and written to the job summary. When tests were bent, by default it only marks them and does not fail the job. When the tests could not be run and the change alone shows no problem, or time ran out before any new code was tried (exit code 2), the step still fails.

| Under `with` | What it does | Default |
|---|---|---|
| `command` | The test command | Found automatically |
| `base` | What to compare with | The pull request's base branch |
| `seconds` | How long to spend breaking the code on purpose (1–480). A whole check takes at most 9 minutes | 120 |
| `fail` | Set `true` to fail the step when tests were bent | `false` |
| `version` | Which `tna-cli` version to run | `^1.0.0-rc.1` |

## 4. Overnight: tonight and morning

Experimental. Only Claude Code is supported for now, on your own account and quota.

**Before bed**, in the repository (commit your changes first: it works in a copy of the last commit):

```bash
tna tonight
```

A few agents who have never seen your product each come to get something done. They use it and are not allowed to read the source. The snags they hit are merged and deduplicated, at most five are kept, and each is fixed in its own copy. Then someone who doesn't know about the fix walks the same route. Anything that still isn't smooth is not shown to you.

| Flag | What it does | Default |
|---|---|---|
| `--people 3` | How many "users", up to 3 | 3 |
| `--fixes 5` | How many fixes at most, up to 20 | 5 |
| `--usd 20` | Stop starting new work at this estimated cost | 20 |
| `--model` | Pick another model | |

**In the morning**:

```bash
tna morning
```

It opens a local page where you flip through each fix: before, after, keep or drop. Kept fixes are committed to their own branch, `tna/night-<date>`. When the command ends it tells you how to merge:

```bash
git merge tna/night-2026-12-29
```

The kind you drop is not shown to you again on later nights.

Limits to know:

- The product has to run locally by following its README. Parts that need a sign-in or a payment are skipped. Web products need Chrome, Chromium or Edge installed.
- It does not touch your files or branches, and never runs commands that can't be undone, such as pushing or publishing. But it is **not a sandbox**: programs run as you on this computer, so use sample data and don't stay connected to a production database.
- A model decides what counts as a snag. It will miss some, and it will show you some you don't care about.

## 5. The full TNA: hand off, confirm, review, accept

### 5.1 Practise first

```bash
tna try
```

It opens a sample repository with three things waiting for you: pick an option, confirm a contract, and review work an agent says is done. The agent follows a script, calls no model and uses no network. The policy, tests, changes and review are real. Press Ctrl-C to end. Nothing is kept.

### 5.2 Get an agent ready

| Agent | How to sign in |
|---|---|
| Claude Code | `/login` inside `claude` |
| Codex | `codex login` |
| OpenCode | `opencode auth login` |
| Gemini CLI, Goose and other ACP agents | Their own sign-in |
| pi (built in, nothing to install) | `tna key openrouter`, or Ollama / LM Studio running |

With no agent installed, save a key for the built-in pi. The key is hidden as you paste it. Before saving, TNA really asks the model one question with it, and does not save a key that fails:

```bash
tna key openrouter
```

`anthropic`, `openai`, `google`, `deepseek`, `moonshotai`, `zai` and `xai` work too. `tna key` shows what is set up, and `tna key <provider> --remove` deletes a key.

### 5.3 First start

In your repository's directory:

```bash
tna
```

The first time, it finds the signed-in agents, recognises the test command, creates a configuration, and opens the browser:

```
Created the config: /home/you/.tna/config.yaml
Agents found: Claude Code
Added repository: myapp
Automated checks: npm test

  TNA 1.0.0-rc.3
  http://127.0.0.1:8788/#login=…&actor=you
```

- That address carries your sign-in. **Treat it like a password.**
- `tna --no-open` does not open the browser. `tna <repository directory>` saves a `cd`.
- `tna --port 9000` uses another port, but only when the configuration is first created. After that, change `server.port` in `~/.tna/config.yaml`.
- Started this way, TNA holds the terminal. Press Ctrl-C to stop; unfinished tasks continue the next time you start. To run it in the background, see [5.6](#56-run-in-the-background).
- "Automated checks" are the commands TNA runs itself. If none was recognised, or the wrong one was, edit this repository's `checks` in `~/.tna/config.yaml`. See [5.7](#57-more-repositories-and-configuration).

### 5.4 One task in the web interface

1. **Hand off.** Press `C` and write one sentence about what you want.
2. **Confirm the contract.** TNA drafts the goal, acceptance criteria, constraints, budget, autonomy level and which agent does it. Click any line to change it, then confirm. The agent does nothing before you confirm. High-risk work, such as deleting data, releasing, payments or permissions, needs at least one criterion written for it. The automatic ones alone are not enough to confirm. Whether something is high risk is judged by its wording first and then, if a drafting model is configured, by asking the model. Either one is enough, and the page says why. If it isn't, choose “Not high risk” or run `tna task not-high-risk <task>`.
3. **Do something else.** The sidebar groups tasks by whether they need you, are in progress or have ended. An orange dot means a task is waiting for you. You are interrupted only for real choices, and each comes with options, consequences and a recommendation.
4. **Review.** The first screen answers whether you can accept. After it come the verdict on each criterion, the changes, the independent verification and the reasons for the risk level. What was not verified is stated plainly. The accept button stays off until you have gone through everything that must be read. If you aren't satisfied, write what to change and send it back.
5. **Accept.** Only after you accept is the branch `tna/<task id>` pushed, to the repository you registered. If that is a folder on this computer, it shows up there as a new branch (bring it in with `git merge tna/<task id>`) and nothing goes to GitHub. With GitHub configured, a pull request is opened. A release run by TNA always needs a person to confirm twice.

For keyboard shortcuts, settings and notifications, see [Interface](README.en.md#interface) in the reference.

### 5.5 One task from the terminal

If TNA is not running, these commands start it in the background.

```bash
tna delegate "Add rate limiting to the login endpoint"
```

It waits for TNA to draft the contract and prints it. The last line is the next command to run. A task ID can be shortened to its first few characters. To read the contract and progress again:

```bash
tna show 3f9a21c0
```

Confirm the contract to start work, then wait until the task needs you or ends:

```bash
tna confirm 3f9a21c0 && tna wait 3f9a21c0
```

When the agent has a question for you along the way, it shows up in `tna inbox`. Options are numbered from 1:

```bash
tna decide 3f9a21c0 2
```

When the work is done, read the review card and the changes:

```bash
tna review 3f9a21c0 && tna diff 3f9a21c0
```

Accept. In a terminal it walks you through each section that must be read:

```bash
tna accept 3f9a21c0
```

If you aren't satisfied:

| Command | What it does |
|---|---|
| `tna comment <id> <text>` | Leave a review comment |
| `tna changes <id> <what to change>` | Send it back for rework |
| `tna reject <id> <reason>` | Reject the work and stop |
| `tna cancel <id> <reason>` | Cancel the task |

You can change the contract as you confirm:

| Form | What it does |
|---|---|
| `--add "only the last 90 days of data remain"` | Add an acceptance criterion for you to judge; can be repeated |
| `--autonomy L2` | Autonomy level, see the next table |
| `--budget '{"timeMin":30,"costUsd":2,"interrupts":3}'` | Budget: minutes, US dollars, and how many times it may interrupt you (all three are required) |
| `--executor '{"agent":"codex"}'` | Which agent does it |
| `--step codex="backend" --step claude="frontend"` | Split into steps; each step continues from the previous step's code |
| `--rivals '[{"agent":"codex"}]'` | Have other agents each do it too; you accept one |
| `--fallback '{"agent":"codex"}'` | If the checks still fail after a few retries, this agent starts over; you are only asked if it fails too |

After you confirm, the machine checks first run on what is in your repo now. If one already fails, you are asked what to do before work starts, not after the agent has finished.

| Autonomy level | Meaning |
|---|---|
| L0 | Suggestions only; the agent does not act |
| L1 | Asks you before every step |
| L2 | You approve a plan first, then it acts |
| L3 | You review when it is done (the local default) |
| L4 | Low-risk changes of a kind you have authorised are accepted automatically. Irreversible actions it recognizes are never included |

Other everyday commands: `tna tasks` lists tasks, `tna inbox` shows what needs you now, `tna watch` follows changes live, `tna batch accept` accepts several low-risk tasks at once, `tna task takeover <id>` lets you take a task over yourself, `tna task handback <id>` gives it back to the agent, and `tna task watch <id>` follows someone else's task and tells you when it reaches a key step.

### 5.6 Run in the background

| Command | What it does |
|---|---|
| `tna up` | Start in the background |
| `tna status` | Whether it is running and where you are connected |
| `tna link` | Print the sign-in link (treat it like a password) |
| `tna logs --lines 100` | Read the background log |
| `tna restart` | Restart to pick up configuration changes |
| `tna stop` | Stop it; unfinished tasks continue next time |

### 5.7 More repositories and configuration

Register another repository without starting:

```bash
tna add ~/code/another-repo
```

`tna projects` lists what is registered. The configuration is `~/.tna/config.yaml`. Run `tna restart` after editing it. The three settings changed most often for a repository:

```yaml
tenants:
  - id: local
    projects:
      - id: myapp
        repos:
          - id: myapp
            source: /home/you/code/myapp
            setup: npm ci                # runs once in each task's new workspace, to install dependencies
            checks:                      # the acceptance commands TNA runs itself
              - id: test
                label: Tests
                command: npm test
```

Only the lines you would change are shown, at the nesting they have in the file. Leave the rest of the file as it is. An unknown field makes TNA stop with an error at start.

A command under `checks` must be one the policy allows outright. Every field is in the [configuration reference](README.en.md#configuration-reference).

For an agent you installed later, run `tna doctor --fix` to add it to the configuration.

### 5.8 Put agents in a sandbox

In local mode agents run as you. The policy decides what is allowed; it is not a sandbox. For code you don't fully trust, turn isolation on:

```bash
tna sandbox on
```

Install `sbx` (0.48+) and run `sbx login` first, then hand over the model credential once with `sbx secret set anthropic` (for Codex, `sbx secret set openai --oauth`). `tna sandbox` shows the current state, and `tna sandbox off` turns it off. This part was tested against a simulated `sbx` and has not been run on a real one. Details: [Isolation with Docker Sandboxes](README.en.md#isolation-with-docker-sandboxes).

### 5.9 Memory

TNA records each project's conventions and the things you corrected, and gives them to the agent on every run.

| Command | What it does |
|---|---|
| `tna memory list --q keyword` | Read and search |
| `tna memory add <namespace> <content> --layer project` | Write one |
| `tna memory correct` / `stale` / `delete` | Correct it, mark it stale, delete it |
| `tna context show <manifest id>` | Which memories a run was given, and why |

See the flags with, for example, `tna help memory add`.

### 5.10 In scripts

- Every command takes `--json` (the API's JSON as is) and `--out <file>`.
- Give long text with `--<field>-file <path>`, where `-` means standard input. The whole request body can be given with `--data '{…}'`.
- Exit codes: 0 on success, 1 when refused or failed, 2 for wrong arguments. `tna wait` returns 1 when the task failed or was cancelled.
- In a script, accepting requires `--inspected` to name each section that was read. There is no way to skip them all, and such an acceptance is recorded as having no viewing record.
- In CI, set `TNA_URL` and `TNA_ACCESS_TOKEN` to reach your team's server. What the script may do is decided by the token's scopes.
- Agents can't operate TNA: the policy refuses to let an agent run `tna`, and the command line refuses to run inside an agent's process. Accepting and authorising are for people only. These two barriers stop casual calls. To stop a deliberate bypass, turn on the sandbox.

## 6. Phones and other computers

Everything in this section is still experimental. For where it stands, see [Experimental: desktop, phone and relay](../../README.md#experimental-desktop-phone-and-relay) on the front page.

**Phone.** Turn on phone access, then show a QR code and scan it with the phone app or the camera:

```bash
tna remote set network
```

```bash
tna device pair
```

`network` connects directly on the same network. The other modes are `relay` (only through a relay), `proxy` (only through the reverse proxy given with `--url`) and `off`. When you are away, use a relay: `tna relay deploy` puts one in your own Cloudflare account. See [apps](apps.en.md) and [relay](relay.en.md).

**An always-on machine.** To see one inbox from several devices, run TNA on a machine that stays on, and sign in to it from your other computers:

```bash
tna login https://tna.example.com --pair ABCDE-23456
```

Get the pairing code with `tna device pair` on that machine. From then on, commands on this computer ask that machine. `tna logout` goes back to this computer. See [Run it on an always-on machine](README.en.md#run-it-on-an-always-on-machine).

**Have this computer's agents work for that machine:**

```bash
tna runner https://tna.example.com --pair <pairing code>
```

See [Connect the agents on this computer](README.en.md#connect-the-agents-on-this-computer).

## 7. Deploy for a team

One configuration file and one process (SQLite, single machine).

**Customers who don't trust each other must not share a server**: local agents and acceptance commands run as the service's system user and can read the whole database. Teams inside one company that trust each other can share one. See the [tenant isolation review](isolation-review.en.md).

1. Write a configuration from [config/tna.example.yaml](../../config/tna.example.yaml). Secrets are given only as environment variable names.
2. Start it:

   ```bash
   tna serve /etc/tna/tna.yaml
   ```

   The configuration is validated strictly at start. An unknown field or a missing environment variable stops it with an error.
3. Members sign in with `tna login https://tna.example.com` and confirm in the browser.

Single sign-on (OIDC), access tokens, letting other agents delegate through MCP, GitHub and Linear, releases, billing and exports are covered in [Deploy the server](README.en.md#deploy-the-server) and the sections after it. The API is in [HTTP API](http-api.md) (Chinese). The optional execution backend, the Perimeter gateway, is in [gateway.en.md](../gateway.en.md).

## 8. Files and environment variables

In `~/.tna` (change it with `TNA_HOME`):

| Path | Contents |
|---|---|
| `config.yaml` | Configuration: agents, repositories, acceptance commands. Run `tna restart` after editing |
| `token` | This machine's sign-in token (mode 600) |
| `keys.json` | Model keys saved with `tna key` (mode 600) |
| `tna.sqlite` | Tasks, events, memory |
| `agent-audit.jsonl` | Hash-chained audit log |
| `workspaces/` | A separate checkout for each repository of each task |
| `tna.log`, `run.json` | The background process's log and run information |
| `remote.json` | The sign-in from `tna login` (mode 600) |
| `runner/` | Workspaces, history and credential of `tna runner` |

In your repository:

| Path | Contents | Commit it? |
|---|---|---|
| `.claude/settings.local.json` | Hooks installed by `tna guard` | No, it is for this machine only |
| `.claude/skills/tna-check`, `tna-delegate` | Skills put there by `tna guard` or `tna skills` | Not by default: they are added to `.git/info/exclude` when installed |
| `.git/tna/` | Receipts, the guard's tally, your recent prompts | Inside `.git`, so never committed |
| `.tna/decisions.jsonl`, `.tna/approved.jsonl`, `.tna/policy.json` | Decisions you kept, test changes you approved, and what `--trust` said not to ask about again | Recommended, so they count for others too |

Environment variables:

| Variable | What it does |
|---|---|
| `TNA_HOME` | Data directory, `~/.tna` by default |
| `TNA_LANG` | Command-line language: `en` or `zh` |
| `TNA_URL`, `TNA_ACCESS_TOKEN` | Reach a TNA elsewhere (for CI). Must be https unless it is this machine |
| `TNA_CONFIG` | Configuration file path when starting the server from source with `npm run tna` |
| `TNA_BROWSER` | Path of the browser used for screenshots |
| `TNA_RELAY_KEY` | Registration key for `tna relay serve` |
| `NO_COLOR` | No colours in the output |

## 9. Run from source

```bash
git clone https://github.com/sundjly/TNA-agent.git && cd TNA-agent
```

```bash
npm ci
```

```bash
node scripts/pi-env-patch.ts apply
```

There is no build step; `.ts` files run directly. From here, replace `tna` with `node src/tna/cli.ts`:

```bash
node src/tna/cli.ts check --demo
```

A demo that runs a whole cross-repository requirement on a mock model, with no network or credentials:

```bash
npm run tna:demo
```

Before changing this repository, read [AGENTS.md](../../AGENTS.md) (Chinese).

## 10. Troubleshooting

| What you see | What to do |
|---|---|
| "Run tna inside a git repository" | `cd` into the repository, or write `tna <repository directory>` |
| "This repository has no commits yet" | Commit once, so the agent has somewhere to start |
| "No usable coding agent found" | Sign in to an agent ([5.2](#52-get-an-agent-ready)) or run `tna key openrouter`, then run `tna` again. `tna doctor` says what each agent is missing |
| "Port 8788 is used by another program" | Change `server.port` in `~/.tna/config.yaml` and run it again. Once the configuration exists, `--port` has no effect |
| "No test command recognized" | Add `checks` for this repository in `~/.tna/config.yaml`, then `tna restart` |
| A configuration change has no effect | `tna restart` |
| The browser did not open, or you want another browser | `tna link` prints the sign-in link |
| A newly installed agent can't be picked in the interface | `tna doctor --fix`, then `tna restart` |
| `tna check` exits with 2 | The tests could not be run, or time ran out. Read the reason in the output; usually you need `--command` for the test command (only the related tests if they are slow), or to install dependencies first |
| `tna check` says your original tests fail, but that is the new behaviour you asked for | Approve it with `tna check --ok "why"` |
| "This is an agent run by TNA, so it can't operate TNA" | The command was run inside an agent's process. Accepting and authorising are done by a person in their own terminal |
| A task says "Waiting for … to get quota back" | Nothing to do: it continues by itself then. If you topped up and want it to go on now, run `tna task retry <task ID> "topped up"`, or switch agents |
| Something is wrong with the background TNA | `tna status`, then read `tna logs` |
| On Windows | Install and run inside WSL |

**Remove everything:**

```bash
tna stop
```

In every repository where you installed it:

```bash
tna guard --off
```

```bash
npm uninstall -g tna-cli
```

Finally delete `~/.tna`. Task records, memory and keys are all in there, and deleting it loses them.

## 11. Command cheat sheet

`tna help` shows the common ones, `tna help --all` lists everything, and `tna help <command>` shows the flags.

| To do this | Command |
|---|---|
| Check this change's tests | `tna check` |
| Look through history | `tna check --history` |
| Install into Claude Code | `tna guard`; remove with `tna guard --off` |
| What the agent decided for you | `tna decided` |
| Receipts | `tna receipt --md`, `tna receipt verify <id>` |
| Overnight | `tna tonight`, `tna morning` |
| Practise | `tna try` |
| Start | `tna` (foreground), `tna up` (background) |
| Hand off | `tna delegate "…"` |
| What needs me now | `tna inbox` |
| Read tasks | `tna tasks`, `tna show <id>` |
| Confirm a contract | `tna confirm <id>` |
| Answer a question | `tna decide <id> <option>` |
| Wait for the result | `tna wait <id>` |
| Review | `tna review <id>`, `tna diff <id>` |
| Send back / accept | `tna changes <id> "…"`, `tna accept <id>` |
| Background process | `tna status`, `tna logs`, `tna restart`, `tna stop` |
| Register a repository | `tna add <directory>` |
| Model key | `tna key <provider>` |
| Sandbox | `tna sandbox on` |
| Check this machine | `tna doctor --probe` |
| Pair a phone | `tna device pair` |
| Reach a TNA elsewhere | `tna login <url>`, `tna logout` |
| Team server | `tna serve <config file>` |
