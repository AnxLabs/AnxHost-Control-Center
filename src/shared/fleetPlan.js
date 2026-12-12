"use strict";

// Build 220-C: a Blueprint deployed to more than one computer
// (docs/anxhost/BLUEPRINTS.md).
//
// Pure. Placement is explicit and chosen at deploy time: every service names
// its computer, AnxHost never picks or moves one, and the placement is not
// part of the Blueprint file. Each computer's share is planned with the same
// rules as a single-computer deployment (buildDeploymentPlan), so a check that
// blocks there blocks here. This file only splits the work, merges the results
// and says what crossing computers means.

const { orderServices } = require("./blueprintModel");
const { SEVERITY_ORDER, buildDeploymentPlan } = require("./blueprintPlan");

// What a multi-computer record stores where a single-computer one stores its
// computer. Build 219 doesn't know per-service computers; it can't find a
// computer with this id, so it refuses instead of using the wrong one.
const MULTIPLE_NODE_ID = "multiple";

function serviceNodeId(deployment, service) {
  if (service?.nodeId) return service.nodeId;
  return deployment?.nodeId === MULTIPLE_NODE_ID ? null : deployment?.nodeId || null;
}

function deploymentNodeIds(deployment) {
  return [...new Set((deployment?.services || []).map((service) => serviceNodeId(deployment, service)).concat(deployment?.nodeId === MULTIPLE_NODE_ID ? [] : [deployment?.nodeId || null]))];
}

// A service still has work left when it isn't installed, or its backup
// schedule wasn't saved.
function hasWorkLeft(service) {
  return service.state !== "done" || Boolean(service.backup && service.backup.state !== "done");
}

// { serviceKey: nodeId } for every service. A service without its own choice
// uses `nodeId`, the computer chosen for the whole Blueprint; with neither it
// is listed in `missing`.
function resolvePlacement(blueprint, { placement = null, nodeId = null, deployment = null } = {}) {
  const resolved = {};
  const missing = [];
  for (const service of blueprint.services) {
    const recorded = deployment?.services?.find((entry) => entry.key === service.key);
    const target = deployment
      ? serviceNodeId(deployment, recorded || null)
      : (placement && typeof placement[service.key] === "string" && placement[service.key]) || nodeId || null;
    if (target || (!placement && !deployment)) resolved[service.key] = target;
    else missing.push(service.key);
  }
  return { placement: resolved, missing, nodeIds: [...new Set(Object.values(resolved))] };
}

// The part of a Blueprint one computer runs. Dependencies on services
// elsewhere are dropped here and put back on the merged steps.
function shareForComputer(blueprint, placement, nodeId) {
  const services = blueprint.services.filter((service) => placement[service.key] === nodeId);
  const keys = new Set(services.map((service) => service.key));
  return { ...blueprint, services: services.map((service) => ({ ...service, dependsOn: (service.dependsOn || []).filter((key) => keys.has(key)) })) };
}

