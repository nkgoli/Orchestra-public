# Service ports

Ports define the interfaces consumed by the service’s application and domain code. Implementations live in [infrastructure](../infrastructure/) and are wired in [composition](../composition/). The [testkit](../../../testkit/) provides controllable replacements for clocks, providers and execution so tests can observe retries, cancellation and state changes.

An event append, its receipt and any projections it owns must agree on the resulting state. Operations that can be retried or delivered more than once retain their idempotency and assignment checks across the port.
