#!/usr/bin/env node
// Runner health check: list the org's self-hosted runners and fail when an
// expected runner is offline or missing. Read-only.
// Env: RUNNERS_TOKEN (fine-grained PAT, org Self-hosted runners: Read),
//   ORG (default ZeeCreations),
//   EXPECTED_RUNNERS (comma list, default "R7-WIN11,Zees-MacBook-Neo").

async function main() {
  const token = (process.env.RUNNERS_TOKEN || "").trim();
  if (!token) throw new Error("Missing required env RUNNERS_TOKEN");
  const org = process.env.ORG || "ZeeCreations";
  const expected = (process.env.EXPECTED_RUNNERS || "R7-WIN11,Zees-MacBook-Neo")
    .split(",").map((s) => s.trim()).filter(Boolean);

  const res = await fetch(`https://api.github.com/orgs/${org}/actions/runners?per_page=100`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GitHub runners API -> ${res.status}: ${text.slice(0, 300)} (the token needs org Self-hosted runners: Read on ${org})`);
  }
  const data = await res.json();
  const runners = data.runners || [];
  console.log(`Org ${org} runners (${runners.length}):`);
  for (const r of runners) {
    console.log(`  ${r.name}: ${r.status}${r.busy ? " (busy)" : ""} — ${r.labels.map((l) => l.name).join(", ")}`);
  }
  const failures = [];
  for (const name of expected) {
    const r = runners.find((x) => x.name === name);
    if (!r) {
      console.log(`FAIL ${name} — not registered in the org`);
      failures.push(`${name} not registered`);
    } else if (r.status !== "online") {
      console.log(`FAIL ${name} — status is ${r.status}`);
      failures.push(`${name} is ${r.status}`);
    } else {
      console.log(`PASS ${name} — online`);
    }
  }
  if (failures.length) {
    console.error(`runner-check.js FAILED: ${failures.join("; ")}`);
    console.error("Fix: wake the machine, log in, and start the runner service (on the Mac: ./svc.sh start in ~/actions-runner-zeecreations-org).");
    process.exit(1);
  }
  console.log("runner-check.js PASS — all expected runners online.");
}

main().catch((e) => {
  console.error(`runner-check.js FAILED: ${e.message}`);
  process.exit(1);
});
