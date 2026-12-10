---
name: stacklens
description: Answer questions about which companies use which technologies, software and vendors (technographics, cross-checked across 9 independent sources such as job postings, website code, DNS and GitHub, each with a confidence score), find and qualify companies, and manage the user's Stacklens detectors, tables and lists through the `stacklens` CLI. Use when the user asks about a company's tech stack, who uses a product, lead lists by technology, or anything in their Stacklens account.
---

# Stacklens CLI

`stacklens` is a command-line client for Stacklens. It is built for agents: without a terminal it prints
JSON on stdout, never asks a question, and ends with an exact exit code. Pass `--json` anyway, so the output
stays the same when a person runs the same command in a terminal.

If `stacklens` is not installed, `npx -y @stacklens/cli <command>` runs the same thing.

## 1. Sign in (once per machine)

```sh
stacklens auth status --json
```

`"logged_in": true` means you are ready. Otherwise:

```sh
stacklens login --json                   # an existing account
stacklens signup --json                  # a new account
stacklens login --json --email ann@acme.com   # if you know the user's email, pass it to save them a step
```

The answer has `verification_uri_complete`, `user_code` and `next_step`. **Show the user the link and the
code** and ask them to open it on any device (a phone works). Then run `next_step`, which waits for their
approval and saves the key:

```sh
stacklens login --complete --json
```

The sign-in waits on this machine (not in the output) and lives 15 minutes. The new key can read; spending
needs the unlock permission, which the person ticks on the approval page. Keys last 90 days: when a command
says the key was refused or may have expired (exit 3), sign in again.

Signing up always needs the person: a verified email (email and code, or Google, LinkedIn, Microsoft). You
cannot create an account or a key on your own, and you never need to see a key: never ask the user to paste
one into the chat.

## 2. Read (free)

```sh
stacklens search hubspot --json                          # names → slugs; never guess a slug
stacklens companies search --country DE --uses software:salesforce-sales-cloud --json
stacklens products companies software hubspot-crm --country US --all --max-rows 500 --json
stacklens companies stack stripe --json
stacklens catalog locations --q germ --json              # valid values for a filter
stacklens docs search "rate limits" --json               # product documentation, no login needed
```

Every JSON answer has `_meta` with `credits_charged` and `credits_balance`. Tell the user when credits were spent.

## 3. Spend only with the user's yes, and always with a cap

Price first, show the price, get a yes, then buy exactly that price:

```sh
stacklens companies quote stripe notion-so --json                  # free: would_charge_credits, balance_after
stacklens companies unlock stripe notion-so --max-credits 2 --json

stacklens technographics quote software:hubspot-crm --filters country=DE --json   # free: quote_token, credits_required
stacklens technographics buy --quote-token <quote_token> --yes --json
```

Without `--yes` or `--max-credits N` a spending command does not run: it exits 4 and its JSON error carries the
price (and for `technographics buy`, the `quote_token`) so you can ask the user and repeat. `--max-credits N`
refuses anything that would cost more than N (exit 8). Detectors and watches spend later, per finding: create
them with `--total-cap N --max-credits N`.

Deleting, archiving, inviting people and sending to webhooks also need `--yes`, and the user's yes first.
`--dry-run` shows what any command would send, without logging in and without changing anything.

## 4. Errors

On failure stdout carries `{"error": {"code", "message", "next_step", "exit_code"}}`. Do what `next_step`
says; do not retry blindly.

| exit | meaning | what to do |
|---|---|---|
| 0 | ok | |
| 2 | bad arguments | read `message`, fix the flag (`stacklens <command> --help --json` lists flags and values) |
| 3 | not signed in, or the key was refused | `stacklens login --json` |
| 4 | refused: needs `--yes`/`--max-credits`, not enough credits, or the key lacks a permission | ask the user; for a missing permission they approve a new key: `stacklens login --json` |
| 5 | unknown tool or command | `stacklens commands --json` |
| 6 | network | retry once |
| 7 | server error | retry once, then report the `request_id` |
| 8 | over `--max-credits` | show the price, ask for a higher cap |

## 5. Find anything else

```sh
stacklens commands --json                 # every command, its flags, types, enums and examples
stacklens <command> --help --json         # one command
stacklens tools list --json               # every MCP tool, with what it costs
stacklens tools describe <tool> --json    # input schema, annotations, _meta
stacklens tools call <tool> --input '{"key": "value"}' --json
```
