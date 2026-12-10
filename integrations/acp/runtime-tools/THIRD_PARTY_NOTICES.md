# Runtime developer-tool notices

The Windows managed-agent runtime includes the following exact primary components:

| Component | Version | License | Upstream |
| --- | --- | --- | --- |
| CPython embeddable runtime | 3.13.17 | Python Software Foundation License | https://www.python.org/ |
| Serena (`serena-agent`) | 1.7.0 | MIT | https://github.com/oraios/serena |
| TypeScript | 5.9.3 | Apache-2.0 | https://github.com/microsoft/TypeScript |
| TypeScript Language Server | 5.1.3 | Apache-2.0 | https://github.com/typescript-language-server/typescript-language-server |
| Semgrep | 1.188.0 | LGPL-2.1-or-later | https://github.com/semgrep/semgrep |
| `proxy-tools` | 0.1.0 | MIT | https://github.com/jtushman/proxy_tools |

`runtime-tools.lock.json` is the exact package and artifact inventory for both isolated Python
environments. Each installed wheel retains its distribution metadata and packaged license files
under its `.dist-info` directory. CPython's full license is packaged as `python/LICENSE.txt`.
The bundled npm packages retain their package metadata and license files. Semgrep's license text
is packaged with its distribution. The build-only pip artifact is hash
pinned by the lock but is removed from the shipped runtime.

The presence of a package in the runtime does not grant it Orchestra project authority. Serena
and Semgrep remain third-party, runtime-owned MCP servers under ADR-017, ADR-052, and ADR-118.

Orchestra's Semgrep launch adapter (ADR-246) configures private loopback HTTP,
adds an explicit per-call scan `config` parameter, and keeps the upstream scanner
from applying parent Git-ignore rules to the temporary copies of supplied files.
Upstream packages and the native scan engine remain hash-pinned and unchanged.
