// Copies the static site into an output folder.
// Usage: node scripts/build.js [--output dist] [--production]
//
// The site has no bundling step: what is in the repo is what runs. The only
// production change is a fixed isProduction flag, so a build opened on
// localhost or in a WebView still behaves like the live site.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv;
const PRODUCTION = process.env.NODE_ENV === "production" || argv.includes("--production");
const OUTPUT = path.resolve(ROOT, argv.includes("--output") ? argv[argv.indexOf("--output") + 1] : "dist");

const FILES = [
  "index.html", "onboarding.html", "login.html", "signup.html", "reset-password.html",
  "activate.html", "contact.html", "app.html", "privacy-policy.html", "trainer.html",
  "admin.html", "admin-login.html", "manifest.webmanifest", "sw.js", "404.html",
];
const DIRS = ["js", "css", "vendor", "assets", "auth"];

if (OUTPUT === path.resolve(ROOT) || !OUTPUT.startsWith(path.resolve(ROOT) + path.sep)) {
  throw new Error("--output must be a folder inside the project"); // it is wiped below
}
fs.rmSync(OUTPUT, { recursive: true, force: true });
fs.mkdirSync(OUTPUT, { recursive: true });
for (const f of FILES) fs.copyFileSync(path.join(ROOT, f), path.join(OUTPUT, f));
for (const d of DIRS) fs.cpSync(path.join(ROOT, d), path.join(OUTPUT, d), { recursive: true });

if (PRODUCTION) {
  const file = path.join(OUTPUT, "js", "config.js");
  const source = fs.readFileSync(file, "utf8");
  const built = source.replace(/const isProduction = \(\(\) => \{[\s\S]*?\}\)\(\);/, "const isProduction = true;");
  if (built === source) throw new Error("js/config.js: isProduction block not found");
  fs.writeFileSync(file, built);
}
console.log(`Build complete → ${OUTPUT}`);
