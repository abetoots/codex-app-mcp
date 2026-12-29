import { readFileSync } from 'node:fs';

export function startedByLeg(env = process.env, proc = '/proc', pid = process.ppid): boolean {
  if (env.AI_LEG_DEPTH) return true;
  while (pid > 1) {
    try {
      if (readFileSync(`${proc}/${pid}/environ`, 'utf8').split('\0').some((v) => /^AI_LEG_DEPTH=./.test(v))) return true;
    } catch {
      // another user's process: unreadable, keep climbing
    }
    try {
      pid = Number(readFileSync(`${proc}/${pid}/stat`, 'utf8').split(') ').pop()!.split(' ')[1]);
    } catch {
      return false; // shortcut: no /proc outside linux, so only the own environment counts there; extend it if a server runs on one
    }
  }
  return false;
}
