# Security policy

## Report a vulnerability

Please don't report security problems in public issues, discussions or pull requests.

Report them privately through GitHub: open the repository's **Security** tab and select **Report a vulnerability**. Include:

- What the problem is and what an attacker could do with it.
- The steps or a proof of concept to reproduce it, with the version or commit you tested.
- Any diagnostic ID from an error message. A [support bundle](docs/troubleshooting.md#collect-diagnostics) can help, and it never includes prompts, chat, credentials, paths or project data.

Don't include real credentials, private code or personal data in a report.

## Scope

In scope:

- The desktop app, the native shell and the `orchestra` command
- The local Orchestra service and the Orchestra runner
- The launchers and protections Orchestra puts around the bundled tool servers
- Design rendering and the Preview isolation
- The phone-access gateway and the remote-machine connection

Out of scope: vulnerabilities in third-party agents, model providers, MCP servers or the bundled tools themselves. Report those to their maintainers. If Orchestra's use of one of them creates the problem, report it here.

## Supported versions

Fixes are made on the `main` branch and in the next release. Use the latest release or the latest `main`.

## How Orchestra protects you

The [security model](docs/architecture/security-model.md) describes the trust boundaries, who may do what, how credentials are kept and what leaves your computer.
