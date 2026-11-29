// Narrow existing-CMS update through the normal authenticated HTTP workflow.
// No database access, session export, staff provisioning, MFA shortcut or production approval.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { parseEnv } from "node:util";
import { relative } from "node:path";
import { Writable } from "node:stream";
import { createInterface } from "node:readline/promises";
const replacement = JSON.parse(
  fs.readFileSync(new URL("../data/privacy-copy.json", import.meta.url), "utf8"),
);
const action = process.argv[2];
let cookie = "",
  csrf = "",
  authenticated = false,
  stage = "local configuration";
let api, origin, prompt;
let diagnostic = {};
const inBackend = () =>
  relative(fs.realpathSync(new URL("../", import.meta.url)), fs.realpathSync(".")) === "";
async function call(path, body) {
  const response = await fetch(`${api}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: {
      Origin: origin,
      ...(cookie ? { Cookie: cookie } : {}),
      ...(body === undefined ? {} : { "Content-Type": "application/json", "X-CSRF-Token": csrf }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
  });
  for (const value of response.headers.getSetCookie())
    if (value.startsWith("voic_session=")) cookie = value.split(";")[0];
  const data = await response.json();
  if (!response.ok) throw new Error();
  if (data.csrfToken) csrf = data.csrfToken;
  return data;
}
try {
  stage = "command and working directory";
  if (!inBackend() || process.argv.length !== 3 || !["--review", "--apply"].includes(action))
    throw new Error();
  const local = parseEnv(fs.readFileSync(".env", "utf8"));
  stage = "local environment fields";
  if (
    local.NODE_ENV !== "development" ||
    local.HOST !== "127.0.0.1" ||
    !/^\d+$/.test(local.PORT) ||
    local.APP_URL !== "http://127.0.0.1:8443"
  )
    throw new Error();
  api = `http://127.0.0.1:${local.PORT}/api/v1`;
  origin = local.APP_URL;
  stage = "reading current public CMS content";
  const current = await call("/content/privacy?lang=ar");
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  if (Object.keys(replacement).every((key) => same(current.texts[key], replacement[key]))) {
    process.stdout.write("The public CMS privacy copy already matches. No write performed.\n");
    process.exit(0);
  }
  if (action === "--review") {
    process.stdout.write(
      `Target: existing local pages:privacy; ${Object.keys(replacement).length} bilingual text fields only.\nReview backend/data/privacy-copy.json. Apply uses real administrator sign-in, MFA, save, review and development publication. No production/legal approval.\n`,
    );
    process.exit(0);
  }
  stage = "interactive hidden-input terminal";
  diagnostic = { stdinIsTTY: !!process.stdin.isTTY, stdoutIsTTY: !!process.stdout.isTTY };
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    process.stderr.write(
      "A native interactive terminal is required for hidden credentials. In Git Bash run: winpty node scripts/update-privacy-copy.mjs --apply\n",
    );
    throw new Error();
  }
  let muted = false;
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk);
      done();
    },
  });
  prompt = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const hidden = async (label) => {
    process.stdout.write(label);
    muted = true;
    try {
      return await prompt.question("");
    } finally {
      muted = false;
      process.stdout.write("\n");
    }
  };
  stage = "administrator sign-in";
  await call("/auth/session");
  let session = await call("/auth/login", {
    email: (await hidden("Existing administrator email (hidden): ")).trim(),
    password: await hidden("Administrator password (hidden): "),
  });
  authenticated = true;
  if (session.user?.role !== "administrator" || !session.user.emailVerified) throw new Error();
  stage = "mandatory MFA";
  if (session.staffAuth === "challenge")
    session = await call("/staff-security/challenge", {
      code: (
        await hidden("Fresh authenticator code (hidden; wait for the next code if just used): ")
      ).trim(),
    });
  if (session.staffAuth !== "complete") throw new Error();
  prompt.close();
  prompt = undefined;
  stage = "checking existing CMS revision";
  let record = await call("/staff/content/pages/privacy");
  if (
    !record.published ||
    record.approvalScope !== "development" ||
    record.archived ||
    record.reviewId ||
    !same(record.draft.body, record.published.body) ||
    !record.permissions.canWrite
  )
    throw new Error();
  const before = record.published.body;
  // Refuse to overwrite a later editor's wording. The original pre-copy baseline is retained
  // in this manifest even when the new seed wording is updated separately.
  const expected = JSON.parse(
    fs.readFileSync(new URL("../data/privacy-copy-before.json", import.meta.url), "utf8"),
  );
  for (const key of Object.keys(replacement))
    if (!same(before.texts[key], expected[key])) throw new Error();
  const body = structuredClone(before);
  for (const [key, value] of Object.entries(replacement)) {
    if (!(key in body.texts)) throw new Error();
    body.texts[key] = value;
  }
  const initialVersion = record.version;
  const mutate = async (action, extra = {}) =>
    call("/staff/content/pages/privacy/actions", {
      key: randomUUID(),
      version: record.version,
      action,
      ...extra,
    });
  fs.mkdirSync(".tmp", { recursive: true });
  const evidence = {
    startedAt: new Date().toISOString(),
    target: "pages:privacy",
    initialVersion,
    productionApproval: false,
    legalApproval: false,
    steps: [],
  };
  const saveEvidence = () =>
    fs.writeFileSync(".tmp/privacy-copy-result.json", JSON.stringify(evidence, null, 2), {
      mode: 0o600,
    });
  saveEvidence();
  stage = "saving scoped copy revision";
  record = await mutate("save", { body });
  evidence.steps.push("save");
  saveEvidence();
  stage = "requesting editorial review";
  record = await mutate("review");
  evidence.steps.push("review");
  saveEvidence();
  if (!same(record.draft.body, body) || record.reviewId !== record.draftId) throw new Error();
  stage = "publishing reviewed local revision";
  record = await mutate("publish", { approveForProduction: false });
  evidence.steps.push("publish");
  saveEvidence();
  if (!same(record.published.body, body) || record.approvalScope !== "development")
    throw new Error();
  const publicBody = await call("/content/privacy?lang=ar");
  if (!Object.keys(replacement).every((key) => same(publicBody.texts[key], replacement[key])))
    throw new Error();
  evidence.passed = true;
  evidence.finalVersion = record.version;
  evidence.checkedAt = new Date().toISOString();
  saveEvidence();
  process.stdout.write(
    "PASS: existing CMS privacy text saved, reviewed and published locally through the normal administrator/MFA API workflow. History retained; no production/legal approval or unrelated fields changed.\n",
  );
} catch {
  try {
    if (!inBackend()) throw new Error();
    fs.mkdirSync(".tmp", { recursive: true });
    fs.writeFileSync(
      ".tmp/privacy-copy-preflight.json",
      JSON.stringify(
        { checkedAt: new Date().toISOString(), stage, ...diagnostic, authenticated },
        null,
        2,
      ),
      { mode: 0o600 },
    );
  } catch {
    /* No supplied values are printed if the local diagnostic cannot be saved. */
  }
  process.stderr.write(
    `Privacy copy update stopped at ${stage}. No bypass or automatic retry. Review the CMS state and ignored .tmp/privacy-copy-result.json locally before retrying. No credentials or tokens displayed.\n`,
  );
  process.exitCode = 1;
} finally {
  prompt?.close();
  if (authenticated) {
    try {
      await call("/auth/logout", {});
    } catch {
      process.stderr.write("Could not close this tool's session. Sign it out locally.\n");
    }
  }
}
