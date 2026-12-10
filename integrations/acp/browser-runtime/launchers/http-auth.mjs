/** Authenticate the pinned Playwright child's actual HTTP listener while retaining its CLI and MCP lifecycle. */
import { timingSafeEqual } from "node:crypto";
import { Server } from "node:http";

let installed = false;

/** Consume the private launch credential before importing upstream code or launching browser subprocesses. */
export function takeBearerToken(environment = process.env) {
  const token = environment.ORCHESTRA_MCP_BEARER_TOKEN;
  delete environment.ORCHESTRA_MCP_BEARER_TOKEN;
  if (typeof token !== "string" || !/^[a-f0-9]{64}$/u.test(token))
    throw new Error("MCP_BUNDLED_AUTHENTICATION_REQUIRED");
  return token;
}

/** Gate incoming events in this dedicated process, before any upstream request listener can run. No proxy is opened. */
export function installHttpAuthentication(token) {
  if (installed || typeof token !== "string" || !/^[a-f0-9]{64}$/u.test(token))
    throw new Error("MCP_BUNDLED_AUTHENTICATION_REQUIRED");
  installed = true;
  const expected = Buffer.from("Bearer " + token);
  const emit = Server.prototype.emit;
  Server.prototype.emit = function (event, ...args) {
    if (["request", "checkContinue", "checkExpectation", "upgrade", "connect"].includes(event)) {
      const [request, response] = args;
      const actual = Buffer.from(request.headers.authorization ?? "");
      const count = request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === "authorization").length;
      if (count !== 1 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        if (event === "upgrade" || event === "connect") response.end("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        else {
          response.writeHead(401, { "WWW-Authenticate": "Bearer", "Cache-Control": "no-store", "Connection": "close" });
          response.end();
        }
        return true;
      }
    }
    return emit.call(this, event, ...args);
  };
}
