(function initializeHealthStability(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.AnxHealthStability = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createHealthStabilityApi() {
  "use strict";

  // A computer's health is read from several checks that run at different times.
  // Judging only the newest pass made it flap (ANXH-BL-2): one busy CPU sample
  // was a warning, a check that had not run for a minute turned a real problem
  // into "Healthy", and every change raised another alert.
  //
  // The rules, per computer and per check:
  // - a definite failure (rejected credential, full disk, failed server) counts
  //   the first time it is seen;
  // - a noisy measurement (CPU, memory, latency) counts only when separate
  //   samples agree, in both directions;
  // - a check with no fresh answer keeps its last known problem, marked as such.
  //   No answer is never good news, and never a new failure;
  // - one problem gives one alert, and one recovery once it has really ended.
  const DEFAULTS = Object.freeze({
    measurementSamples: 3,
    measurementSpanMs: 10 * 1000,
    recoverySamples: 2,
    incidentRecoveryMs: 60 * 1000,
  });

  const SEVERITY = Object.freeze({ Healthy: 0, Warning: 1, Degraded: 2 });

  function severityOf(state) {
    return Object.prototype.hasOwnProperty.call(SEVERITY, state) ? SEVERITY[state] : null;
  }

  function formatAge(ms) {
    const minutes = Math.round(Math.max(0, ms) / 60000);
    if (minutes < 1) return "less than a minute ago";
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`;
  }

  function sampleTime(category, now) {
    const value = typeof category.checkedAt === "number" ? category.checkedAt : Date.parse(category.checkedAt || "");
    return Number.isFinite(value) ? value : now;
  }

  function createHealthStabilizer(options = {}) {
    const limits = { ...DEFAULTS, ...options };
    const computers = new Map();

    function memoryFor(key) {
      if (!computers.has(key)) computers.set(key, { checks: new Map(), incident: null, clearSince: null });
      return computers.get(key);
    }

    // Counts separate samples of the same new reading. Drawing the page twice
    // from one sample must not count twice.
    function confirmed(memory, severity, at, samples, spanMs) {
      const pending = memory.pending?.severity === severity ? memory.pending : { severity, times: [] };
      if (!pending.times.includes(at)) pending.times.push(at);
      memory.pending = pending;
      return pending.times.length >= samples && Math.max(...pending.times) - Math.min(...pending.times) >= spanMs;
    }

    function stabilizeCategory(checks, category, now) {
      const severity = severityOf(category.state);
      const readable = category.applicable !== false && category.current !== false && !category.stale && severity !== null;
      if (!readable) {
        // "Does not apply" and "never tested" end what was known; a missing or
        // old answer does not.
        if (category.applicable === false || category.state === "Unavailable" || category.state === "Not Tested") {
          checks.delete(category.id);
          return category;
        }
        const known = checks.get(category.id)?.shown;
        if (!known || !severityOf(known.state)) return category;
        return {
          ...category,
          state: known.state,
          issueCount: known.issueCount,
          evidence: `Last known ${formatAge(now - known.at)}: ${known.evidence}`,
          checkedAt: known.checkedAt,
          stale: true,
          lastKnown: true,
        };
      }

      const at = sampleTime(category, now);
      const memory = checks.get(category.id) || { shown: null, pending: null };
      checks.set(category.id, memory);
      const shown = memory.shown;
      const shownSeverity = shown ? severityOf(shown.state) : 0;

      if (category.measurement === true && severity > shownSeverity
        && !confirmed(memory, severity, at, limits.measurementSamples, limits.measurementSpanMs)) {
        return shown && shownSeverity
          ? { ...category, state: shown.state, issueCount: shown.issueCount, unconfirmed: true }
          : { ...category, state: "Healthy", issueCount: 0, unconfirmed: true };
      }
      if (shown?.measurement === true && severity < shownSeverity
        && !confirmed(memory, severity, at, limits.recoverySamples, 0)) {
        return { ...category, state: shown.state, issueCount: shown.issueCount, recovering: true };
      }
      memory.pending = null;
      memory.shown = {
        state: category.state,
        issueCount: category.issueCount,
        evidence: category.evidence,
        checkedAt: category.checkedAt,
        measurement: category.measurement === true,
        at,
      };
      return category;
    }

    function stabilize(key, categories = [], now = Date.now()) {
      const { checks } = memoryFor(key);
      return categories.map((category) => stabilizeCategory(checks, category, now));
    }

    // Returns "opened" or "recovered" once per problem, otherwise null.
    // `quietStart` is a problem another alert already reports (a computer that
    // was offline before it was looked at): it is tracked, but not announced.
    function trackIncident(key, { state, quietStart = false } = {}, now = Date.now()) {
      const memory = memoryFor(key);
      const firstLook = !memory.looked;
      const severity = severityOf(state);
      if (severity === null) return null;
      memory.looked = true;
      if (severity === SEVERITY.Degraded) memory.clearSince = null;
      else if (memory.clearSince === null) memory.clearSince = now;
      if (severity === SEVERITY.Degraded) {
        if (memory.incident) {
          memory.incident.clearSince = null;
          return null;
        }
        const announced = !(firstLook && quietStart);
        memory.incident = { openedAt: now, clearSince: null, announced };
        return announced ? "opened" : null;
      }
      if (!memory.incident) return null;
      if (memory.incident.clearSince === null) {
        memory.incident.clearSince = now;
        return null;
      }
      if (now - memory.incident.clearSince < limits.incidentRecoveryMs) return null;
      const { announced } = memory.incident;
      memory.incident = null;
      return announced ? "recovered" : null;
    }

    // True once a computer has had no problem for as long as a recovery takes,
    // whether or not a problem was seen since AnxHost started.
    function isClear(key, now = Date.now()) {
      const memory = memoryFor(key);
      return !memory.incident && memory.clearSince !== null && now - memory.clearSince >= limits.incidentRecoveryMs;
    }

    function forget(key) {
      computers.delete(key);
    }

    return { stabilize, trackIncident, isClear, forget };
  }

  return { DEFAULTS, createHealthStabilizer, formatAge, severityOf };
});
