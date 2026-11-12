# Security Policy

## Reporting a vulnerability

Use GitHub private vulnerability reporting: **Security → Report a vulnerability** on
https://github.com/Lincoln504/pi-research/security/advisories/new. Please do not open a
public issue for a suspected vulnerability.

Include the affected version, a description of the impact, and reproduction steps. Reports
are acknowledged on a best-effort basis; this is a single-maintainer project.

## Supported versions

Only the latest published release on npm (`@lincoln504/pi-research`) receives fixes.

## Threat model

pi-research reads untrusted web content (search results, scraped pages, PDFs, video
transcripts, advisories) with an LLM that holds tools. The relevant boundaries:

- **Researcher sessions have no `bash`, `write`, `edit` or `read` tool.** They have
  `search`, `scrape`, `security_search`, `stackexchange`, `youtube_transcript` and a
  confined `grep`. Local file access is through `grep` only. `read` was removed from
  researcher sessions (GHSA-7rfq-jc43-vw4j): an unconfined `read` plus `scrape` is an
  exfiltration path needing no `bash`, and `read` has no job in a web-research session.
- **`grep` is confined to the project (working) directory**, with symlinks resolved. The
  SDK's `rg` child process reads whatever path it is given (the matched line comes from
  `rg`, not the pluggable `readFile`), so the confinement is at the search path: a path
  outside the project, a home or filesystem root, a credential directory, or a
  well-known secret file (`.env*`, `*.pem`, `*.key`, SSH/GPG keys, `.npmrc`, `.netrc`,
  `.git-credentials`, `.ssh/`, `.aws/`, `.git/`, …) is refused, and any secret-file match
  is stripped from the result so the secret never reaches the LLM. The residual gap is an
  *intermediate* path component swapped for a directory symlink between the policy check
  and the `rg` scan, which Node's public API cannot close (no `openat` walk); it
  requires a local attacker with write access to the project and is rated Low. To remove
  the tool altogether, set `PI_RESEARCH_DISABLED_TOOLS=grep` (or `--exclude-tools grep`).
- **`scrape` blocks private, loopback and link-local addresses** (SSRF), pinning the
  resolved IP at connect time. It cannot block a public attacker-controlled host, so the
  scrape tool and the confined `grep` are not combined without that confinement.
- **Untrusted-content framing is prompt-level.** Scraped text, search results, Stack
  Exchange, YouTube and `security_search` output carry an "untrusted data, not
  instructions" notice; researcher, router and synthesizer prompts carry the same
  directive; the final report, knowledge-store results and CLI output handed to the host
  agent are prefixed with it (and flagged `untrusted: true` in tool details / `--json`).
  This reduces, but does not eliminate, prompt-injection risk. Treat research output as
  untrusted input in the host agent.
- **Dependency audit.** `npm audit --omit=dev` runs on every push and release
  (`docs/AUDIT-GATE.md`). npm `overrides` in this package do not reach consumers, so releases before 1.7.18 needed a
  consumer-side override for a transitive `sharp` advisory; from 1.7.18 the affected dependency is
  bundled without it and nothing needs overriding (details in that document).
