import { useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { ChevronRight, CornerDownRight, Ellipsis, LoaderCircle, X } from "lucide-react";

import "./SideQuestions.css";

import { Markdown } from "./Markdown.tsx";
import { paneStorageId } from "../../shared/machines.ts";
import { copyText } from "../lib/clipboard.ts";
import { useT } from "../lib/i18n.ts";
import { useMachineId } from "../lib/machineContext.tsx";
import { quotedSideAnswer, sideQuestions, type SideQuestion } from "../lib/sideQuestions.ts";
import { useMediaQuery } from "../lib/useMediaQuery.ts";

type T = ReturnType<typeof useT>;

const failure = (t: T, code: string | null | undefined): string => {
  switch (code) {
    case "side_question_unsupported": return t("This agent can't take side questions.");
    case "side_question_no_conversation": return t("There's no saved conversation to ask about yet.");
    case "side_question_busy": return t("Too many side questions at once. Try again in a moment.");
    case "side_question_timeout": return t("No answer came in time.");
    case null: case undefined: return t("Couldn't reach this PC.");
    default: return t("The agent couldn't answer.");
  }
};

/**
 * The pane's side questions (`/btw`), pinned just above the message box as the Claude Code TUI pins its own /btw
 * answer above its prompt: the newest open as a small card, earlier ones folded into one-line chips that open again.
 * Nothing here enters the conversation; "Add to message" only puts the answer in the box, quoted, for the person to send.
 */
export function SideQuestions({ paneId, onAddToMessage }: { paneId: string; onAddToMessage: (text: string) => void }) {
  const machineId = useMachineId();
  const key = paneStorageId(machineId, paneId);
  const list = useSyncExternalStore(sideQuestions.subscribe, () => sideQuestions.read(key));
  const t = useT();
  if (list.length === 0) return null;
  const open = list.find((item) => !item.folded);
  const folded = list.filter((item) => item.folded);
  return <div className="side-questions">
    {folded.length > 0 && <div className="side-question-chips">
      {folded.map((item) => <button key={item.id} type="button" className="side-question-chip" title={item.question}
        aria-label={t("Open side question: {question}", { question: item.question })} onClick={() => sideQuestions.open(key, item.id)}>
        <CornerDownRight aria-hidden="true" /><span className="side-question-chip-text">{item.question}</span><ChevronRight aria-hidden="true" />
      </button>)}
    </div>}
    {open && <SideQuestionCard key={open.id} item={open} onFold={() => sideQuestions.fold(key, open.id)} onClose={() => sideQuestions.close(key, open.id)}
      onAdd={() => onAddToMessage(quotedSideAnswer(open.question, open.answer ?? ""))} />}
  </div>;
}

function SideQuestionCard({ item, onFold, onClose, onAdd }: { item: SideQuestion; onFold: () => void; onClose: () => void; onAdd: () => void }) {
  const t = useT();
  const mobile = useMediaQuery("(max-width: 640px), (pointer: coarse)");
  const [more, setMore] = useState(false);
  const [long, setLong] = useState(false);
  const [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState(false);
  const answer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const shown = answer.current;
    if (shown && !more) setLong(shown.scrollHeight > shown.clientHeight + 1);
  }, [item.answer, more]);
  const copy = (): void => { void copyText(item.answer ?? "", answer.current).then((done) => setCopied(done)); };
  const add = <button type="button" className="side-question-action" onClick={() => { setMenu(false); onAdd(); }}>{t("Add to message")}</button>;
  return <section className="side-question" aria-label={t("Side question")} data-state={item.state}>
    <div className="side-question-head">
      <span className="side-question-label"><CornerDownRight aria-hidden="true" />{t("Side question")}</span>
      {item.via === "summary" && <span className="side-question-via" title={t("This agent's terminal could not take /btw now, so a new conversation was asked with a summary of this one.")}>· {t("Asked with a summary")}</span>}
      <span className="side-question-actions">
        {item.state === "asking" && <button type="button" className="side-question-action" onClick={onClose}>{t("Cancel")}</button>}
        {item.state === "answered" && <>
          <button type="button" className="side-question-action" onClick={copy}>{copied ? t("Copied") : t("Copy")}</button>
          {!mobile && add}
          <button type="button" className="side-question-action" onClick={onFold}>{t("Fold")}</button>
          {mobile && <button type="button" className="side-question-action is-icon" aria-label={t("More actions")} title={t("More actions")} aria-expanded={menu} onClick={() => setMenu(!menu)}><Ellipsis aria-hidden="true" /></button>}
        </>}
        {item.state !== "asking" && <button type="button" className="side-question-action is-icon" aria-label={t("Close")} title={t("Close")} onClick={onClose}><X aria-hidden="true" /></button>}
      </span>
    </div>
    {mobile && menu && item.state === "answered" && <div className="side-question-menu">{add}</div>}
    <p className="side-question-text">{item.question}</p>
    {item.state === "asking" && <p className="side-question-progress" role="status"><LoaderCircle className="side-question-spinner" aria-hidden="true" />{t("Asking the agent…")}</p>}
    {item.state === "failed" && <p className="side-question-error" role="alert">{failure(t, item.error)}</p>}
    {item.state === "answered" && <>
      <div ref={answer} className={`side-question-answer${more ? " is-more" : ""}`}><Markdown>{item.answer ?? ""}</Markdown></div>
      {long && !more && <button type="button" className="side-question-more" onClick={() => setMore(true)}>{t("Show more")}</button>}
    </>}
  </section>;
}
