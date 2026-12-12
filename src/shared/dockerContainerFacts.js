(function initializeDockerContainerFacts(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AnxDockerContainerFacts = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createDockerContainerFactsApi() {
  "use strict";

  // `docker ps` has no restart policy, and reports health only for a container
  // that has a health check, so the details panel printed "Unavailable" for
  // healthy containers (ANXH-BL-3). `docker inspect` has both. These functions
  // keep four answers apart: a real value, "there is none", "not read yet" and
  // "could not be read".
  const HEALTH_LABELS = Object.freeze({
    healthy: "Healthy",
    unhealthy: "Unhealthy",
    starting: "Starting (health check has not passed yet)",
  });

  const POLICY_LABELS = Object.freeze({
    no: "Never restarts by itself",
    always: "Always",
    "unless-stopped": "Unless stopped",
  });

  function readInspectFacts(payload) {
    const list = Array.isArray(payload?.inspect) ? payload.inspect : Array.isArray(payload) ? payload : [];
    const entry = list[0];
    if (!entry || typeof entry !== "object" || !entry.State || !entry.HostConfig) return null;
    const policy = entry.HostConfig.RestartPolicy;
    const retries = Number(policy?.MaximumRetryCount);
    const healthStatus = String(entry.State.Health?.Status || "").toLowerCase();
    return {
      id: String(entry.Id || ""),
      // Docker stores an unset policy as "".
      restartPolicy: policy && typeof policy === "object" ? String(policy.Name || "no").toLowerCase() : null,
      maximumRetryCount: Number.isFinite(retries) ? retries : 0,
      hasHealthCheck: Boolean(healthStatus) && healthStatus !== "none",
      health: healthStatus,
    };
  }

  function describeRead(read) {
    return read === "failed" ? "Couldn't be read" : "Checking...";
  }

  // `listed` is the health from the container list: it is newer than the
  // inspect reply, and only present when the container has a health check.
  function describeHealth(listed, facts, read) {
    const live = HEALTH_LABELS[String(listed || "").toLowerCase()];
    if (live) return live;
    if (!facts) return describeRead(read);
    if (!facts.hasHealthCheck) return "No health check";
    return HEALTH_LABELS[facts.health] || `Docker reports "${facts.health}"`;
  }

  function describeRestartPolicy(facts, read) {
    if (!facts) return describeRead(read);
    if (facts.restartPolicy === null) return "Not reported by Docker";
    if (facts.restartPolicy === "on-failure") {
      return facts.maximumRetryCount > 0 ? `On failure (up to ${facts.maximumRetryCount} times)` : "On failure";
    }
    return POLICY_LABELS[facts.restartPolicy] || facts.restartPolicy;
  }

  return { describeHealth, describeRestartPolicy, readInspectFacts };
});
