import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ChevronDown, Plus, Send, Settings, Square, X } from "lucide-react";
import type { AiAction, AgentPlan, EvidenceItem } from "@/lib/ai-prompts";
import { ApiError, api } from "@/lib/client/api";
import { useI18n } from "@/lib/i18n/client";
import type { MsgKey } from "@/lib/i18n/dictionaries";
import { parseMarkdown, type MdInline } from "@/lib/markdown";
import type { EditorHandle } from "./CodeEditor";
import { useOutsideClose } from "./useOutsideClose";
import { AiPolicyControl, DisclosureCard, type AiPolicy } from "./ai/AiProjectSettings";
import { CsvTable } from "./ai/CsvTable";
import { DiffView } from "./ai/DiffView";
import { ImageToLatex, type ImageKind, type ImageResult } from "./ai/ImageToLatex";

/** A compile-error fix as returned by POST /api/projects/[id]/ai/fix. */
type FixPatch = {
  explanation: string;
  fileId: string;
  path: string;
  startLine: number;
  endLine: number;
  original: string;
  replacement: string;
  error: { message: string; line: number };
};

/** What the parent workspace does with a reviewed patch (undoable edit). */
export type ApplyPatch = (p: {
  fileId: string;
  startLine: number;
  endLine: number;
  original: string;
  replacement: string;
}) => boolean;

/**
 * Rewrite presets for a selection. The instruction is model-facing (English
 * on purpose); the label is what the author sees.
 */
const REWRITES: { key: MsgKey; instruction: string }[] = [
  { key: "ai.rewrite.improve", instruction: "" },
  {
    key: "ai.rewrite.shorten",
    instruction:
      "Shorten the selection by about a third. Keep every claim, number, \\cite key, \\label and \\ref; keep the LaTeX valid.",
  },
  {
    key: "ai.rewrite.formal",
    instruction:
      "Rewrite the selection in a formal academic register, precise and concise. Keep the meaning, citations, labels and math unchanged.",
  },
  {
    key: "ai.rewrite.simplify",
    instruction:
      "Rewrite the selection in plainer, clearer language for a broad scientific audience. Keep the meaning, citations, labels and math unchanged.",
  },
  {
    key: "ai.rewrite.grammar",
    instruction:
      "Fix only grammar, spelling and punctuation in the selection. Do not rephrase anything else.",
  },
  {
    key: "ai.rewrite.toEn",
    instruction:
      "Translate the selection into English. Keep LaTeX commands, math, \\cite keys, \\label and \\ref untouched; translate only the prose.",
  },
  {
    key: "ai.rewrite.toEs",
    instruction:
      "Translate the selection into Spanish. Keep LaTeX commands, math, \\cite keys, \\label and \\ref untouched; translate only the prose.",
  },
  {
    key: "ai.rewrite.toDe",
    instruction:
      "Translate the selection into German. Keep LaTeX commands, math, \\cite keys, \\label and \\ref untouched; translate only the prose.",
  },
];

const IMAGE_KIND_KEY: Record<ImageKind, MsgKey> = {
  auto: "ai.image.kind.auto",
  equation: "ai.image.kind.equation",
  table: "ai.image.kind.table",
  figure: "ai.image.kind.figure",
  text: "ai.image.kind.text",
};

type DraftResult = {
  latex: string;
  usedKeys: string[];
  newPapers: { source: "openalex" | "s2" | "arxiv"; paperId: string; key: string }[];
};

type CritiqueIssue = {
  kind: "evidence" | "citation" | "structure" | "latex";
  note: string;
};

type Critique = { verdict: "ok" | "revise"; issues: CritiqueIssue[] };

type VerifyResult = {
  resolved: string[];
  undefinedKeys: string[];
  /** Undefined keys that the "add references" button will resolve. */
  pendingNew: string[];
  /** Honest skip reason (compiler down, no \end{document}…). */
  skipped?: string;
};

type Turn = {
  id: number;
  action: AiAction | "draft" | "plan" | "image";
  /** Compile-error patch (action "fix" through /ai/fix). */
  fix?: FixPatch;
  /** Image → LaTeX result. */
  image?: ImageResult;
  prompt: string;
  answer: string;
  streaming: boolean;
  error?: string;
  /** Selection captured when the request was made, for "Replace". */
  range?: { fileId: string; from: number; to: number; text: string };
  /** Model reasoning ("thinking"): streamed live, never persisted server-side. */
  thinking?: string;
  /** Total thinking time in ms, frozen when the answer tokens start. */
  thinkingMs?: number;
  /** Epoch ms of the first thinking token, for the live elapsed label. */
  thinkStart?: number;
  /** What "Regenerate" replays for run()-based actions. */
  instruction?: string;
  labelKey?: MsgKey;
  /** Drafting agent extras. */
  stage?: "searching" | "drafting" | "planning" | "critiquing" | "verifying";
  evidence?: EvidenceItem[];
  draft?: DraftResult;
  refsAdded?: boolean;
  plan?: AgentPlan;
  critique?: Critique;
  verify?: VerifyResult;
  wordCount?: number;
  wordBudget?: number;
};

/** Word budget per length selector value (mirrors the API contract). */
const LENGTH_WORDS = { short: 150, normal: 400, long: 700 } as const;

type Props = {
  projectId: string;
  enabled: boolean;
  activeFile: { id: string; path: string } | null;
  editor: React.RefObject<EditorHandle | null>;
  lastLog: string | null;
  flush: () => Promise<void>;
  /** Adds papers to the project .bib (used by the drafting agent). */
  onAddPapers?: (
    papers: { source: "openalex" | "s2" | "arxiv"; paperId: string }[],
  ) => Promise<void>;
  /** Per-project drafting steering, persisted through PATCH /api/projects/[id]. */
  initialSteering: { instructions: string; sample: string };
  /** Section plan saved on the project from a previous "plan" run, if any. */
  initialPlan?: AgentPlan | null;
  /** One-shot instruction from the review panel ("Fix with the assistant"):
   *  seeds the input once each time the value changes, never on remounts. */
  initialInstruction?: string;
  /** Project AI policy (owner's decision, enforced on the server). */
  initialPolicy?: AiPolicy;
  isOwner?: boolean;
  /** Applies a reviewed compile-error patch as an undoable edit. */
  applyPatch?: ApplyPatch;
  onRecompile?: () => void;
};