// computers: [{ node: { id, name, local }, facts }], one per nodeId in placement.
// A computer whose services are all finished needs no facts (idle: true).
function buildFleetPlan({ blueprint, catalog, placement, missing = [], computers = [], deployment = null, activeDeployments = [] }) {
  const plans = computers.map(({ node, facts, idle = false }) => {
    const share = shareForComputer(blueprint, placement, node.id);
    const keys = new Set(share.services.map((service) => service.key));
    const plan = buildDeploymentPlan({
      blueprint: share,
      catalog,
      facts: facts || {},
      node,
      deployment: deployment ? { ...deployment, services: deployment.services.filter((entry) => keys.has(entry.key)) } : null,
      activeDeployments: activeDeployments.map((entry) => (deploymentNodeIds(entry).includes(node.id) ? { ...entry, nodeId: node.id } : entry)),
    });
    // Nothing is installed there any more, so nothing about it can block.
    return { node, idle, plan: idle ? { ...plan, findings: [], canDeploy: true, approvals: [], needsDependencyApproval: false, eulas: [], secrets: [] } : plan };
  });
  if (plans.length === 1 && !missing.length) {
    const only = plans[0];
    return { ...only.plan, multiple: false, steps: only.plan.steps.map((step) => ({ ...step, nodeId: only.node.id || null, nodeName: only.plan.computer.name })), computers: [computerSummary(only)] };
  }

  const stepByKey = new Map();
  for (const { node, plan } of plans) for (const step of plan.steps) stepByKey.set(step.key, { ...step, nodeId: node.id, nodeName: plan.computer.name });
  const serviceByKey = new Map(blueprint.services.map((service) => [service.key, service]));
  const steps = orderServices(blueprint.services).map((key) => stepByKey.get(key)).filter(Boolean)
    .map((step) => ({ ...step, dependsOn: serviceByKey.get(step.key).dependsOn || [] }));

  const findings = [];
  for (const key of missing) {
    findings.push({ severity: "block", code: "PLACEMENT_REQUIRED", title: `Choose a computer for ${serviceByKey.get(key).name}`, detail: "Every service needs a computer. AnxHost doesn't choose one for you.", service: key });
  }
  for (const { node, plan } of plans) {
    for (const entry of plan.findings) {
      // One licence covers every computer; everything else is about one.
      if (entry.code === "EULA_REQUIRED") {
        if (!findings.some((item) => item.code === "EULA_REQUIRED" && item.title === entry.title)) findings.push(entry);
      } else findings.push({ ...entry, nodeId: node.id, nodeName: plan.computer.name });
    }
  }
  for (const step of steps) {
    for (const dependency of step.dependsOn) {
      const other = stepByKey.get(dependency);
      if (!other || other.nodeId === step.nodeId || step.done) continue;
      findings.push({
        severity: "warn",
        code: "CROSS_COMPUTER_DEPENDENCY",
        title: `${step.name} and ${other.name} are on different computers`,
        detail: `AnxHost installs ${other.name} on ${other.nodeName} first, then ${step.name} on ${step.nodeName}. It doesn't connect them: in ${step.name}'s settings, enter an address where ${step.nodeName} can reach ${other.nodeName}${other.ports.length ? ` (port ${other.ports.join(", ")})` : ""}.`,
        service: step.key,
      });
    }
  }
  findings.sort((left, right) => SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity]);

  const names = plans.map(({ plan }) => plan.computer.name);
  const first = plans[0]?.plan;
  return {
    blueprintId: blueprint.id,
    blueprintName: blueprint.name,
    deploymentKey: `${first?.deploymentKey?.split("@")[0] || blueprint.id}@${MULTIPLE_NODE_ID}`,
    multiple: true,
    computer: { nodeId: MULTIPLE_NODE_ID, name: names.length ? names.join(" and ") : "No computer chosen", local: false, platform: null, platformLabel: "", architecture: null, agentBuild: null, cpuCores: null },
    computers: plans.map(computerSummary),
    resources: null,
    steps,
    findings,
    canDeploy: !findings.some((entry) => entry.severity === "block"),
    approvals: findings.filter((entry) => entry.severity === "approve").map((entry) => entry.code),
    needsDependencyApproval: plans.some(({ plan }) => plan.needsDependencyApproval),
    eulas: [...new Set(plans.flatMap(({ plan }) => plan.eulas))],
    secrets: plans.flatMap(({ plan }) => plan.secrets),
    interruptions: [
      "Services install one at a time, in the order shown, whichever computer they're on.",
      "If one computer fails, services that don't need it still install. Nothing is moved to another computer.",
      ...new Set(plans.flatMap(({ plan }) => plan.interruptions)),
    ],
  };
}

function computerSummary({ node, idle, plan }) {
  return { ...plan.computer, idle, resources: plan.resources, services: plan.steps.map((step) => step.key), canDeploy: plan.canDeploy, local: node.local === true };
}

module.exports = {
  MULTIPLE_NODE_ID,
  buildFleetPlan,
  deploymentNodeIds,
  hasWorkLeft,
  resolvePlacement,
  serviceNodeId,
  shareForComputer,
};
