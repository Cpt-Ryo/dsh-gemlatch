#!/usr/bin/env node
import fs from "node:fs";
import { normalizeConfig } from "./lib/config.mjs";
import { getSetupGuide } from "./lib/cua-guides.mjs";
import { runDoctor } from "./lib/doctor.mjs";
import { GemLatchSupervisor } from "./lib/supervisor.mjs";

// A closed stdout/stderr pipe (host vanished, parent closed the reader) must end
// this short-lived CLI quietly instead of letting an EPIPE error handler recurse.
// The boolean is a re-entrancy lock for the uncaught-exception reporter.
let crashing = false;
process.on("uncaughtException", (err) => {
  if (err && err.code === "EPIPE") process.exit(0);
  if (crashing) process.exit(1);
  crashing = true;
  try {
    process.stderr.write((err && err.stack ? err.stack : String(err)) + "\n");
  } catch {}
  process.exit(1);
});
process.stdout.on("error", (err) => {
  if (err && err.code === "EPIPE") process.exit(0);
});
process.stderr.on("error", (err) => {
  if (err && err.code === "EPIPE") process.exit(0);
});

function parseArgs(argv) {
  const cmd = argv[2] || "help";
  const flags = {};
  for (let i = 3; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[k] = true;
      } else {
        flags[k] = next;
        i += 1;
      }
    }
  }
  return { cmd, flags };
}

function loadConfig(flags) {
  let raw = {};
  if (flags.config && fs.existsSync(flags.config)) {
    raw = JSON.parse(fs.readFileSync(flags.config, "utf8"));
  }
  return normalizeConfig(raw);
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv);
  const config = loadConfig(flags);

  if (cmd === "doctor") {
    const res = await runDoctor(config, {
      includePublic: Boolean(flags.public),
      includeCdp: flags["skip-cdp"] ? false : true,
    });
    console.log(JSON.stringify(res, null, 2));
    process.exit(res.ok ? 0 : 1);
  }

  if (cmd === "guide") {
    console.log(JSON.stringify(getSetupGuide(config, flags.step || "all"), null, 2));
    return;
  }

  if (cmd === "serve") {
    const sup = new GemLatchSupervisor(config);
    const started = await sup.start("cli-serve");
    console.log(JSON.stringify({ started, status: sup.status() }, null, 2));
    const shutdown = async () => {
      await sup.stop();
      process.exit(0);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    return;
  }

  console.log("Usage: node cli.mjs <doctor|guide|serve> [--config path.json] [--public] [--skip-cdp]");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
