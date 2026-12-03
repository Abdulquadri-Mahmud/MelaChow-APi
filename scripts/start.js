import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const MIGRATE_TIMEOUT_MS = Number(process.env.PRISMA_MIGRATE_TIMEOUT_MS || 45000);
const SKIP_MIGRATIONS = String(process.env.SKIP_STARTUP_MIGRATIONS || "").toLowerCase() === "true";

const runPrismaMigrateDeploy = () =>
  new Promise((resolve) => {
    if (SKIP_MIGRATIONS) {
      console.log("[BOOT] SKIP_STARTUP_MIGRATIONS=true — skipping prisma migrate deploy");
      resolve();
      return;
    }

    const prismaBin = path.join(
      rootDir,
      "node_modules",
      ".bin",
      process.platform === "win32" ? "prisma.cmd" : "prisma"
    );

    console.log(`[BOOT] Running prisma migrate deploy (timeout: ${MIGRATE_TIMEOUT_MS}ms)...`);
    const startedAt = Date.now();

    const child = spawn(prismaBin, ["migrate", "deploy"], {
      cwd: rootDir,
      stdio: "inherit",
      env: process.env,
      shell: process.platform === "win32",
    });

    let settled = false;
    const finish = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      console.log(`[BOOT] prisma migrate deploy ${reason} (${Date.now() - startedAt}ms)`);
      resolve();
    };

    const timer = setTimeout(() => {
      console.warn(
        `[BOOT] prisma migrate deploy timed out after ${MIGRATE_TIMEOUT_MS}ms — killing hung migration process and continuing server boot so port binds`
      );
      try {
        child.kill("SIGTERM");
        setTimeout(() => {
          try {
            child.kill("SIGKILL");
          } catch {
            // ignore
          }
        }, 2000).unref();
      } catch {
        // ignore
      }
      finish("timed out (proceeding)");
    }, MIGRATE_TIMEOUT_MS);

    child.on("error", (err) => {
      console.warn(`[BOOT] prisma migrate deploy failed to spawn (${err.message}) — continuing server boot`);
      finish("spawn error (proceeding)");
    });

    child.on("exit", (code, signal) => {
      if (code === 0) {
        finish("succeeded");
      } else {
        console.warn(
          `[BOOT] prisma migrate deploy exited with code=${code} signal=${signal} — continuing server boot`
        );
        finish(`exited (${code ?? signal})`);
      }
    });
  });

const start = async () => {
  console.log(`[BOOT] Node ${process.version} starting MelaChow API (PORT=${process.env.PORT || 5000})...`);
  await runPrismaMigrateDeploy();
  console.log("[BOOT] Loading index.js...");
  await import("../index.js");
};

start().catch((err) => {
  console.error("[BOOT] Fatal startup error:", err);
  process.exit(1);
});
