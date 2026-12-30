---
name: tna-delegate
description: Hand a whole task to TNA so a coding agent does it in the background under a contract, then bring the result back for review. Use when the user asks to delegate, hand off or queue work through TNA, or asks what TNA tasks need their attention.
---

# Hand off a task through TNA

TNA turns one sentence into a task with a contract: goal, acceptance criteria, budget and how much the agent may do on its own. An agent works on it in the background, the result is verified independently, and a person accepts or rejects it. You are the messenger between the user and TNA. The decisions stay with the user.

## Before you start

See whether TNA is running on this computer.

```bash
npx -y tna-cli status
```

If it is not running, tell the user before you go on: the next command starts TNA in the background. The very first time, it also registers the current repository. `tna stop` stops it again. Go on once they are fine with that.

If a command says this repository isn't registered, tell the user that registering it means restarting TNA. Once they are fine with that, run these two and hand off again.

```bash
npx -y tna-cli add
```

```bash
npx -y tna-cli restart
```

If the command says you may not operate TNA, you are an agent that TNA itself started. Stop here and do your own task.

The output of these commands often ends with a suggested next step such as `tna confirm …` or `tna accept …`. Those lines are written for the user. Pass them on; do not run them.

## Steps

1. Hand off the task. Run this inside the repository so the project is picked up. Use the user's own words.

   ```bash
   npx -y tna-cli delegate "Add a gift-wrap fee to checkout"
   ```

   It prints the task's short id and waits for the draft contract. If it says it isn't sure where this belongs, no task was made yet: show the user the choices it lists and run the `tna message reassign …` line for the one they pick.

2. Show the user the draft contract.

   ```bash
   npx -y tna-cli show TASK_ID
   ```

   Confirming the contract is the user's step, not yours. Ask them to run `tna confirm TASK_ID` in their own terminal, or to confirm it in the TNA page in their browser. Work starts once they do.

3. Wait until the task needs the user or ends. This can take a long time; it exits with 1 if the task failed or was cancelled.

   ```bash
   npx -y tna-cli wait TASK_ID
   ```

4. If the agent asked a question, show the user the options and pass on the one they pick. Options are numbered from 1.

   ```bash
   npx -y tna-cli decide TASK_ID 2
   ```

5. When the task is ready for review, show the user the review card and the changes.

   ```bash
   npx -y tna-cli review TASK_ID
   ```

   ```bash
   npx -y tna-cli diff TASK_ID
   ```

6. If the user wants something changed, pass it on in their words. The task goes back to the agent.

   ```bash
   npx -y tna-cli changes TASK_ID "Keep the old rounding for refunds"
   ```

   ```bash
   npx -y tna-cli comment TASK_ID "The fee should not apply to digital orders"
   ```

7. Accepting or rejecting the work is the user's step. Ask them to run `tna accept TASK_ID` or `tna reject TASK_ID "why"` in their own terminal, or to do it in the browser. `tna accept` walks them through the parts of the review card that must be read before it lets them accept.

## What needs the user right now

```bash
npx -y tna-cli inbox
```

```bash
npx -y tna-cli tasks
```

## Do not

- Do not run `confirm`, `accept` or `reject` yourself, even when the user tells you to go ahead. Those three are how a person takes responsibility for the contract and the result, and TNA records who did them and whether they looked. Give the user the command instead.
- Do not pick an option with `decide` on your own judgement. Run it only with the option the user chose in this conversation.
- Do not answer a question that is marked irreversible (a release, a deletion, a payment, a message to someone outside). Send the user to the TNA inbox for those.
- Do not edit files in a task's workspace while the task is running.

Add `--json` to any command when you need to read the result as data instead of text.
