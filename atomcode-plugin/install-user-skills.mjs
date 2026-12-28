// Install the dsh-link skill and the /dsh-send command into AtomCode's
// user-level directories.
//
// AtomCode 5.3.1 does not load skills/commands contributed by installed
// marketplace plugins (only user/project skill dirs), so the plugin install
// alone leaves the skill invisible to the model. This script copies the two
// assets where that build does scan, with the sender path substituted for a
// stable location under ~/.dsh-atomcode-link/bin.
//
// Usage: node atomcode-plugin/install-user-skills.mjs
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const HOME = homedir();
const BIN_DIR = join(HOME, ".dsh-atomcode-link", "bin");
const SENDER = join(BIN_DIR, "dsh-send.mjs").replace(/\\/gu, "/");
const USER_SKILLS = join(HOME, ".atomcode", "skills");
const USER_COMMANDS = join(HOME, ".atomcode", "commands");

mkdirSync(BIN_DIR, { recursive: true });
copyFileSync(join(HERE, "scripts", "dsh-send.mjs"), join(BIN_DIR, "dsh-send.mjs"));
console.log(`sender   -> ${join(BIN_DIR, "dsh-send.mjs")}`);

const rewrite = (text) =>
  text.replaceAll("${CLAUDE_PLUGIN_ROOT}/scripts/dsh-send.mjs", SENDER);

mkdirSync(join(USER_SKILLS, "dsh-link"), { recursive: true });
writeFileSync(
  join(USER_SKILLS, "dsh-link", "SKILL.md"),
  rewrite(readFileSync(join(HERE, "skills", "dsh-link", "SKILL.md"), "utf-8")),
  "utf-8",
);
console.log(`skill    -> ${join(USER_SKILLS, "dsh-link", "SKILL.md")}`);

mkdirSync(USER_COMMANDS, { recursive: true });
writeFileSync(
  join(USER_COMMANDS, "dsh-send.md"),
  rewrite(readFileSync(join(HERE, "commands", "dsh-send.md"), "utf-8")),
  "utf-8",
);
console.log(`command  -> ${join(USER_COMMANDS, "dsh-send.md")}`);
