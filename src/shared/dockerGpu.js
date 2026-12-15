"use strict";

// Build 221: GPU access for a container, as one named choice. A request says
// `gpu: "nvidia"` or `gpu: "amd"` and the arguments below are the only ones it
// can produce. Free-form device passthrough (`device`, `devices`) stays refused
// at every trust level by workloadTrustPolicy.js.
//
// Offered on Linux only: that is what Ollama documents for both vendors. Docker
// Desktop on Windows has no documented way to pass an AMD card on, so it is
// refused in words instead of starting a container that quietly uses the CPU.

const GPU_PROFILES = Object.freeze({
  nvidia: Object.freeze({ label: "NVIDIA GPU", args: Object.freeze(["--gpus", "all"]), devices: Object.freeze([]) }),
  amd: Object.freeze({ label: "AMD GPU", args: Object.freeze(["--device", "/dev/kfd", "--device", "/dev/dri"]), devices: Object.freeze(["/dev/kfd", "/dev/dri"]) }),
});

// null when no GPU was asked for; an unknown value is an error, never ignored.
function readGpuChoice(value) {
  if (value === undefined || value === null || value === "" || value === "none") return null;
  if (typeof value === "string" && Object.hasOwn(GPU_PROFILES, value)) return value;
  throw Object.assign(new Error("Choose NVIDIA, AMD or no GPU."), { code: "INVALID_DOCKER_GPU", statusCode: 400 });
}

// Why this computer cannot give a container that GPU, or null when it can.
// `runtimes` are Docker's registered runtimes, or null when not known.
function findGpuProblem(gpu, { platform = process.platform, fileExists, runtimes = null } = {}) {
  const profile = GPU_PROFILES[gpu];
  if (!profile) return null;
  if (platform !== "linux") return `A container can use the ${profile.label} only on a Linux computer. On this computer, install Ollama itself instead: AnxHost finds it and manages its models.`;
  const missing = profile.devices.filter((device) => !fileExists(device));
  if (missing.length) return `This computer does not offer its AMD GPU to programs (${missing.join(" and ")} is missing). Install the AMD ROCm driver, or choose no GPU.`;
  if (gpu === "nvidia" && !(runtimes || []).includes("nvidia")) return "Docker on this computer is not set up for the NVIDIA GPU. Install the NVIDIA Container Toolkit, or choose no GPU.";
  return null;
}

// What an existing container was given, from `docker inspect`. `other` lists
// devices that none of the choices above explains.
function readContainerGpu(entry = {}) {
  const host = entry?.HostConfig || {};
  const requests = Array.isArray(host.DeviceRequests) ? host.DeviceRequests : [];
  const devices = (Array.isArray(host.Devices) ? host.Devices : []).map((device) => String(device?.PathOnHost || "")).filter(Boolean);
  const nvidia = requests.some((request) => request?.Driver === "nvidia" || (request?.Capabilities || []).flat().includes("gpu"));
  const amd = GPU_PROFILES.amd.devices.every((device) => devices.includes(device));
  const other = devices.filter((device) => !(amd && GPU_PROFILES.amd.devices.includes(device)));
  if (nvidia && amd) other.push(...GPU_PROFILES.amd.devices);
  return { gpu: nvidia ? "nvidia" : amd ? "amd" : null, other };
}

module.exports = { GPU_PROFILES, findGpuProblem, readContainerGpu, readGpuChoice };
