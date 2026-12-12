"use strict";

// An HTTP stand-in for another computer's Agent, for checks that need a fleet
// with computers in states a test PC can't be put in (a full disk, an older
// Agent, a computer that drops off). The replies have the real Agent's shapes
// (health, /stats, /instances, /jobs, /docker/containers); `state` can be
// changed while it runs.

const http = require("http");

const GB = 1024 ** 3;

function defaultStats() {
  return {
    hostname: "fake", platform: "linux", osVersion: "Debian 13", uptimeSeconds: 86400,
    cpu: { model: "Test CPU", cores: 8, usagePercent: 7, usageReason: null },
    memory: { total: 16 * GB, used: 4 * GB, free: 12 * GB, available: 12 * GB, percent: 25 },
    disk: { mount: "/", total: 200 * GB, free: 120 * GB, used: 80 * GB, percent: 40 },
    rebootRequired: { supported: true, required: false, packages: [] },
    currentTime: new Date().toISOString(), source: "agent", instanceRoot: "/srv/anxos",
  };
}

async function startFakeFleetAgent({ deviceId, token = "fake-fleet-token", ...initial }) {
  const state = {
    build: "2.1-build220",
    stats: defaultStats(),
    instances: [],
    docker: { installed: false, daemonRunning: false, message: "Docker is not installed.", containers: [] },
    routes: {},
    requests: [],
    ...initial,
  };
  const server = http.createServer((request, response) => {
    state.requests.push(`${request.method} ${request.url}`);
    const send = (status, body) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(JSON.stringify(body));
    };
    const pathname = request.url.split("?")[0];
    const identity = { deviceId, hostname: deviceId, platform: state.stats?.platform || "linux", agentVersion: "0.1.0", agentArtifactVersion: state.build };
    if (request.headers.authorization !== `Bearer ${token}`) return send(401, { error: { code: "UNAUTHORIZED", message: "Unauthorized." } });
    if (state.routes[pathname]) return state.routes[pathname](request, send);
    if (pathname === "/api/v1/health") return send(200, { ok: true, apiVersion: "1", protocolVersion: 1, identity });
    if (pathname === "/api/v1/stats") return state.stats ? send(200, state.stats) : send(500, { error: { code: "STATS_FAILED", message: "Stats failed." } });
    if (pathname === "/api/v1/instances") return send(200, { instances: state.instances });
    if (pathname === "/api/v1/jobs") return send(200, { jobs: [], total: 0 });
    if (pathname === "/api/v1/docker/containers") return send(200, state.docker);
    return send(404, { error: { code: "NOT_FOUND", message: "Not found." } });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    state,
    token,
    url: `http://127.0.0.1:${port}`,
    // Same port again after stop(), as a computer that comes back.
    start: () => new Promise((resolve) => server.listen(port, "127.0.0.1", resolve)),
    stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

module.exports = { GB, defaultStats, startFakeFleetAgent };
