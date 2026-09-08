/**
 * Locate the watcher scripts from either layout.
 *
 * These tests run in two places: the repository, where the scripts live in `bin/` beside
 * `skill/`, and the installed tree, where the skill lands in
 * `~/.claude/skills/debate-review` and the scripts in `~/.claude/scripts`. Resolving only
 * the repository layout shipped tests into the install that could not run there.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** `<repo>/bin` when run from a checkout, `~/.claude/scripts` when run from an install. */
export const BIN_DIR = (() => {
  const repoBin = path.resolve(HERE, '../../../bin');
  if (fs.existsSync(path.join(repoBin, 'pr-mention-scan.mjs'))) return repoBin;

  const installedBin = path.resolve(HERE, '../../../../scripts');
  if (fs.existsSync(path.join(installedBin, 'pr-mention-scan.mjs'))) return installedBin;

  throw new Error(
    `cannot locate pr-mention-scan.mjs from ${HERE}; looked in ${repoBin} and ${installedBin}`);
})();

/** The skill's own root, which holds scripts/, assets/ and references/. */
export const SKILL_DIR = path.resolve(HERE, '../..');

export const binFile = name => path.join(BIN_DIR, name);
export const binUrl = name => pathToFileURL(binFile(name)).href;
export const readBin = name => fs.readFileSync(binFile(name), 'utf8');
export const readSkill = rel => fs.readFileSync(path.join(SKILL_DIR, rel), 'utf8');
