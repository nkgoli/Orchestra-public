# Contracts

This directory contains shared schemas for events, commands, task and project records, and remote execution. The [wire package](wire/) supplies validators used by the desktop and service. The [API description](api/openapi.v1.json) covers representative HTTP routes and reusable transport components.

When changing a persisted record, keep existing readers and saved data compatible. For commands, retain version and idempotency checks where the contract requires them. Contract examples and checks live under [test](test/).
