import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

// agy loads at most 24,000 bytes of a SKILL.md body (`agy plugin validate --strict`
// warns past that), so public/agy-plugin skills that outgrow it are split at a
// heading: SKILL.md keeps the head plus a pointer paragraph that starts with
// AGY_CONTINUED_MARKER, and the sibling CONTINUED.md holds the rest after a
// one-line comment header. Parity tests compare the WHOLE skill, so they read it
// back through joinAgySkill, which reconstructs the original text byte-for-byte.
export const AGY_SKILLS_DIR = "public/agy-plugin/skills";
export const AGY_CONTINUED_MARKER = "\n\n<!-- agy-continued -->\n";

/** Returns `text` (the content of repo-relative `file`) with an agy CONTINUED.md tail re-attached. */
export function joinAgySkill(root: string, file: string, text: string): string {
  const normalized = file.split(path.sep).join("/");
  if (!normalized.startsWith(`${AGY_SKILLS_DIR}/`) || !normalized.endsWith("/SKILL.md")) return text;
  const continued = path.join(root, path.dirname(file), "CONTINUED.md");
  if (!text.includes(AGY_CONTINUED_MARKER)) return text;
  if (!existsSync(continued)) throw new Error(`${file}: continuation pointer without CONTINUED.md`);
  const tail = readFileSync(continued, "utf8");
  return `${text.split(AGY_CONTINUED_MARKER)[0]}\n${tail.slice(tail.indexOf("\n") + 1)}`;
}
