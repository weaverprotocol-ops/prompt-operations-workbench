import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

const command = process.argv[2];
if (command !== "build" && command !== "dev" && command !== "start") {
  throw new Error("Usage: node server/loopback.mjs <build|dev|start>");
}

if (process.argv.length !== 3) {
  throw new Error("POW does not accept network-binding command-line overrides.");
}

const portText = process.env.POW_PORT ?? "3210";
const port = Number.parseInt(portText, 10);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || String(port) !== portText) {
  throw new Error("POW_PORT must be an integer from 1024 through 65535.");
}

const host = "127.0.0.1";
const require = createRequire(import.meta.url);
const nextPackage = require.resolve("next/package.json");
const nextCli = join(dirname(nextPackage), "dist", "bin", "next");
const sessionSecret = randomBytes(32).toString("base64url");

const nextArguments = command === "build"
  ? [nextCli, "build"]
  : [nextCli, command, "--hostname", host, "--port", String(port)];

const child = spawn(
  process.execPath,
  nextArguments,
  {
    stdio: "inherit",
    windowsHide: true,
    env: {
      ...process.env,
      POW_HOST: host,
      POW_PORT: String(port),
      POW_SESSION_SECRET: sessionSecret,
      NEXT_TELEMETRY_DISABLED: "1",
    },
  },
);

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => child.kill(signal));
}

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exitCode = code ?? 1;
});
