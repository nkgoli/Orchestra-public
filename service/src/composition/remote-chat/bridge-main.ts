/** Explicit developer entry: private stdin launch, a local pairing invitation, and signal-driven revocation; never starts or cancels local project work. */
import process from "node:process";
import { createRemoteChatBridge, readRemoteChatLaunchPacket, remoteChatPairingForUi } from "./bridge-launch.js";

let bridge: ReturnType<typeof createRemoteChatBridge> | undefined;
try {
  const configuration = await readRemoteChatLaunchPacket(process.stdin);
  bridge = createRemoteChatBridge(configuration);
  const stop = (): void => { void bridge?.close().then(() => { process.exitCode = 0; }); };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const pairing = await bridge.start();
  // This is an explicit local UI protocol result, not an operational diagnostic or a retained log.
  process.stdout.write(`${JSON.stringify(remoteChatPairingForUi(configuration, pairing))}\n`);
  await bridge.completed();
} catch {
  await bridge?.close();
  process.stderr.write(`${JSON.stringify({ code: "REMOTE_CHAT_BRIDGE_STOPPED" })}\n`);
  process.exitCode = 1;
}
