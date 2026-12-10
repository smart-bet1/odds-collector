#!/usr/bin/env node
// Verifies the agent-instruction layout described in AGENTS.md.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const errors = [];
const isLink = (p) => lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

const instructions = readFileSync(join(root, "AGENTS.md"), "utf8");
const workflow = ".agents/skills/linear-dev-flow/SKILL.md";
if (!instructions.includes(`](${workflow})`)) {
  errors.push(`AGENTS.md must link to ${workflow}`);
}
for (const [, path] of instructions.matchAll(/\]\((\.agents\/skills\/[^)]+)\)/g)) {
  if (!existsSync(join(root, path))) errors.push(`AGENTS.md: missing skill at ${path}`);
}

const claudeMd = join(root, ".claude/CLAUDE.md");
if (!isLink(claudeMd) || readlinkSync(claudeMd) !== "../AGENTS.md") {
  errors.push(".claude/CLAUDE.md must be a symlink to ../AGENTS.md");
}

function frontMatter(file) {
  const text = readFileSync(file, "utf8");
  const m = text.match(/^---\n([\s\S]*?)\n---/);
  if (!m) return null;
  const fields = {};
  for (const line of m[1].split("\n")) {
    const kv = line.match(/^(\w[\w-]*):\s*(.*)$/);
    if (kv) fields[kv[1]] = kv[2];
  }
  return fields;
}

// Shared skills: every .agents/skills/<name> has SKILL.md with matching name and a .claude symlink.
const shared = join(root, ".agents/skills");
for (const name of existsSync(shared) ? readdirSync(shared) : []) {
  const skillMd = join(shared, name, "SKILL.md");
  if (!existsSync(skillMd)) {
    errors.push(`.agents/skills/${name}: missing SKILL.md`);
    continue;
  }
  const fm = frontMatter(skillMd);
  if (!fm?.name || fm.name !== name)
    errors.push(`.agents/skills/${name}/SKILL.md: front matter name must be "${name}"`);
  if (!fm?.description) errors.push(`.agents/skills/${name}/SKILL.md: missing description`);
  const link = join(root, ".claude/skills", name);
  if (!isLink(link) || readlinkSync(link) !== `../../.agents/skills/${name}`) {
    errors.push(`.claude/skills/${name} must be a symlink to ../../.agents/skills/${name}`);
  }
}
// Dangling or foreign symlinks under .claude/skills.
const claudeSkills = join(root, ".claude/skills");
for (const name of existsSync(claudeSkills) ? readdirSync(claudeSkills) : []) {
  const p = join(claudeSkills, name);
  if (isLink(p) && !existsSync(p)) errors.push(`.claude/skills/${name}: dangling symlink`);
  if (!isLink(p) && !existsSync(join(p, "SKILL.md")))
    errors.push(`.claude/skills/${name}: missing SKILL.md`);
}

// Subagents: each .claude/agents/<name>.md has .codex/agents/<name>.toml with equal name/description.
const agentsDir = join(root, ".claude/agents");
const codexDir = join(root, ".codex/agents");
const tomlString = (text, key) => {
  const m = text.match(new RegExp(`^${key}\\s*=\\s*"((?:[^"\\\\]|\\\\.)*)"`, "m"));
  return m ? m[1].replace(/\\"/g, '"') : null;
};
const claudeAgents = new Set();
for (const file of existsSync(agentsDir)
  ? readdirSync(agentsDir).filter((f) => f.endsWith(".md"))
  : []) {
  const name = file.slice(0, -3);
  claudeAgents.add(name);
  const fm = frontMatter(join(agentsDir, file));
  if (fm?.name !== name) errors.push(`.claude/agents/${file}: front matter name must be "${name}"`);
  const toml = join(codexDir, `${name}.toml`);
  if (!existsSync(toml)) {
    errors.push(`.codex/agents/${name}.toml: missing Codex counterpart`);
    continue;
  }
  const text = readFileSync(toml, "utf8");
  if (tomlString(text, "name") !== name) errors.push(`.codex/agents/${name}.toml: name differs`);
  if (tomlString(text, "description") !== fm?.description)
    errors.push(`.codex/agents/${name}.toml: description differs from .claude/agents/${file}`);
}
for (const file of existsSync(codexDir)
  ? readdirSync(codexDir).filter((f) => f.endsWith(".toml"))
  : []) {
  if (!claudeAgents.has(file.slice(0, -5)))
    errors.push(`.codex/agents/${file}: no matching .claude/agents/*.md`);
}

if (!claudeAgents.has("code-reviewer")) {
  errors.push(".claude/agents/code-reviewer.md: missing reviewer used by linear-dev-flow");
}

if (errors.length) {
  console.error(`check:agents failed:\n- ${errors.join("\n- ")}`);
  process.exit(1);
}
console.log("check:agents ok");
