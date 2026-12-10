# Remote machines

Pair another Windows computer running Orchestra, and its agents can run Tasks for your team: a desktop with a big GPU for a local model, say, or a second machine with an agent you don't have here. You stay on your own computer; the Agent and the record stay there too.

```mermaid
sequenceDiagram
    participant You as Your computer
    participant Other as Other computer
    Other->>Other: Test agents and make this computer available
    Other-->>You: Pairing code (you paste it)
    You->>Other: Connect computer (code + address)
    Note over You,Other: Encrypted, mutually authenticated connection
    You->>Other: A Task with the project context it needs (signed)
    Other->>Other: The agent works within its budgets
    Other-->>You: The signed result
    You->>You: Verify, check and merge as usual
```

## Share a computer

On the computer whose agents you want to share:

1. Open **Settings → Remote machines**. Under **Share this computer**, select **Test agents and make this computer available**.
2. Orchestra tests each installed agent and model. Each exact agent and model must pass on that installation before it's offered. The list shows **Available for remote sharing**, **Qualification required**, or **Retest required** when the agent or its test has changed since.
3. Optionally, enter the address the other computer should use. Leave it blank when this computer's name works on the other machine.
4. Orchestra copies a **Pairing code**. It expires in seven days. Treat it like a password until the computers are connected.

**Make a new pairing code** replaces the code. **Stop sharing this computer** stops the remote agents; sessions in progress are interrupted, and old pairing codes stop working.

## Connect to it

On your own computer:

1. Open **Settings → Remote machines**.
2. Under **Connect another computer**, enter its computer name, LAN address or VPN address, and paste its pairing code. **Nearby computers** lists Orchestra computers visible on your private network; pairing them still needs their code.
3. Select **Connect computer**. Its available agents can now be chosen for the team: use **Connect** or **Change runtime** in [Team setup](team-and-models.md).

**Disconnect** under **Connected computers** removes a computer.

## What the other computer receives

- **Only what the Task needs.** The Agent decides how much of the project a Task sends: part of it, the whole project, a Git-based copy, or the changes since last time. The package is signed.
- **Bounded work.** Each Task runs within limits for tokens, time, CPU, memory and disk.
- **Verified results.** Results come back signed. Your computer verifies them, then runs checks and merges them like any other result.
- **A fresh conversation per attempt.** A retry on a remote computer gets the complete prompt again.

The two computers talk over an encrypted, mutually authenticated connection set up by the pairing code.

## If it doesn't connect

| Message | Fix |
| --- | --- |
| No agent passed remote-sharing qualification. | Review the agent results on the sharing computer and try again. |
| The remote computer could not be connected. | Check that both computers are online, and use a fresh code. |
| Nearby discovery is unavailable on this network. | Enter the address yourself; manual pairing still works. |

## Related

- [Team and models](team-and-models.md)
- [Security model](../architecture/security-model.md#remote-access)
- [Settings → Remote machines](../reference/settings.md#remote-machines)
