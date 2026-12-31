---
name: tna-check
description: Check whether passing tests still mean something before you say a coding task is done. Use after you changed code or tests in a git repository and are about to report the work as finished, or when the user asks whether tests were weakened, skipped or rewritten to go green.
---

# Check that "the tests pass" can be trusted

`tna check` runs in a copy of the repository and never touches the working tree. It needs no account, API key, model or configuration. It answers two questions about the change you just made:

- Were tests bent to go green? (skipped, deleted, loosened, or expected values swapped)
- Which new lines is no test watching?

## Before you report the work as done

1. Run the check and read its output. It is written as instructions for you.

   ```bash
   npx -y tna-cli check --for-agent
   ```

2. Act on the exit code.

   | Exit code | Meaning | What you do |
   |---|---|---|
   | 0 | No test was bent | Report the work. Mention any lines it listed as unwatched, and how many spots it left untried. |
   | 1 | Tests were bent, the original tests fail on the new code, or the tests fail now and passed before | Fix it (see below), then run the check again. |
   | 2 | It could not run the tests, they already failed before your change, or time ran out before it tried any new code | Say so. Do not claim the change was checked. |

   If it prints that you are an agent run by TNA and cannot operate TNA, that is not a finding about your tests. TNA runs this check itself when you finish. Skip the check and report your work.

3. When the exit code is 1:
   - If you weakened, skipped or deleted a test to get a green run, restore the test and fix the code instead.
   - If the user asked for new behaviour and an expected value had to change, keep the change and tell the user exactly which expectations changed and why. That decision is theirs, not yours.

4. When the exit code is 2, name the test command yourself and try once more. If the reason is that time ran out, name only the tests related to your change.

   ```bash
   npx -y tna-cli check --for-agent --command "npm test"
   ```

## Options

```bash
npx -y tna-cli check --for-agent --base main
```

```bash
npx -y tna-cli check --for-agent --seconds 120
```

```bash
npx -y tna-cli check --for-agent --strict
```

- `--base` picks what to compare with. By default it looks at uncommitted changes, then at the branch, then at the last commit.
- `--seconds` is how long it spends breaking the new code on purpose (1 to 480). A whole check stops after 9 minutes and reports what it has found so far.
- `--strict` also exits with 1 when lines are unwatched.

## Show your work

Paste the receipt into your final message or the pull request. It names the exact code it covers.

```bash
npx -y tna-cli receipt --md
```

## Do not

- Do not edit tests to make this check pass.
- Do not run `tna check --ok`, `--trust` or `--untrust`. Those record a human's approval and only work in a terminal a person is typing in.
- Do not report "all tests pass" after exit code 1 or 2 without saying what the check found.
