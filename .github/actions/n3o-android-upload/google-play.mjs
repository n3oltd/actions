import { createPrivateKey, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const { SERVICE_ACCOUNT_FILE, PACKAGE_NAME, AAB, VERSION_CODE, RELEASE_NAME, TRACK, CHANGES_NOT_SENT_FOR_REVIEW, DRY_RUN, RELEASE_TO_TESTERS } =
  process.env;

if (RELEASE_TO_TESTERS === "true" && (TRACK !== "internal" || !PACKAGE_NAME.endsWith(".vnext"))) {
  throw new Error("Direct distribution is only for vNext packages on the internal track.");
}

const api = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${PACKAGE_NAME}`;
const upload = `https://androidpublisher.googleapis.com/upload/androidpublisher/v3/applications/${PACKAGE_NAME}`;

async function accessToken() {
  const account = JSON.parse(readFileSync(SERVICE_ACCOUNT_FILE, "utf8"));
  const now = Math.floor(Date.now() / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iss: account.client_email,
    scope: "https://www.googleapis.com/auth/androidpublisher",
    aud: account.token_uri,
    iat: now,
    exp: now + 3600,
  })}`;
  const signature = sign("sha256", Buffer.from(unsigned), createPrivateKey(account.private_key)).toString("base64url");

  const response = await fetch(account.token_uri, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsigned}.${signature}`,
    }),
  });

  if (!response.ok) {
    throw new Error(`the service account's token request answered ${response.status}`);
  }

  return (await response.json()).access_token;
}

const token = await accessToken();

async function call(method, url, { json, body, contentType } = {}) {
  const headers = { authorization: `Bearer ${token}` };
  let payload = body;

  if (json !== undefined) {
    headers["content-type"] = "application/json";
    payload = JSON.stringify(json);
  } else if (contentType) {
    headers["content-type"] = contentType;
  }

  const response = await fetch(url, { method, headers, body: payload });

  if (!response.ok) {
    const text = await response.text();
    let message = text;

    try {
      message = JSON.parse(text).error?.message ?? text;
    } catch {}

    throw new Error(`${method} ${new URL(url).pathname} answered ${response.status}: ${message}`);
  }

  return response.status === 204 ? null : response.json();
}

function result(value) {
  console.log(JSON.stringify(value));
}

const edit = await call("POST", `${api}/edits`, { json: {} });
const editUrl = `${api}/edits/${edit.id}`;
let committed = false;

const publish = RELEASE_TO_TESTERS === "true";
const trackUrl = `${editUrl}/tracks/${TRACK}`;

async function updateRelease() {
  const { bundles = [] } = await call("GET", `${editUrl}/bundles`);
  const existing = bundles.find(({ versionCode }) => String(versionCode) === VERSION_CODE);
  if (existing && !publish) {
    return { result: "held" };
  }

  const track = await call("GET", trackUrl);
  const current = track.releases ?? [];
  if (publish && current.some(({ status, versionCodes }) =>
    status === "completed" &&
    versionCodes.some((versionCode) => Number(versionCode) >= Number(VERSION_CODE)),
  )) {
    return { result: "held" };
  }

  const bundle = existing ?? await call("POST", `${upload}/edits/${edit.id}/bundles?uploadType=media`, {
    body: readFileSync(AAB),
    contentType: "application/octet-stream",
  });
  if (String(bundle.versionCode) !== VERSION_CODE) {
    throw new Error(`Play read the bundle as version code ${bundle.versionCode}, not ${VERSION_CODE}`);
  }

  const status = publish ? "completed" : "draft";
  const keep = (release) => !publish && release.status !== "draft";
  const kept = current.filter(keep);
  const replaced = current.filter((release) => !keep(release)).map((release) => release.name);
  await call("PUT", trackUrl, {
    json: { track: TRACK, releases: [...kept, { name: RELEASE_NAME, versionCodes: [VERSION_CODE], status }] },
  });

  if (DRY_RUN === "true") {
    await call("POST", `${editUrl}:validate`);
    return { result: "dry-run", sha256: bundle.sha256, replaced };
  }

  await call("POST", `${editUrl}:commit?changesNotSentForReview=${CHANGES_NOT_SENT_FOR_REVIEW === "true"}`);
  committed = true;
  return { result: "uploaded", status, sha256: bundle.sha256, replaced };
}

try {
  result(await updateRelease());
} finally {
  if (!committed) {
    await call("DELETE", editUrl);
  }
}
