# Security

## Report a problem

Please report security problems privately: open the [Security tab](https://github.com/OrhoDev/stingyroute/security/advisories/new) and choose "Report a vulnerability". Do not open a public issue for them, and leave real keys and tokens out of the report.

Say which version you use (`npm ls -g stingyroute`, or the version in the Claude Code plugin list), what an attacker could do, and how to reproduce it.

## Supported versions

Fixes go into the newest version on npm. Older versions do not get their own fixes.

## What StingyRoute handles

- API keys stay in `.env` on your computer, in plain text and protected by your user account. They go only to the provider they belong to.
- With the Claude Code plugin, Claude Code keeps its own login. StingyRoute never sees it.
- The proxy listens on `127.0.0.1` unless you change that.
- Limits and budgets stop accidents. They are not a wall against an agent that sets out to change your settings, because it runs as your user.
