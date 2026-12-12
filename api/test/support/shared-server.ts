// Test-only: run each Express app on one long-lived local server.
//
// supertest's request(app) starts a new server on a random port for every request and closes it
// when the response arrives. With hundreds of requests on Node 19+ (whose HTTP client keeps
// connections alive by default) a request now and then reaches a closed or different server, which
// shows up as random 401/404 responses or "socket hang up" in unrelated tests. Reusing one
// listening server per app removes that churn; supertest does not close a server it didn't start.
import * as http from "http";

const supertestPath: string = require.resolve("supertest");
const originalSupertest: any = require(supertestPath);
const servers: WeakMap<Function, http.Server> = new WeakMap();

function supertestWithSharedServer(app: any, options: any = {}): any {
  if (typeof app === "function" && !options.http2) {
    let server: http.Server = servers.get(app);
    if (!server) {
      server = http.createServer(app).listen(0, "127.0.0.1");
      server.unref();
      servers.set(app, server);
    }

    // Until the server is listening (the first request), fall back to supertest's own server.
    if (server.listening) {
      app = server;
    }
  }

  return originalSupertest(app, options);
}

Object.assign(supertestWithSharedServer, originalSupertest);
require.cache[supertestPath].exports = supertestWithSharedServer;
