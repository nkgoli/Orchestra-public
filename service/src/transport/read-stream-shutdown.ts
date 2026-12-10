/** Own long-lived read responses so HTTP shutdown can drain ordinary commands. */
import type { ServerResponse } from "node:http";
import type { FastifyInstance } from "fastify";

/** Stop read subscriptions before Fastify waits for connections; late readers are closed too. */
export function registerReadStreamShutdown(server: FastifyInstance): (response: ServerResponse) => boolean {
  const readers = new Set<ServerResponse>();
  let closing = false;
  server.addHook("preClose", async () => {
    closing = true;
    for (const response of readers) response.destroy();
    readers.clear();
  });
  return (response) => {
    if (closing || response.destroyed) {
      response.destroy();
      return false;
    }
    readers.add(response);
    response.once("close", () => readers.delete(response));
    return true;
  };
}
