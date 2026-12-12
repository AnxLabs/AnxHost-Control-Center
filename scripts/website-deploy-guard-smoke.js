// The website deploy guard (ANXH-BL-1): it sends the workflow's read-only token
// to the GitHub API, never prints it, and refuses to deploy whenever GitHub's
// answer is missing, refused or different from website/config.js.
//
// The guard runs as a real child process, the way the workflow runs it. Only
// `fetch` is replaced, by a preload that records the request it was given.
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.resolve(__dirname, "..");
const script = path.join(root, "scripts", "verify-website-config-vs-stable.js");
const guard = require(script);
const TOKEN = "ghs_FAKEtokenForTheDeployGuardSmoke0000";
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "anxos-deploy-guard-"));

const config = fs.readFileSync(path.join(root, "website", "config.js"), "utf8");
const tag = guard.configReleaseTag(config);
const files = guard.configAssetFileNames(config);
const stable = { tag_name: tag, draft: false, prerelease: false, published_at: "2026-12-09T00:00:00Z", assets: files.map((name) => ({ name })) };
const candidate = { ...stable, tag_name: "v9.9-build999", prerelease: true, published_at: "2026-12-30T00:00:00Z" };

const preload = path.join(temp, "fake-fetch.js");
fs.writeFileSync(preload, `
const fs = require("fs");
const reply = JSON.parse(process.env.FAKE_REPLY);
globalThis.fetch = async (url, options = {}) => {
  fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ url: String(url), headers: options.headers || {}, hasSignal: Boolean(options.signal) }));
  if (reply.throws) throw Object.assign(new TypeError("invalid header value " + JSON.stringify(options.headers)), {});
  return new Response(reply.raw ?? JSON.stringify(reply.body), { status: reply.status || 200, headers: reply.headers || {} });
};
`);

function run(reply, env = {}) {
  const record = path.join(temp, "request.json");
  fs.rmSync(record, { force: true });
  const childEnv = { ...process.env, ...env, FAKE_REPLY: JSON.stringify(reply), FAKE_RECORD: record };
  delete childEnv.STABLE_LATEST_TAG;
  if (!("GITHUB_TOKEN" in env)) delete childEnv.GITHUB_TOKEN;
  const result = spawnSync(process.execPath, ["-r", preload, script], { cwd: root, env: childEnv, encoding: "utf8", timeout: 60000 });
  const request = fs.existsSync(record) ? JSON.parse(fs.readFileSync(record, "utf8")) : null;
  const output = `${result.stdout}${result.stderr}`;
  assert(!output.includes(TOKEN), "The guard printed its token.");
  return { code: result.status, output, request };
}

try {
  const withToken = { GITHUB_TOKEN: TOKEN };

  // W1: the token is sent, to api.github.com only, and a matching site passes.
  const ok = run({ body: [candidate, stable] }, withToken);
  assert.strictEqual(ok.code, 0, ok.output);
  assert.strictEqual(new URL(ok.request.url).origin, "https://api.github.com");
  assert.strictEqual(ok.request.headers.authorization, `Bearer ${TOKEN}`, "The guard must authenticate its GitHub request.");
  assert.strictEqual(ok.request.hasSignal, true, "The request must have a time limit.");
  console.log("W1 authenticated request, release candidate ignored, matching site passes");

  // W2: a local run has no token and sends no empty credential.
  const anonymous = run({ body: [stable] }, { GITHUB_TOKEN: "  " });
  assert.strictEqual(anonymous.code, 0, anonymous.output);
  assert(!("authorization" in anonymous.request.headers), "No token must mean no authorization header.");
  console.log("W2 no token, no authorization header");

  // W3: every unusable answer refuses the deploy.
  const refused = {
    "rate limit (403)": [{ status: 403, body: { message: "API rate limit exceeded" }, headers: { "x-ratelimit-remaining": "0" } }, /HTTP 403, GitHub API rate limit reached/],
    "rate limit (429)": [{ status: 429, body: {}, headers: { "x-ratelimit-remaining": "0" } }, /HTTP 429, GitHub API rate limit reached/],
    "bad token (401)": [{ status: 401, body: { message: "Bad credentials" } }, /HTTP 401\)/],
    "server error (500)": [{ status: 500, body: {} }, /HTTP 500\)/],
    "not JSON": [{ raw: "<html>sorry</html>" }, /not valid JSON/],
    "an object, not a list": [{ body: { message: "moved" } }, /No stable/],
    "no releases": [{ body: [] }, /No stable/],
    "only a release candidate": [{ body: [candidate] }, /No stable/],
    "the request failed": [{ throws: true }, /\(TypeError\)/],
  };
  for (const [name, [reply, pattern]] of Object.entries(refused)) {
    const result = run(reply, withToken);
    assert.strictEqual(result.code, 1, `${name}: must refuse. ${result.output}`);
    assert.match(result.output, pattern, name);
  }
  console.log(`W3 ${Object.keys(refused).length} unusable replies each refuse the deploy`);

  // W4: the metadata checks still decide with a token.
  const build = guard.configBuildNumber(config);
  const olderTag = run({ body: [{ ...stable, tag_name: tag.replace(String(build), String(build - 1)) }] }, withToken);
  assert.strictEqual(olderTag.code, 1);
  assert.match(olderTag.output, /advertises build/);
  const otherTag = run({ body: [{ ...stable, tag_name: `${tag}-rc2` }] }, withToken);
  assert.strictEqual(otherTag.code, 1);
  assert.match(otherTag.output, /advertises tag/);
  const missingAsset = run({ body: [{ ...stable, assets: stable.assets.slice(1) }] }, withToken);
  assert.strictEqual(missingAsset.code, 1);
  assert(missingAsset.output.includes(files[0]), missingAsset.output);
  console.log("W4 build, tag and asset checks unchanged");

  // W5: the workflow gives the token to the guard's step only, and stays read-only.
  const workflow = fs.readFileSync(path.join(root, ".github", "workflows", "cloudflare-pages-deploy.yml"), "utf8").replace(/\r\n/g, "\n");
  assert.match(workflow, /\npermissions:\n {2}contents: read\n\n/, "The deploy workflow must keep read-only permissions.");
  const steps = workflow.split(/\n {6}- name: /);
  const holders = steps.filter((step) => step.includes("github.token")).map((step) => step.split("\n")[0]);
  assert.deepStrictEqual(holders, ["Refuse inconsistent or stale website metadata"]);
  assert(!/\$\{?GITHUB_TOKEN|set -\w*x/.test(workflow), "No step may expand the token or trace its commands.");
  console.log("W5 workflow token is read-only and limited to the guard step");

  console.log("Website deploy guard smoke passed.");
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
