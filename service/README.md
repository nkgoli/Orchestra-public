# Local service

The TypeScript service stores project events, accepts commands from the desktop, manages task checkouts and runs the selected agent profiles. Its loopback HTTP endpoints serve both project reads and the live event feed.

Start with [application](src/application/) for task and project behavior, [transport](src/transport/) for routes, [infrastructure](src/infrastructure/) for adapters, and [composition](src/composition/) for the assembled service. [Development setup](../DEVELOPMENT.md) lists build and test commands.
