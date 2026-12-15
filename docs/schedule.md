# Schedule signed agents on your computer

Give a Studio agent up to twelve reviewed tasks to process at set times. For example, queue two interview notes for separate summaries, an hour apart. Each task starts with a fresh conversation. The agent cannot fetch other files, run commands, buy credits or send the answer anywhere. Your computer must be on and online when you want to run a task.

## 1. Prepare locally

Use a trusted checkout with Node.js 24.22.1 or later on macOS or Linux. Export a signed agent from [Studio](https://qavvi.xyz/studio), review its instructions and [verify its fingerprint separately](studio.md). Choose an agent with the word or phrase limits you want. Save each task in a separate UTF-8 text file. Include any notes the agent needs.

Use a private, non-synced directory outside the checkout. Replace `HEX` with the trusted signing fingerprint. The final schedule directory must be new.

```sh
npm ci --ignore-scripts
mkdir -p -m 700 "$HOME/.qavvi"
job="$HOME/.qavvi/interviews"
node cli/schedule.mjs prepare --dir "$job" \
  --agent agent.json --fingerprint HEX \
  --input notes-a.txt --input notes-b.txt --every 60
```

The first window begins when you prepare the plan. To pick a future start, add `--start 2027-01-03T15:00:00Z`, substituting your UTC date and time within the next 30 days. The interval defaults to 60 minutes and accepts 15 to 1,440 whole minutes. Supply one to twelve files in order. The combined signed instructions and masked message must fit 12,000 UTF-16 code units per task. The agent sets the output limit up to 2,048 tokens per task.

Preparation runs offline and prints an `approval` digest. Save this digest separately. Open `plan.json` and `agent.json` in the new directory using a trusted local text editor. Read the exact model, prompts, limits, timing and check rules. The plan contains snapshots with automatic masking. Qavvi rejects local key and chat pass patterns, including long hexadecimal values that may also be public hashes. Detection can miss private details. Keep secrets out of task files. Changing the original files later has no effect. If anything is wrong, prepare a fresh directory and review the new digest.

## 2. Start the approved plan

Replace `PLAN_SHA256` with the **original approval digest**, which differs from the signing fingerprint. This command authorizes the reviewed tasks and can consume Qavvi's shared confidential allowance. It does not require an API key, login or wallet.

```sh
node cli/schedule.mjs run --dir "$job" --approve PLAN_SHA256
```

Leave this process running. To use your own local task scheduler, invoke `tick` instead of `run` every few minutes with the same absolute directory and digest. Each tick attempts at most the current task. It never catches up expired slots. If the system wakes late, the current task can run until the next interval begins. An interrupted or failed attempt consumes its slot. There is no automatic retry, downgrade or fallback. Later tasks remain independently authorized. Restarting with the original digest is safe if the private directory and its records remain intact.

## 3. Check progress or cancel

Use the same `job` variable or the full directory path in a second terminal.

```sh
node cli/schedule.mjs status --dir "$job"
node cli/schedule.mjs cancel --dir "$job"
```

Cancel creates a permanent local stop marker for future tasks. A request already in progress may finish. Closing the runner only stops that process. Revoking a shared Studio link cannot revoke a downloaded file or an existing local schedule. Protect the folder and remove any external timer before deleting old plans.

| Task state | Meaning |
| --- | --- |
| waiting, due | The window has yet to open or is open now. |
| claimed | A runner reserved this attempt. It may be in progress or interrupted. |
| completed | The verified reply passed all configured local checks. |
| withheld | A rule failed, the answer was truncated or reported token use exceeded the signed limit. |
| failed | The attempt failed, for example due to quota, verification or a local write error. |
| missed, cancelled | The window elapsed or the schedule was stopped. |

Open `task-01/answer.txt` only for a completed task. Read it as untrusted text. `status.json` includes the outcome and any local check counts. Check a saved `receipt.json` independently, including for a withheld reply.

```sh
node cli/verify-gpu-receipt.mjs "$job/task-01/receipt.json"
```

## Trust and privacy limits

- Files are owner-only plaintext on disk. Use device encryption. A trusted local user, filesystem and clock are required. Editing, copying or restoring state can break duplicate protection.
- The Studio signature checks agent settings. The approval digest pins the reviewed schedule and request content. Keep that digest somewhere private, independent of the directory. The status command reports local state only.
- The [private relay](private-relay.md#trust-boundaries) verifies the GPU deployment and encrypts the request to the worker, which reads the text. Qavvi sees metadata. The GPU connection uses classical cryptography. No remote provider key is stored by this runner.
- The [receipt](gpu-receipts.md) covers the encrypted exchange. It cannot authenticate the local answer text, approval, run time, check results or correctness. Word and phrase rules are mechanical. With no rules configured, only transport, completion and token limits apply.
