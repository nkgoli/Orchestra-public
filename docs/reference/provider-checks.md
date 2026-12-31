# Check a provider and model

**Settings → Agents** shows which runtimes are available. Before assigning a model to work that needs file edits, images or long conversations, you can test the exact combination on Windows. These checks leave project assignments and settings alone.

## Check a model in Settings

1. Under **Settings → Agents**, expand **Capability checks** for Codex, Claude Code, GitHub Copilot, Muse Code or local Ollama.
2. Choose a model to see its last check, runtime version and results for tool use, file edits, session recovery and image input. Opening the panel and choosing a model only read saved results.
3. Select **Test model** or **Retest model**. Review the account and model. Select **Run live check** to start up to three turns, or **Cancel** to leave the saved result alone. A provider can charge for these turns. Local Ollama checks use this computer’s resources.
4. You can leave Settings during a check. Reopen it to see the latest results. A failed check shows where it stopped. Later checks stay untested. Resolve any sign-in or quota issue before starting another check.

Orchestra uses generated examples in a temporary workspace. It keeps the latest recorded result for each tested provider and model locally. Changes to the provider configuration or runtime can mark results **Stale**. Retest before relying on them. These checks do not change Task assignments or provider preferences.

## Check from the command line

From the [development checkout](../../DEVELOPMENT.md), run a dry run with `npm.cmd run check:provider`. It lists supported providers and sends no model requests.

### Run one live check

Use a Windows Development installation with a current runtime pack. Compile the service with `npm.cmd run build -w @orchestra/service`. Choose an exact model ID from the provider. Supported routes are `codex`, `claude`, `copilot`, `muse` and `ollama`. The first four use the installed CLI's sign-in. The Ollama check accepts only models identified as local by the default server on this computer.

**A live check may use credits.** It starts up to three model turns in series. The first two run a normal write-capable ACP host in a new temporary workspace. Use a trusted installation and account. Provider settings, tools and history retention still apply. Skip local inference if loading a model could stress your GPU.

Replace `MODEL_ID` with the model ID before running the example.

```powershell
$previous = $env:LIVE_PROVIDER_TESTS
try {
    $env:LIVE_PROVIDER_TESTS = "1"
    npm.cmd run check:provider -- --live --provider codex --model MODEL_ID
} finally {
    $env:LIVE_PROVIDER_TESTS = $previous
}
```

The command checks the Development installation and runtime bundle before starting a provider. It sends synthetic material and opens no Orchestra project. The command removes its temporary directory when finished. A cleanup failure appears in the report. Provider-side histories may persist.

## Read the result

The command-line JSON report identifies the selected provider, model, time and runtime digest. It omits prompts, replies, paths, account information and image contents.

| Check | What earns a verified result |
| --- | --- |
| `tools` | A completed tool event and the random file token returned or written correctly |
| `editing` | The existing result file actually changed to the expected token |
| `resume` | A newly launched host reopens the required conversation and recalls a separate random code without a reported tool call |
| `vision` | A separate read-only session answers a random 4 × 4 image challenge without a reported tool call |

A single success demonstrates that operation on this route. It does not certify overall model quality or support for every MCP. A CLI can apply its own routing rules. The check binds the selected model through Orchestra's normal adapter and cannot attest to the vendor's internal routing.

- `unproven` means the turn finished without sufficient evidence. For example, a model can understand an image and still answer in the wrong format.
- `untested` means the check did not finish. Look at `stoppedAt` and `reason`. A sign-in failure or uncertain result ends the run without an automatic retry.
- `notAdvertised` means the local Ollama route did not report image support and the check skipped the image turn.

The exit code is 0 for a dry run or four verified capabilities, 1 for an incomplete check and 2 for invalid live options. Rerun after changing the model, CLI or runtime. For a full project exercise, see [Development setup](../../DEVELOPMENT.md).
