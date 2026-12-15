import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [command, bundleId, marketingVersion, buildNumber, waitMinutes, testflightGroup] = process.argv.slice(2);
const { ASC_KEY_FILE, ASC_KEY_ID, ASC_ISSUER_ID } = process.env;

const ATTEMPTS = 4;
const LONGEST_RETRY_AFTER = 60;

class PassingRefusal extends Error {}

function base64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function token() {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: ASC_KEY_ID, typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({ iss: ASC_ISSUER_ID, iat: now - 60, exp: now + 600, aud: "appstoreconnect-v1" }),
  );
  const key = createPrivateKey(readFileSync(ASC_KEY_FILE));
  const signature = sign("sha256", Buffer.from(`${header}.${payload}`), { key, dsaEncoding: "ieee-p1363" });

  return `${header}.${payload}.${base64Url(signature)}`;
}

async function request(path, query = {}, data) {
  const url = new URL(`https://api.appstoreconnect.apple.com/v1/${path}`);

  for (const [name, value] of Object.entries(query)) {
    url.searchParams.set(name, value);
  }

  const method = data === undefined ? "GET" : "POST";

  for (let attempt = 1; ; attempt += 1) {
    const headers = { authorization: `Bearer ${token()}` };
    if (data !== undefined) headers["content-type"] = "application/json";

    const response = await fetch(url, {
      method,
      headers,
      body: data === undefined ? undefined : JSON.stringify({ data }),
    });

    if (response.ok) {
      return response.status === 204 ? undefined : (await response.json()).data;
    }

    const failure = `${method} ${url.pathname} answered ${response.status}: ${await response.text()}`;
    const retryable =
      response.status === 401 || response.status === 429 || (method === "GET" && response.status >= 500);

    if (!retryable) {
      throw new Error(failure);
    }

    if (attempt === ATTEMPTS) {
      throw new PassingRefusal(failure);
    }

    const retryAfter = Number(response.headers.get("retry-after"));
    const seconds = retryAfter > 0 ? Math.min(retryAfter, LONGEST_RETRY_AFTER) : 2 ** attempt;

    console.error(`${failure}; trying again in ${String(seconds)} s`);
    await sleep(seconds * 1000);
  }
}

async function findApp() {
  const apps = await request("apps", { "filter[bundleId]": bundleId, "fields[apps]": "bundleId" });
  const app = apps.find((candidate) => candidate.attributes.bundleId === bundleId);

  if (!app) {
    throw new Error(`App Store Connect has no app with bundle ID ${bundleId}`);
  }

  return app.id;
}

async function findBuild(appId) {
  const builds = await request("builds", {
    "filter[app]": appId,
    "filter[version]": buildNumber,
    "filter[preReleaseVersion.version]": marketingVersion,
    "fields[builds]": "version,processingState",
    limit: "1",
  });

  return builds[0] ? { id: builds[0].id, state: builds[0].attributes.processingState } : null;
}

async function distribute(appId, build) {
  if (build.state !== "VALID") {
    throw new Error(`App Store Connect did not accept build ${buildNumber}: ${build.state}`);
  }
  const groups = await request(`apps/${appId}/betaGroups`);
  const group = groups.find(({ attributes }) =>
    attributes.name === testflightGroup && attributes.isInternalGroup,
  );
  if (!group) {
    throw new Error(`No internal TestFlight group named '${testflightGroup}' for ${bundleId}`);
  }

  const matchingBuilds = await request("builds", {
    "filter[id]": build.id,
    "filter[betaGroups]": group.id,
    limit: "1",
  });
  if (matchingBuilds.length === 0) {
    await request(`builds/${build.id}/relationships/betaGroups`, {}, [
      { type: "betaGroups", id: group.id },
    ]);
  }
}

if (testflightGroup && !bundleId.endsWith(".vnext")) {
  throw new Error("Direct TestFlight distribution is only for vNext bundles.");
}

const appId = await findApp();

if (command === "find") {
  const build = await findBuild(appId);
  console.log(JSON.stringify(build ?? {}));
} else if (command === "wait") {
  const deadline = Date.now() + Number(waitMinutes) * 60_000;
  let build = null;
  let lastFailure;

  const poll = async () => {
    try {
      build = await findBuild(appId);
      lastFailure = undefined;
    } catch (error) {
      if (!(error instanceof PassingRefusal)) {
        throw error;
      }

      lastFailure = error;
      console.error(`${error.message}; polling again until the wait ends`);
    }
  };

  await poll();

  while ((!build || (testflightGroup && build.state === "PROCESSING")) && Date.now() < deadline) {
    await sleep(30_000);
    await poll();
  }

  if (lastFailure) {
    throw new Error(
      `${bundleId} ${marketingVersion} (${buildNumber}) could not be read by the end of the ${waitMinutes}-minute wait: ${lastFailure.message}`,
    );
  }

  if (!build) {
    throw new Error(`${bundleId} ${marketingVersion} (${buildNumber}) did not appear within ${waitMinutes} minutes`);
  }

  if (testflightGroup) await distribute(appId, build);
  console.log(JSON.stringify(build));
} else {
  throw new Error(`unknown command ${command}`);
}
