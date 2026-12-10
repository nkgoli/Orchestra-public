/** Compare a native-owned fingerprint with streamed executable bytes before admission or launch. */
import { createReadStream } from "node:fs";
import { createHash } from "node:crypto";

export async function executableMatchesFingerprint(executable: string, fingerprint: string | undefined): Promise<boolean> {
  if (!/^sha256:[a-f0-9]{64}$/u.test(fingerprint ?? "")) return false;
  try {
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(executable)) digest.update(chunk);
    return `sha256:${digest.digest("hex")}` === fingerprint;
  } catch { return false; }
}