const LABEL_KEY: Record<AiAction | "draft", MsgKey> = {
  improve: "ai.action.improve",
  explain: "ai.action.explain",
  continue: "ai.action.continue",
  fix: "ai.action.fix",
  ask: "ai.action.ask",
  draft: "ai.action.draft",
};

/** Drafting stages -> status line ("planning" belongs to plan turns). */
const STAGE_KEY: Partial<Record<NonNullable<Turn["stage"]>, MsgKey>> = {
  searching: "ai.draft.searching",
  drafting: "ai.draft.drafting",
  critiquing: "ai.draft.critiquing",
  verifying: "ai.draft.verifying",
};

const firstCodeBlock = (s: string) =>
  /```(?:latex|tex)?\n([\s\S]*?)```/.exec(s)?.[1]?.trimEnd() ?? null;

/** Actions served by run() — the ones "Regenerate" can replay. */
const RUN_ACTIONS: ReadonlySet<string> = new Set(["improve", "explain", "continue", "ask"]);

export function AiPanel({
  projectId,
  enabled,
  activeFile,
  editor,
  lastLog,
  flush,
  onAddPapers,
  initialSteering,
  initialPlan,
  initialInstruction,
  initialPolicy = "any",
  isOwner = false,
  applyPatch,
  onRecompile,
}: Props) {
  const { t, lang } = useI18n();
  const [turns, setTurns] = useState<Turn[]>([]);
  const [question, setQuestion] = useState("");
  const [hint, setHint] = useState<string | null>(null);
  const [policy, setPolicy] = useState<AiPolicy>(initialPolicy);
  // Set when the project's policy (not a missing provider) blocks this user.
  const [blocked, setBlocked] = useState<"off" | "local" | null>(null);
  const [imageOpen, setImageOpen] = useState(false);
  const [csvOpen, setCsvOpen] = useState(false);
  // What the editor has selected right now: the contextual strip (rewrite /
  // explain on the selection) appears only when there is one — Prism-style,
  // actions surface when they apply instead of living in a permanent toolbar.
  const [selText, setSelText] = useState("");
  // The selection chip stays dismissed until the user selects something else.
  const [dismissedSel, setDismissedSel] = useState("");
  const plusRef = useOutsideClose();
  const modeRef = useOutsideClose();
  useEffect(() => {
    const id = setInterval(() => {
      const s = editor.current?.selection().text ?? "";
      const next = s.trim() && s.length <= 400 ? s.trim() : "";
      setSelText((prev) => (prev === next ? prev : next));
    }, 700);
    return () => clearInterval(id);
  }, [editor]);
  // One-shot seeding from the review panel: the ref remembers the last value
  // consumed, so re-renders and tab switches never overwrite what the user types.
  const lastSeed = useRef<string | null>(null);
  useEffect(() => {
    if (!initialInstruction || lastSeed.current === initialInstruction) return;
    lastSeed.current = initialInstruction;
    setQuestion(initialInstruction);
  }, [initialInstruction]);
  const abort = useRef<AbortController | null>(null);
  // Leaving the workspace mid-stream must stop the generation: nobody is
  // reading it and it keeps burning the user's ai rate-limit budget.
  useEffect(() => () => abort.current?.abort(), []);
  // Seed the conversation with the persisted history (empty state = fresh).
  const [seeded, setSeeded] = useState(false);
  useEffect(() => {
    if (seeded) return;
    setSeeded(true);
    api<{
      messages: { role: string; action: string; content: string }[] | null;
      policy?: AiPolicy;
      blocked?: "off" | "local";
    }>("GET", `/api/projects/${projectId}/ai`)
      .then((r) => {
        if (r.policy) setPolicy(r.policy);
        setBlocked(r.blocked ?? null);
        const msgs = (r.messages ?? []).filter((m) => m.content.trim());
        if (msgs.length === 0) return;
        setTurns((prev) => {
          if (prev.length > 0) return prev; // live turns win over history
          let n = 0;
          const history: Turn[] = [];
          for (const m of msgs) {
            const isUser = m.role === "user";
            const turn: Turn = {
              id: --n,
              action: (m.action as Turn["action"]) || "ask",
              prompt: isUser ? m.content : "",
              answer: isUser ? "" : m.content,
              streaming: false,
            };
            // Rehydrate what can be re-rendered structurally.
            if (!isUser && m.action === "plan") {
              try {
                turn.plan = JSON.parse(m.content) as AgentPlan;
              } catch {
                /* raw text fallback */
              }
            }
            history.push(turn);
          }
          return history;
        });
      })
      .catch(() => {});
  }, [projectId, seeded]);
  const nextId = useRef(1);
  const busy = turns.some((t) => t.streaming);
  // Live "Thinking · Ns" label: one shared 1s tick, running only while some
  // turn is streaming reasoning that has not produced answer tokens yet.
  const thinkingLive = turns.some((t) => t.streaming && t.thinking && !t.answer);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!thinkingLive) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [thinkingLive]);
  const [steerOpen, setSteerOpen] = useState(false); // settings popover (steering/policy/record/RAG)
  const [instructions, setInstructions] = useState(initialSteering.instructions);
  const [sample, setSample] = useState(initialSteering.sample);
  const [length, setLength] = useState<"short" | "normal" | "long">("normal");
  const [steerSaved, setSteerSaved] = useState(false);
  const [plan, setPlan] = useState<AgentPlan | null>(initialPlan ?? null);
  // RAG index of the project's own files: status line + re-index button.
  const [rag, setRag] = useState<{ files: number; chunks: number; updatedAt: string } | null>(null);
  const [indexing, setIndexing] = useState(false);
  useEffect(() => {
    api<{ status: { files: number; chunks: number; updatedAt: string } | null }>(
      "GET",
      `/api/projects/${projectId}/rag`,
    )
      .then((r) => setRag(r.status))
      .catch(() => {});
  }, [projectId]);

  async function runIndex() {
    if (indexing) return;
    setIndexing(true);
    try {
      const r = await api<{ files: number; chunks: number; updatedAt: string }>(
        "POST",
        `/api/projects/${projectId}/rag`,
        {},
      );
      setRag(r);
    } catch (err) {
      setHint((err as Error).message);
    } finally {
      setIndexing(false);
    }
  }

  async function saveSteering(next: { instructions?: string; sample?: string }) {
    setSteerSaved(false);
    try {
      await api("PATCH", `/api/projects/${projectId}`, {
        ...(next.instructions !== undefined ? { aiInstructions: next.instructions } : {}),
        ...(next.sample !== undefined ? { aiStyleSample: next.sample } : {}),
      });
      setSteerSaved(true);
      setTimeout(() => setSteerSaved(false), 1500);
    } catch (err) {
      setHint((err as Error).message);
    }
  }

  if (!enabled) {
    return (
      <div className="p-6 text-sm leading-relaxed text-muted">
        <h2 className="text-base font-semibold text-ink">{t("ai.disabled.title")}</h2>
        {blocked ? (
          // The owner's decision, not a missing provider, is what stops here.
          <p
            role="status"
            data-testid="ai-blocked"
            className="mt-2 rounded-md bg-[var(--pill-warning-bg)] px-2.5 py-1.5 text-xs text-[var(--pill-warning-ink)]"
          >
            {t(blocked === "off" ? "ai.policy.blocked.off" : "ai.policy.blocked.local")}
          </p>
        ) : (
          <>
            <p className="mt-2">
              {t("ai.disabled.body", { var1: "LLM_BASE_URL", var2: "LLM_MODEL" })}
            </p>
            <Link href="/settings" className="btn btn-sm mt-4">
              {t("settings.title")}
            </Link>
          </>
        )}
      </div>
    );
  }

  const patch = (id: number, p: Partial<Turn>) =>
    setTurns((ts) => ts.map((t) => (t.id === id ? { ...t, ...p } : t)));

  /**
   * One chat action against POST /ai. `again` replays a previous turn's
   * capture (Regenerate): same action/instruction, same selection and file,
   * instead of whatever the editor holds right now.
   */
  async function run(
    action: AiAction,
    instruction = "",
    labelKey?: MsgKey,
    again?: { fileId: string; sel: { from: number; to: number; text: string } },
  ) {
    const ed = editor.current;
    const fresh = ed && activeFile ? { fileId: activeFile.id, sel: ed.selection() } : null;
    const target = again ?? fresh;
    if (!target || busy) return;
    const sel = target.sel;
    if ((action === "improve" || action === "explain") && !sel.text.trim()) {
      setHint(t("ai.selectFirst"));
      return;
    }
    setHint(null);
    const id = nextId.current++;
    const label = t(labelKey ?? LABEL_KEY[action]);
    const prompt =
      action === "ask"
        ? instruction
        : sel.text
          ? `${label}: «${sel.text.slice(0, 140)}${sel.text.length > 140 ? "…" : ""}»`
          : label;
    const history =
      action === "ask"
        ? turns
            .filter((t) => t.action === "ask" && t.answer && !t.error)
            .slice(-3)
            .flatMap((t) => [
              { role: "user" as const, content: t.prompt },
              { role: "assistant" as const, content: t.answer },
            ])
        : [];
    setTurns((ts) => [
      ...ts,
      {
        id,
        action,
        prompt,
        answer: "",
        streaming: true,
        range: sel.text ? { fileId: target.fileId, ...sel } : undefined,
        instruction,
        labelKey,
      },
    ]);

    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      await flush(); // the server reads the document from the database
      const res = await fetch(`/api/projects/${projectId}/ai`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          action,
          fileId: target.fileId,
          selection: sel.text,
          beforeCursor: again ? "" : ed ? ed.beforeCursor(4000) : "",
          instruction,
          log: action === "fix" ? (lastLog ?? "").slice(-20_000) : "",
          history,
        }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.issues?.[0]?.message ?? data.error ?? `Error ${res.status}`);
      }
      // NDJSON frames: {t:"think"|"text", s:"…"}. Thinking streams live into a
      // collapsible trace; text streams into the answer with a caret.
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let answer = "";
      let thinking = "";
      let thinkStart = 0;
      let thinkEnd = 0;
      let buffer = "";
      const handle = (ev: { t: string; s: string }) => {
        if (ev.t === "think") {
          if (!thinkStart) {
            thinkStart = Date.now();
            patch(id, { thinkStart });
          }
          thinking += ev.s;
          patch(id, { thinking });
        } else {
          if (thinkStart && !thinkEnd) {
            thinkEnd = Date.now();
            patch(id, { thinkingMs: thinkEnd - thinkStart });
          }
          answer += ev.s;
          patch(id, { answer });
        }
      };
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (line.trim()) handle(JSON.parse(line) as { t: string; s: string });
        }
      }
      patch(id, { streaming: false });
    } catch (err) {
      const aborted = (err as Error).name === "AbortError";
      patch(id, { streaming: false, error: aborted ? t("ai.stopped") : (err as Error).message });
    }
  }

  /**
   * Compile error → a patch on the failing lines, reviewed as a diff. Falls
   * back to the streamed explanation when the log has no locatable error.
   */
  async function fixRun() {
    if (!activeFile || busy || !lastLog) return;
    setHint(null);
    const id = nextId.current++;
    setTurns((ts) => [
      ...ts,
      { id, action: "fix", prompt: t(LABEL_KEY.fix), answer: "", streaming: true },
    ]);
    try {
      await flush();
      const fix = await api<FixPatch>("POST", `/api/projects/${projectId}/ai/fix`, {
        log: lastLog.slice(-20_000),
        lang,
      });
      patch(id, { streaming: false, fix, answer: fix.explanation });
    } catch (err) {
      if (err instanceof ApiError && err.status === 422) {
        // No file:line in the log: the free-form explanation is still useful.
        setTurns((ts) => ts.filter((x) => x.id !== id));
        void run("fix");
        return;
      }
      patch(id, { streaming: false, error: (err as Error).message });
    }
  }

  function addImageTurn(result: ImageResult, req: { kind: ImageKind; hint: string }) {
    const id = nextId.current++;
    setTurns((ts) => [
      ...ts,
      {
        id,
        action: "image",
        prompt:
          t("ai.image.prompt", { kind: t(IMAGE_KIND_KEY[req.kind]) }) +
          (req.hint ? ` · ${req.hint}` : ""),
        answer: result.latex,
        streaming: false,
        image: result,
        error: result.unreadable ? t("ai.image.unreadable") : undefined,
      },
    ]);
    setImageOpen(false);
  }

  /** Drafting agent: search literature + stream a section draft (NDJSON). */
  async function draft(
    instruction: string,
    section?: { title: string; goal: string; words: number },
  ) {
    const ed = editor.current;
    if (!ed || !activeFile || busy || !isTex) return;
    setHint(null);
    const id = nextId.current++;
    setTurns((ts) => [
      ...ts,
      { id, action: "draft", prompt: instruction, answer: "", streaming: true, stage: "searching" },
    ]);
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      await flush();
      const res = await fetch(`/api/projects/${projectId}/agent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({
          instruction,
          fileId: activeFile.id,
          length,
          ...(section ? { section } : {}),
        }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.issues?.[0]?.message ?? data.error ?? `Error ${res.status}`);
      }
      await readAgentStream(id, res);
    } catch (err) {
      const aborted = (err as Error).name === "AbortError";
      patch(id, { streaming: false, error: aborted ? t("ai.stopped") : (err as Error).message });
    }
  }

  /** Shared NDJSON reader for the agent routes. */
  async function readAgentStream(id: number, res: Response) {
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        handleAgentLine(id, JSON.parse(line));
      }
    }
    patch(id, { streaming: false });
  }

  /** Planning agent: one structured outline for the whole document (NDJSON). */
  async function planRun(instruction: string) {
    const ed = editor.current;
    if (!ed || !activeFile || busy || !isTex) return;
    setHint(null);
    const id = nextId.current++;
    setTurns((ts) => [
      ...ts,
      { id, action: "plan", prompt: instruction, answer: "", streaming: true, stage: "planning" },
    ]);
    const ctrl = new AbortController();
    abort.current = ctrl;
    try {
      await flush();
      const res = await fetch(`/api/projects/${projectId}/agent`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: ctrl.signal,
        body: JSON.stringify({ action: "plan", instruction, fileId: activeFile.id }),
      });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.issues?.[0]?.message ?? data.error ?? `Error ${res.status}`);
      }
      await readAgentStream(id, res);
    } catch (err) {
      const aborted = (err as Error).name === "AbortError";
      patch(id, { streaming: false, error: aborted ? t("ai.stopped") : (err as Error).message });
    }
  }

  function handleAgentLine(id: number, event: Record<string, unknown>) {
    if (event.type === "status") {
      patch(id, { stage: event.stage as Turn["stage"] });
    } else if (event.type === "evidence") {
      patch(id, { evidence: event.items as EvidenceItem[] });
    } else if (event.type === "token") {
      setTurns((ts) =>
        ts.map((turn) => (turn.id === id ? { ...turn, answer: turn.answer + event.text } : turn)),
      );
    } else if (event.type === "plan") {
      setPlan(event.plan as AgentPlan);
      patch(id, { plan: event.plan as AgentPlan, answer: "" });
    } else if (event.type === "critique") {
      patch(id, {
        critique: {
          verdict: event.verdict as Critique["verdict"],
          issues: event.issues as CritiqueIssue[],
        },
      });
    } else if (event.type === "verify") {
      patch(id, {
        verify: {
          resolved: (event.resolved as string[]) ?? [],
          undefinedKeys: (event.undefinedKeys as string[]) ?? [],
          pendingNew: (event.pendingNew as string[]) ?? [],
          skipped: event.skipped as string | undefined,
        },
      });
    } else if (event.type === "done") {
      patch(id, {
        answer: event.latex as string,
        draft: {
          latex: event.latex as string,
          usedKeys: event.usedKeys as string[],
          newPapers: event.newPapers as DraftResult["newPapers"],
        },
        wordCount: event.wordCount as number | undefined,
        wordBudget: event.wordBudget as number | undefined,
      });
    } else if (event.type === "error") {
      patch(id, { streaming: false, error: event.message as string });
    }
  }

  async function addReferences(turn: Turn) {
    if (!turn.draft || turn.refsAdded) return;
    setTurns((ts) => ts.map((x) => (x.id === turn.id ? { ...x, refsAdded: true } : x)));
    try {
      await onAddPapers?.(turn.draft.newPapers);
    } catch (err) {
      setTurns((ts) =>
        ts.map((x) =>
          x.id === turn.id ? { ...x, refsAdded: false, error: (err as Error).message } : x,
        ),
      );
    }
  }

  /** One click from a plan row to a bounded section draft. */
  function draftSection(s: AgentPlan["sections"][number]) {
    void draft(
      t("ai.plan.sectionInstruction", {
        title: s.title,
        goal: s.goal,
        points: s.points.join("; "),
        cites: s.cite.join(", "),
      }),
      { title: s.title, goal: s.goal, words: LENGTH_WORDS[length] },
    );
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  }

  /** Send in a non-chat mode (draft a section / plan the paper). */
  function sendMode(kind: "draft" | "plan") {
    if (!isTex) {
      setHint(t("ai.draft.needsTex"));
      return;
    }
    const q = question.trim();
    if (q.length < 8) {
      setHint(t(kind === "draft" ? "ai.draft.hint" : "ai.plan.hint"));
      return;
    }
    setQuestion("");
    if (kind === "draft") void draft(q);
    else void planRun(q);
  }

  function send() {
    const q = question.trim();
    if (!q) return;
    setQuestion("");
    void run("ask", q);
  }

  const isTex = activeFile?.path.endsWith(".tex") ?? false;
  // The last completed run()-based turn — the only one that offers Regenerate.
  const lastRunnable = [...turns].reverse().find((x) => !x.streaming && RUN_ACTIONS.has(x.action));

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Header: one title, one settings popover. Every control that used to
          live in a six-button toolbar moved to where it applies: rewrite and
          explain to the selection strip, fix to the compile-error strip, the
          rest into the composer's + menu. */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3 py-2">
        <p className="text-sm font-semibold">{t("ai.title")}</p>
        <div className="flex items-center gap-2">
          {!blocked && policy !== "any" && (
            <span className="pill" title={t("ai.policy.desc")}>
              {t(policy === "off" ? "ai.policy.off" : "ai.policy.local")}
            </span>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            aria-expanded={steerOpen}
            aria-label={t("ai.settings")}
            title={t("ai.settings")}
            onClick={() => setSteerOpen(!steerOpen)}
            data-testid="ai-settings"
          >
            <Settings size={14} aria-hidden />
          </button>
        </div>
      </div>
      {blocked && (
        <p
          role="status"
          data-testid="ai-blocked"
          className="shrink-0 border-b border-line bg-[var(--pill-warning-bg)] px-3 py-1.5 text-xs text-[var(--pill-warning-ink)]"
        >
          {t(blocked === "off" ? "ai.policy.blocked.off" : "ai.policy.blocked.local")}
        </p>
      )}
      {steerOpen && (
        <div className="max-h-[55%] shrink-0 space-y-3 overflow-y-auto border-b border-line p-3">
          <p className="label">
            {t("ai.steer.title")} {steerSaved ? `· ${t("ai.steer.saved")}` : ""}
          </p>
          <label className="flex flex-col gap-1 text-xs">
            <span className="label">{t("ai.steer.instructions")}</span>
            <textarea
              className="input min-h-[52px] resize-none text-xs"
              value={instructions}
              maxLength={4000}
              placeholder={t("ai.steer.instructions.ph")}
              onChange={(e) => setInstructions(e.target.value)}
              onBlur={() => void saveSteering({ instructions })}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="label">{t("ai.steer.sample")}</span>
            <textarea
              className="input min-h-[52px] resize-none text-xs"
              value={sample}
              maxLength={4000}
              placeholder={t("ai.steer.sample.ph")}
              onChange={(e) => setSample(e.target.value)}
              onBlur={() => void saveSteering({ sample })}
            />
          </label>
          <label className="flex items-center gap-2 text-xs">
            <span className="label">{t("ai.steer.length")}</span>
            <select
              className="select h-7 text-xs"
              value={length}
              onChange={(e) => setLength(e.target.value as typeof length)}
            >
              <option value="short">{t("ai.steer.length.short")}</option>
              <option value="normal">{t("ai.steer.length.normal")}</option>
              <option value="long">{t("ai.steer.length.long")}</option>
            </select>
          </label>
          <div className="border-t border-line pt-2">
            <AiPolicyControl
              projectId={projectId}
              policy={policy}
              isOwner={isOwner}
              onChange={(p) => {
                setPolicy(p);
                // React immediately: "off" blocks everyone; the other two
                // depend on the user's endpoint and are recomputed on load.
                setBlocked(p === "off" ? "off" : null);
              }}
            />
          </div>
          <DisclosureCard
            projectId={projectId}
            onInsert={(latex) => editor.current?.insertAtCursor(latex)}
          />
          <p className="text-xs text-muted">
            {indexing
              ? t("rag.indexing")
              : rag
                ? t("rag.status", {
                    n: rag.chunks,
                    m: rag.files,
                    date: new Intl.DateTimeFormat(lang, {
                      dateStyle: "short",
                      timeStyle: "short",
                    }).format(new Date(rag.updatedAt)),
                  })
                : t("rag.none")}
            {!indexing && (
              <button
                type="button"
                className="ml-1 underline hover:text-ink"
                onClick={() => void runIndex()}
              >
                {t("rag.index")}
              </button>
            )}
          </p>
        </div>
      )}

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3" aria-live="polite">
        {plan && <PlanView plan={plan} busy={busy} onDraft={draftSection} />}
        {turns.length === 0 && !plan && (
          <div className="flex h-full flex-col items-center justify-center gap-3 px-2 text-center">
            <p className="max-w-[26ch] text-sm text-muted">{t("ai.empty")}</p>
            <p className="max-w-[30ch] text-xs font-medium text-ink">{t("ai.trust")}</p>
            <div className="flex flex-wrap justify-center gap-1.5">
              {(["ai.suggest.1", "ai.suggest.2", "ai.suggest.3"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setQuestion(t(k))}
                >
                  {t(k)}
                </button>
              ))}
            </div>
          </div>
        )}
        {turns.map((turn) => (
          <article key={turn.id} className="space-y-2">
            <p className="text-xs font-medium text-muted">{turn.prompt}</p>
            {turn.action === "plan" && turn.streaming && (
              <p className="text-xs text-muted">{t("ai.plan.planning")}</p>
            )}
            {turn.action === "draft" && turn.streaming && (
              <p className="text-xs text-muted">
                {t(STAGE_KEY[turn.stage ?? "searching"] ?? "ai.draft.drafting")}
              </p>
            )}
            {turn.action === "draft" && turn.evidence && turn.evidence.length > 0 && (
              <details className="text-xs">
                <summary className="cursor-pointer text-muted">
                  {t("ai.draft.evidence")} <span className="num">({turn.evidence.length})</span>
                </summary>
                <ul className="mt-1 space-y-1">
                  {turn.evidence.map((e) => (
                    <li key={e.key} className="text-muted">
                      <span className={e.inBib ? "" : "text-ink"}>{e.key}</span> · {e.title}
                    </li>
                  ))}
                </ul>
              </details>
            )}
            <div className="space-y-2 rounded-lg border border-line bg-surface p-3 text-sm">
              {turn.thinking && (
                <details
                  open={!turn.answer && turn.streaming}
                  className="text-xs"
                  data-testid="ai-thinking"
                >
                  <summary className="cursor-pointer text-muted">
                    {t("ai.think.title")} ·{" "}
                    {t("ai.think.for", {
                      s:
                        turn.streaming && !turn.answer
                          ? // Live count while the model reasons; frozen once text starts.
                            Math.max(
                              1,
                              Math.round((Date.now() - (turn.thinkStart ?? Date.now())) / 1000),
                            )
                          : Math.max(1, Math.round((turn.thinkingMs ?? 0) / 1000)),
                    })}
                  </summary>
                  <p className="mt-1 whitespace-pre-wrap text-muted">{turn.thinking}</p>
                </details>
              )}
              {turn.fix ? (
                <FixBody fix={turn.fix} />
              ) : turn.image ? (
                <ImageBody image={turn.image} />
              ) : turn.action === "improve" &&
                turn.range &&
                !turn.streaming &&
                turn.answer &&
                !turn.error ? (
                <DiffView
                  before={turn.range.text}
                  after={keepEdges(turn.range.text, turn.answer)}
                />
              ) : turn.answer ? (
                <MarkdownView text={turn.answer} caret={turn.streaming} />
              ) : turn.streaming && !turn.thinking ? (
                <span className="text-muted">{t("ai.thinking")}</span>
              ) : null}
              {turn.error && <p className="mt-1 text-sm text-danger">{turn.error}</p>}
              {turn.action === "draft" && <DraftMeta turn={turn} />}
            </div>
            {!turn.streaming && turn.answer && (
              <TurnActions
                turn={turn}
                editor={editor}
                activeFileId={activeFile?.id}
                addReferences={addReferences}
                applyPatch={applyPatch}
                onRecompile={onRecompile}
                onRegenerate={
                  lastRunnable?.id === turn.id
                    ? () => {
                        const again = turn.range
                          ? {
                              fileId: turn.range.fileId,
                              sel: {
                                from: turn.range.from,
                                to: turn.range.to,
                                text: turn.range.text,
                              },
                            }
                          : activeFile
                            ? { fileId: activeFile.id, sel: { from: 0, to: 0, text: "" } }
                            : undefined;
                        void run(
                          turn.action as AiAction,
                          turn.instruction ?? "",
                          turn.labelKey,
                          again,
                        );
                      }
                    : undefined
                }
                regenDisabled={busy}
              />
            )}
          </article>
        ))}
      </div>

      {/* Context zone, attached to the composer: ONE block whose rows appear
          only when they apply. The selection rides as a chip with a dismiss,
          the compile failure as a warning row — never two competing bands. */}
      {(selText || lastLog) && !busy && !blocked && (
        <div className="shrink-0 space-y-1.5 border-t border-line bg-raised px-3 py-2">
          {selText && selText !== dismissedSel && (
            <div className="flex items-center gap-1.5" data-testid="selection-strip">
              <span
                className="max-w-[60%] shrink-0 truncate font-mono text-[11px] text-muted"
                title={selText}
              >
                «{selText}»
              </span>
              <RewriteMenu
                disabled={busy || !isTex}
                onPick={(r) => void run("improve", r.instruction, r.key)}
              />
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => run("explain")}
                disabled={busy}
              >
                {t("ai.explain")}
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm ml-auto shrink-0"
                aria-label={t("ai.ctx.dismiss")}
                title={t("ai.ctx.dismiss")}
                onClick={() => setDismissedSel(selText)}
              >
                <X size={12} aria-hidden />
              </button>
            </div>
          )}
          {lastLog && (
            <div className="flex items-center justify-between gap-2" data-testid="fix-strip">
              <p className="min-w-0 flex-1 truncate text-xs text-[var(--pill-warning-ink)]">
                {t("ai.fix.strip")}
              </p>
              <button
                type="button"
                className="btn btn-sm shrink-0"
                onClick={() => void fixRun()}
                data-testid="fix-button"
              >
                {t("ai.fix")}
              </button>
            </div>
          )}
        </div>
      )}
      {imageOpen && (
        <ImageToLatex
          projectId={projectId}
          onResult={addImageTurn}
          onClose={() => setImageOpen(false)}
        />
      )}
      {csvOpen && (
        <CsvTable
          onInsert={(latex) => editor.current?.insertAtCursor(latex)}
          onClose={() => setCsvOpen(false)}
        />
      )}

      {/* Composer: + menu for insertions, Enter to ask, the mode under Send. */}
      <div className="shrink-0 space-y-1.5 border-t border-line p-2.5">
        <div className="flex items-end gap-1.5">
          <details className="relative shrink-0" ref={plusRef}>
            <summary
              className="btn cursor-pointer list-none"
              aria-label={t("ai.plus")}
              title={t("ai.plus")}
              data-testid="plus-menu"
            >
              <Plus size={15} aria-hidden />
            </summary>
            <div className="absolute bottom-full left-0 z-20 mb-1 w-56 rounded-lg border border-line bg-surface p-1 shadow-[0_8px_24px_rgba(0,0,0,0.12)]">
              <button
                type="button"
                className="block w-full rounded-md px-3 py-1.5 text-left text-sm hover:bg-raised"
                onClick={() => {
                  plusRef.current?.removeAttribute("open");
                  setImageOpen((o) => !o);
                }}
                disabled={busy || !isTex || !!blocked}
              >
                {t("ai.image.button")}
              </button>
              <button
                type="button"
                className="block w-full rounded-md px-3 py-1.5 text-left text-sm hover:bg-raised"
                onClick={() => {
                  plusRef.current?.removeAttribute("open");
                  setCsvOpen((o) => !o);
                }}
                disabled={busy || !isTex || !!blocked}
              >
                {t("ai.csv.button")}
              </button>
              <button
                type="button"
                className="block w-full rounded-md px-3 py-1.5 text-left text-sm hover:bg-raised"
                onClick={() => {
                  plusRef.current?.removeAttribute("open");
                  run("continue");
                }}
                disabled={busy || !isTex || !!blocked}
              >
                {t("ai.continue")}
              </button>
            </div>
          </details>
          <label htmlFor="ai-question" className="sr-only">
            {t("ai.placeholder")}
          </label>
          <textarea
            id="ai-question"
            className="input min-h-[52px] flex-1 resize-none"
            placeholder={t("ai.placeholder")}
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={onKey}
            maxLength={4000}
          />
          {busy ? (
            <button
              type="button"
              className="btn shrink-0"
              onClick={() => abort.current?.abort()}
              aria-label={t("ai.stop")}
            >
              <Square size={13} aria-hidden />
            </button>
          ) : (
            <div className="flex shrink-0 items-stretch">
              <button
                type="button"
                className="btn btn-primary rounded-r-none"
                onClick={send}
                disabled={!question.trim()}
                data-testid="ai-send"
                aria-label={t("ai.send")}
              >
                <Send size={14} aria-hidden />
              </button>
              <details className="relative">
                <summary
                  className="btn btn-primary cursor-pointer list-none rounded-l-none border-l border-line/40 px-1.5"
                  aria-label={t("ai.mode")}
                  title={t("ai.mode")}
                  data-testid="mode-menu"
                >
                  <ChevronDown size={13} aria-hidden />
                </summary>
                <div className="absolute bottom-full right-0 z-20 mb-1 w-60 rounded-lg border border-line bg-surface p-1 shadow-[0_8px_24px_rgba(0,0,0,0.12)]">
                  <button
                    type="button"
                    className="block w-full rounded-md px-3 py-1.5 text-left text-sm hover:bg-raised"
                    onClick={() => {
                      modeRef.current?.removeAttribute("open");
                      sendMode("draft");
                    }}
                    title={t("ai.draft.hint")}
                  >
                    {t("ai.draft.button")}
                  </button>
                  <button
                    type="button"
                    className="block w-full rounded-md px-3 py-1.5 text-left text-sm hover:bg-raised"
                    onClick={() => {
                      modeRef.current?.removeAttribute("open");
                      sendMode("plan");
                    }}
                    title={t("ai.plan.hint")}
                  >
                    {t("ai.plan.button")}
                  </button>
                </div>
              </details>
            </div>
          )}
        </div>
        <p className="text-xs text-muted" aria-live="polite">
          {hint ?? t("ai.hint")}
        </p>
      </div>
    </div>
  );
}

const KIND_KEY: Record<CritiqueIssue["kind"], MsgKey> = {
  evidence: "ai.critique.kind.evidence",
  citation: "ai.critique.kind.citation",
  structure: "ai.critique.kind.structure",
  latex: "ai.critique.kind.latex",
};

/** Critique chips, citation verification and word counter under a draft. */
function DraftMeta({ turn }: { turn: Turn }) {
  const { t } = useI18n();
  const v = turn.verify;
  return (
    <div className="mt-2 space-y-1.5 text-xs">
      {turn.critique && (
        <div className="flex flex-wrap gap-1.5">
          <span
            className={`font-medium ${turn.critique.verdict === "ok" ? "text-ok" : "text-warn"}`}
          >
            {turn.critique.verdict === "ok" ? t("ai.critique.ok") : t("ai.critique.revise")}
          </span>
          {turn.critique.issues.map((issue, i) => (
            <span key={i} className="text-muted">
              {t(KIND_KEY[issue.kind])}: {issue.note}
            </span>
          ))}
        </div>
      )}
      {v &&
        (v.skipped ? (
          <p className="text-muted">{t("ai.verify.skipped", { reason: v.skipped })}</p>
        ) : (
          <p className="text-muted">
            {t("ai.verify.line", {
              resolved: v.resolved.length,
              pending: v.pendingNew.length,
              unresolved: v.undefinedKeys.length - v.pendingNew.length,
            })}
          </p>
        ))}
      {typeof turn.wordCount === "number" && turn.wordBudget ? (
        <p className={turn.wordCount > turn.wordBudget ? "text-warn" : "text-muted"}>
          {t("ai.words", { n: turn.wordCount, budget: turn.wordBudget })}
        </p>
      ) : null}
    </div>
  );
}

/** The editable-in-spirit section plan: rows the user drafts one by one. */
function PlanView({
  plan,
  busy,
  onDraft,
}: {
  plan: AgentPlan;
  busy: boolean;
  onDraft: (s: AgentPlan["sections"][number]) => void;
}) {
  const { t } = useI18n();
  return (
    <section
      aria-labelledby="ai-plan-title"
      className="rounded-lg border border-line bg-surface p-3"
    >
      <h3 id="ai-plan-title" className="text-sm font-medium">
        {t("ai.plan.title")} <span className="text-xs font-normal text-muted">· {plan.title}</span>
      </h3>
      <ol className="mt-2 space-y-2">
        {plan.sections.map((s, i) => (
          <li key={i} className="rounded-md border border-line p-2">
            <p className="text-sm font-medium">
              {i + 1}. {s.title}
            </p>
            {s.goal && <p className="mt-0.5 text-xs text-muted">{s.goal}</p>}
            {s.points.length > 0 && (
              <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs text-muted">
                {s.points.map((p, j) => (
                  <li key={j}>{p}</li>
                ))}
              </ul>
            )}
            <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => onDraft(s)}
              >
                {t("ai.plan.draft")}
              </button>
              {s.cite.length > 0 && (
                <span className="font-mono text-[11px] text-muted">{s.cite.join(" · ")}</span>
              )}
            </div>
          </li>
        ))}
      </ol>
    </section>
  );
}

function TurnActions({
  turn,
  editor,
  activeFileId,
  addReferences,
  applyPatch,
  onRecompile,
  onRegenerate,
  regenDisabled = false,
}: {
  turn: Turn;
  editor: React.RefObject<EditorHandle | null>;
  activeFileId?: string;
  addReferences: (turn: Turn) => Promise<void>;
  applyPatch?: ApplyPatch;
  onRecompile?: () => void;
  /** Set only on the last completed chat turn: replays the same request. */
  onRegenerate?: () => void;
  regenDisabled?: boolean;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  // Outcome of applying a reviewed change: nothing yet / landed / text moved on.
  const [applied, setApplied] = useState<"none" | "ok" | "stale">("none");
  const isEdit = turn.action === "improve" || turn.action === "continue";
  // The rewrite the author saw as a diff — boundary whitespace of the original
  // restored around the model's trimmed answer, so diff and applied text match.
  const improved =
    turn.action === "improve" && turn.range
      ? keepEdges(turn.range.text, turn.answer.trim())
      : turn.answer.trim();
  const code =
    turn.action === "image"
      ? (turn.image?.latex ?? null)
      : isEdit
        ? improved
        : firstCodeBlock(turn.answer);
  const canReplace = turn.action === "improve" && turn.range && turn.range.fileId === activeFileId;
  if (turn.action === "draft" && turn.draft) {
    return (
      <div className="flex flex-wrap gap-1.5">
        <button
          type="button"
          className="btn btn-primary"
          onClick={() => editor.current?.insertAtCursor(turn.draft!.latex)}
        >
          {t("ai.draft.insert")}
        </button>
        {turn.draft.newPapers.length > 0 && !turn.refsAdded && (
          <button
            type="button"
            className="btn"
            onClick={() => void addReferences(turn)}
            title={turn.draft.newPapers.map((p) => p.key).join(", ")}
          >
            {t("ai.draft.addRefs", { var1: turn.draft.newPapers.length })}
          </button>
        )}
        {turn.refsAdded && (
          <span className="self-center text-xs text-ok">{t("ai.draft.refsAdded")}</span>
        )}
        <button
          type="button"
          className="btn btn-ghost"
          onClick={async () => {
            await navigator.clipboard.writeText(turn.draft!.latex);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? t("figure.copied") : t("ai.copy")}
        </button>
      </div>
    );
  }
  // Compile-error patch: apply the reviewed lines and recompile in one click.
  if (turn.action === "fix" && turn.fix) {
    return (
      <div className="flex flex-wrap items-center gap-1.5">
        {applied !== "ok" ? (
          <button
            type="button"
            className="btn btn-primary"
            data-testid="fix-apply"
            onClick={() => {
              const ok =
                applyPatch?.({
                  fileId: turn.fix!.fileId,
                  startLine: turn.fix!.startLine,
                  endLine: turn.fix!.endLine,
                  original: turn.fix!.original,
                  replacement: turn.fix!.replacement,
                }) ?? false;
              setApplied(ok ? "ok" : "stale");
              if (ok) onRecompile?.();
            }}
          >
            {t("ai.fix.apply")}
          </button>
        ) : (
          <span className="text-xs text-ok">{t("ai.fix.applied")}</span>
        )}
        {applied === "stale" && <span className="text-xs text-danger">{t("ai.fix.stale")}</span>}
        <button
          type="button"
          className="btn btn-ghost"
          onClick={async () => {
            await navigator.clipboard.writeText(turn.fix!.replacement);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        >
          {copied ? t("figure.copied") : t("ai.copy")}
        </button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {canReplace && code && applied !== "ok" && (
        <button
          type="button"
          className="btn btn-primary"
          data-testid="rewrite-apply"
          onClick={() => {
            const { from, to, text } = turn.range!;
            setApplied(
              editor.current?.replaceIfUnchanged(from, to, text, improved) ? "ok" : "stale",
            );
          }}
        >
          {t("ai.diff.apply")}
        </button>
      )}
      {applied === "ok" && <span className="text-xs text-ok">{t("ai.diff.applied")}</span>}
      {applied === "stale" && <span className="text-xs text-danger">{t("ai.diff.stale")}</span>}
      {code && applied !== "ok" && (
        <button type="button" className="btn" onClick={() => editor.current?.insertAtCursor(code)}>
          {turn.action === "continue"
            ? t("ai.insertAtCursor")
            : isEdit
              ? t("ai.insert")
              : t("ai.insertCode")}
        </button>
      )}
      <button
        type="button"
        className="btn btn-ghost"
        onClick={async () => {
          await navigator.clipboard.writeText(code ?? turn.answer);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        }}
      >
        {copied ? t("figure.copied") : t("ai.copy")}
      </button>
      {onRegenerate && (
        <button
          type="button"
          className="btn btn-ghost"
          onClick={onRegenerate}
          disabled={regenDisabled}
        >
          {t("ai.regenerate")}
        </button>
      )}
    </div>
  );
}

/**
 * Restores the original's leading/trailing whitespace around the model's
 * (usually trimmed) answer, so a rewrite never eats the space that separated
 * it from the surrounding text — and the diff shows real changes only.
 */
function keepEdges(before: string, after: string): string {
  const lead = /^\s*/.exec(before)?.[0] ?? "";
  const tail = /\s*$/.exec(before)?.[0] ?? "";
  let out = after;
  if (lead && !out.startsWith(lead)) out = lead + out.trimStart();
  if (tail && !out.endsWith(tail)) out = out.trimEnd() + tail;
  return out;
}

/** One inline node of markdown-lite; React escapes every string here. */
function MdInlineView({ node }: { node: MdInline }) {
  if ("text" in node) return node.text;
  if ("code" in node)
    return <code className="rounded bg-raised px-1 font-mono text-[0.85em]">{node.code}</code>;
  if ("bold" in node) return <strong>{node.bold}</strong>;
  if ("italic" in node) return <em>{node.italic}</em>;
  if ("br" in node) return <br />;
  return (
    <a
      href={node.link.href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent underline"
    >
      {node.link.text}
    </a>
  );
}

/** Answer body: markdown-lite (code fences, inline marks, http(s) links). */
function MarkdownView({ text, caret }: { text: string; caret?: boolean }) {
  const blocks = useMemo(() => parseMarkdown(text), [text]);
  // The caret sits inline at the end of the last paragraph — "still typing
  // here" — or alone when the answer so far is only a code block.
  const lastP = caret ? blocks.map((b) => "p" in b).lastIndexOf(true) : -1;
  return (
    <div className="leading-relaxed">
      {blocks.map((b, i) =>
        "pre" in b ? (
          <pre
            key={i}
            className="mt-2 overflow-x-auto rounded-md bg-raised p-2 font-mono text-xs whitespace-pre"
          >
            {b.pre.code}
          </pre>
        ) : (
          <p key={i} className="mt-2 first:mt-0">
            {b.p.map((node, j) => (
              <MdInlineView key={j} node={node} />
            ))}
            {i === lastP && (
              <span className="ai-caret" aria-hidden>
                ▌
              </span>
            )}
          </p>
        ),
      )}
      {caret && lastP === -1 && (
        <span className="ai-caret" aria-hidden>
          ▌
        </span>
      )}
    </div>
  );
}

/** Rewrite presets behind one menu button (selection required). */
function RewriteMenu({
  disabled,
  onPick,
}: {
  disabled: boolean;
  onPick: (preset: { key: MsgKey; instruction: string }) => void;
}) {
  const { t } = useI18n();
  const ref = useOutsideClose();
  return (
    <details className="relative" ref={ref} data-testid="rewrite-menu">
      <summary
        className={`btn cursor-pointer list-none ${disabled ? "pointer-events-none opacity-50" : ""}`}
      >
        {t("ai.rewrite")}
      </summary>
      <div className="absolute left-0 z-20 mt-1 w-52 rounded-lg border border-line bg-surface p-1 shadow-[0_8px_24px_rgba(0,0,0,0.12)]">
        {REWRITES.map((r) => (
          <button
            key={r.key}
            type="button"
            className="block w-full rounded-md px-3 py-1.5 text-left text-sm hover:bg-raised"
            onClick={() => {
              ref.current?.removeAttribute("open");
              onPick(r);
            }}
          >
            {t(r.key)}
          </button>
        ))}
      </div>
    </details>
  );
}

/** A compile-error fix: what happened, where, and the patch as a diff. */
function FixBody({ fix }: { fix: FixPatch }) {
  const { t } = useI18n();
  return (
    <div className="space-y-1.5">
      <p className="whitespace-pre-wrap">{fix.explanation}</p>
      <p className="num text-xs text-muted" data-testid="fix-where">
        {t("ai.fix.where", { path: fix.path, a: fix.startLine, b: fix.endLine })}
      </p>
      <DiffView before={fix.original} after={fix.replacement} />
    </div>
  );
}

/** Image → LaTeX result with its honest compile status. */
function ImageBody({ image }: { image: ImageResult }) {
  const { t } = useI18n();
  return (
    <div className="space-y-1.5" data-testid="image-result">
      {image.latex ? (
        <pre className="max-h-60 overflow-auto font-mono text-[12px] leading-5 whitespace-pre-wrap">
          {image.latex}
        </pre>
      ) : null}
      {image.latex &&
        (image.compiles === true ? (
          <p className="text-xs text-ok">{t("ai.image.compiles")}</p>
        ) : image.compiles === false ? (
          <p className="text-xs text-danger">
            {t("ai.image.fails", { error: image.error ?? "?" })}
          </p>
        ) : (
          <p className="text-xs text-muted">{t("ai.image.unchecked")}</p>
        ))}
    </div>
  );
}
