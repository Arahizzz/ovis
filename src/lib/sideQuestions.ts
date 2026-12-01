import type { SideQuestionAnswer } from "../../shared/protocol.ts";
import { ApiError } from "./api.ts";

/**
 * The side questions (`/btw`) asked in each pane's chat, kept in this tab while it lives and never in the
 * conversation: the newest is open above the message box, an earlier one folds into a chip. A pane keeps its last
 * five; closing one that is still asked stops it.
 */
export interface SideQuestion {
  id: number;
  question: string;
  asked: number;
  state: "asking" | "answered" | "failed";
  answer?: string;
  via?: SideQuestionAnswer["via"];
  /** the server's error code, or null for one that never reached it */
  error?: string | null;
  folded: boolean;
}

const MAX_KEPT = 5;
const NONE: readonly SideQuestion[] = Object.freeze([]);
const lists = new Map<string, readonly SideQuestion[]>();
const running = new Map<number, AbortController>();
const listeners = new Set<() => void>();
let next = 1;

function write(key: string, change: (list: readonly SideQuestion[]) => readonly SideQuestion[]): void {
  const list = change(lists.get(key) ?? NONE);
  if (list.length === 0) lists.delete(key);
  else lists.set(key, list);
  for (const listener of listeners) listener();
}

const edit = (key: string, id: number, change: Partial<SideQuestion>): void =>
  write(key, (list) => list.map((item) => item.id === id ? { ...item, ...change } : item));

export const sideQuestions = {
  subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
  read(key: string): readonly SideQuestion[] {
    return lists.get(key) ?? NONE;
  },
  /** Asks `question` with `ask`; the earlier ones fold, and the oldest past five is dropped (and stopped). */
  ask(key: string, question: string, ask: (signal: AbortSignal) => Promise<SideQuestionAnswer>, now = Date.now()): number {
    const id = next++;
    const controller = new AbortController();
    running.set(id, controller);
    write(key, (list) => {
      const kept = [...list.map((item) => item.folded ? item : { ...item, folded: true }), { id, question, asked: now, state: "asking" as const, folded: false }];
      for (const dropped of kept.slice(0, Math.max(0, kept.length - MAX_KEPT))) running.get(dropped.id)?.abort();
      return kept.slice(-MAX_KEPT);
    });
    ask(controller.signal).then(
      (answer) => { if (!controller.signal.aborted) edit(key, id, { state: "answered", answer: answer.answer, via: answer.via }); },
      (error: unknown) => { if (!controller.signal.aborted) edit(key, id, { state: "failed", error: error instanceof ApiError ? error.code : null }); },
    ).finally(() => running.delete(id));
    return id;
  },
  open(key: string, id: number): void {
    write(key, (list) => list.map((item) => ({ ...item, folded: item.id !== id })));
  },
  fold(key: string, id: number): void {
    edit(key, id, { folded: true });
  },
  close(key: string, id: number): void {
    running.get(id)?.abort();
    running.delete(id);
    write(key, (list) => list.filter((item) => item.id !== id));
  },
};

/** The question a composer message asks as a side question: `/btw <question>`; "" for a bare `/btw`, null for any other message. */
export function sideQuestionOf(message: string): string | null {
  const found = /^\/btw(?:\s+([\s\S]*))?$/u.exec(message.trim());
  return found ? (found[1] ?? "").trim() : null;
}

/** A side question and its answer as quoted lines, for the message box: the agent reads them as quoted text. */
export function quotedSideAnswer(question: string, answer: string): string {
  return [`/btw ${question}`, ...answer.split("\n")].map((line) => line ? `> ${line}` : ">").join("\n");
}
