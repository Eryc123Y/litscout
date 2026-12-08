import { useEffect, useId, useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import {
  BookmarkPlus,
  Clock,
  EyeOff,
  Undo2,
  type LucideIcon,
} from "lucide-react";
import {
  triageQueueSchema,
  type TriageRow,
} from "@litscout/pipeline/web-contracts";
import { readingStateSchema } from "@litscout/pipeline/library-contracts";
import { apiGet, apiMutation } from "./api";
import {
  decisionOf,
  enqueueDecision,
  useDecide,
  type Decision,
  type TriageTier,
} from "./decisions";
import { countOf, formatCount } from "./format";
import { Badge } from "./components/ui/badge";
import { Button } from "./components/ui/button";
import { MathText } from "./math-text";
import { filterKeys } from "./useReader";

/** Above this many papers on the reader's topics, rows start compact. */
export const compactAbove = 60;
/** A rough pace for the time left: a glance at the summary and a key. */
const secondsPerPaper = 15;

export type QueueSize = "picks" | "all";
const sizeKey = "litscout:triage-size";
const readSize = (): QueueSize => {
  try {
    return localStorage.getItem(sizeKey) === "picks" ? "picks" : "all";
  } catch {
    return "all";
  }
};
export const reasonLabels: Record<TriageRow["reason"], string> = {
  radar: "On your project radar",
  pick: "Picked by the brief",
  code: "Public code",
};
export const tierLabels: Record<TriageTier, string> = {
  tier1: "Tier 1",
  tier2: "Tier 2",
  tier3: "Tier 3",
};
export const skipReasonChips = [
  { tag: "off_topic", label: "Off-topic" },
  { tag: "incremental", label: "Incremental" },
  { tag: "no_evidence", label: "No code/eval" },
] as const;
export const rescueReasonChips = [
  { tag: "key_method", label: "Key method" },
  { tag: "direct_baseline", label: "Baseline" },
  { tag: "explore_hit", label: "Good explore" },
] as const;
export type ChipPrompt = {
  paperId: string;
  kind: "skip" | "rescue";
  triageTier?: TriageTier;
  isExploration?: boolean;
};

/** The day's triage queue and the reader's way through it. The queue page
 * itself is the reader: this hook only knows the rows and the decisions. */
export function useTriage(day: string, enabled: boolean) {
  const [search, setSearch] = useSearchParams();
  const query = useQuery({
    queryKey: ["triage", day],
    enabled,
    queryFn: ({ signal }) =>
      apiGet(`/feed/days/${day}/triage`, triageQueueSchema, signal),
  });
  const [size, setSizeState] = useState(readSize);
  const setSize = (next: QueueSize) => {
    setSizeState(next);
    try {
      localStorage.setItem(sizeKey, next);
    } catch {
      /* The choice then lasts for this visit only. */
    }
  };
  const [tier2Expanded, setTier2Expanded] = useState(false);
  const [tier3Expanded, setTier3Expanded] = useState(false);
  const [chipPrompt, setChipPrompt] = useState<ChipPrompt | null>(null);

  useEffect(() => {
    if (!chipPrompt) return;
    const timer = window.setTimeout(() => setChipPrompt(null), 4000);
    return () => window.clearTimeout(timer);
  }, [chipPrompt]);

  const all = query.data?.items;
  const sizedRows = useMemo(
    () => (all ?? []).filter((row) => size === "all" || row.reason !== "code"),
    [all, size],
  );
  const hasTiers = Boolean(query.data?.tiered);
  const tier1Rows = useMemo(
    () => (hasTiers ? sizedRows.filter((row) => row.tier === "tier1") : []),
    [hasTiers, sizedRows],
  );
  const tier2Rows = useMemo(
    () => (hasTiers ? sizedRows.filter((row) => row.tier === "tier2") : []),
    [hasTiers, sizedRows],
  );
  const tier3Rows = useMemo(
    () => (hasTiers ? sizedRows.filter((row) => row.tier === "tier3") : []),
    [hasTiers, sizedRows],
  );
  const rows = useMemo(() => {
    if (!hasTiers) return sizedRows;
    const initial =
      tier1Rows.length > 0
        ? tier1Rows
        : tier2Rows.length > 0
          ? tier2Rows
          : tier3Rows;
    const expanded = [
      ...tier1Rows,
      ...(tier2Expanded || tier1Rows.length === 0 ? tier2Rows : []),
      ...(tier3Expanded ? tier3Rows : []),
    ];
    return expanded.length > 0 ? expanded : initial;
  }, [
    hasTiers,
    sizedRows,
    tier1Rows,
    tier2Rows,
    tier3Rows,
    tier2Expanded,
    tier3Expanded,
  ]);
  const decide = useDecide("triage");
  const [history, setHistory] = useState<
    { paper: TriageRow; from: Decision }[]
  >([]);
  const active = enabled && search.get("triage") === "1" && rows.length > 0;
  const undecided = (row: TriageRow) => decisionOf(row.readingState) === "none";
  const go = (paper: TriageRow | undefined, on: boolean) => {
    // Triage walks the queue as it is: the list's filters do not apply.
    const next = new URLSearchParams(search);
    for (const key of [...filterKeys, "paper", "paperSource", "triage"])
      next.delete(key);
    if (on) next.set("triage", "1");
    if (paper) {
      next.set("paper", paper.paperId);
      next.set("paperSource", paper.source);
    }
    setSearch(next);
  };
  return {
    /** The queue at the chosen size, in order. */
    rows,
    /** Every queued paper, whatever the size: the rows' badges use it. */
    all: all ?? [],
    tiered: Boolean(query.data?.tiered),
    hasTiers,
    tier1Rows,
    tier2Rows,
    tier3Rows,
    tier2Expanded,
    expandTier2: () => {
      setTier2Expanded(true);
      const next = tier2Rows.find(undecided) ?? tier2Rows[0];
      if (next) go(next, true);
    },
    tier3Expanded,
    toggleTier3: () => setTier3Expanded((value) => !value),
    chipPrompt,
    dismissChip: () => setChipPrompt(null),
    tagReason(reasonTag: string) {
      if (!chipPrompt) return;
      const current = chipPrompt;
      setChipPrompt(null);
      void enqueueDecision(() =>
        apiMutation(
          "/events",
          "POST",
          {
            paperId: current.paperId,
            kind: current.kind === "skip" ? "skip" : "save",
            source: "triage",
            ...(current.triageTier ? { triageTier: current.triageTier } : {}),
            reasonTag,
            ...(current.isExploration !== undefined
              ? { isExploration: current.isExploration }
              : {}),
          },
          readingStateSchema,
        ),
      ).catch(() => undefined);
    },
    toRead: query.data?.toRead ?? 0,
    size,
    setSize,
    active,
    left: rows.filter(undecided).length,
    start: () => go(rows.find(undecided) ?? rows[0], true),
    exit: () => go(undefined, false),
    /** The next paper still to decide, after the given one and wrapping. */
    nextAfter(paperId: string) {
      const at = rows.findIndex((row) => row.paperId === paperId);
      return [...rows.slice(at + 1), ...rows.slice(0, Math.max(at, 0))].find(
        undecided,
      );
    },
    decide(paper: TriageRow, to: Decision, reasonTag?: string) {
      const from = decisionOf(paper.readingState);
      if (from === to) return;
      setHistory((past) => [...past.slice(-49), { paper, from }]);
      decide.mutate({
        paperId: paper.paperId,
        to,
        triageTier: paper.tier,
        reasonTag,
        isExploration: paper.isExploration,
      });
      if (!reasonTag && to === "skipped") {
        setChipPrompt({
          paperId: paper.paperId,
          kind: "skip",
          triageTier: paper.tier,
          isExploration: paper.isExploration,
        });
      } else if (
        !reasonTag &&
        (to === "to_read" || to === "saved") &&
        paper.tier === "tier3"
      ) {
        setChipPrompt({
          paperId: paper.paperId,
          kind: "rescue",
          triageTier: "tier3",
          isExploration: paper.isExploration,
        });
      } else {
        setChipPrompt(null);
      }
    },
    canUndo: history.length > 0,
    /** Takes back the last decision; returns its paper, to show it again. */
    undo() {
      const last = history.at(-1);
      if (!last) return undefined;
      setHistory((past) => past.slice(0, -1));
      setChipPrompt(null);
      decide.mutate({
        paperId: last.paper.paperId,
        to: last.from,
        triageTier: last.paper.tier,
        isExploration: last.paper.isExploration,
      });
      return last.paper;
    },
    error: decide.error,
  };
}
export type Triage = ReturnType<typeof useTriage>;

/** The queue's place at the top of the day's list: what is in it, how far
 * the reader is, and the way in. */
export function TriageCard({
  triage,
  onTopics,
}: {
  triage: Triage;
  /** Papers on the reader's topics that day. */
  onTopics: number;
}) {
  const id = useId();
  const { rows, all, left } = triage;
  if (!all.length) return null;
  const count = (reason: TriageRow["reason"]) =>
    rows.filter((row) => row.reason === reason).length;
  const parts = [
    count("radar") && `${formatCount(count("radar"))} on your project radar`,
    count("pick") && `${formatCount(count("pick"))} picked by the brief`,
    count("code") && `${formatCount(count("code"))} more with public code`,
  ].filter(Boolean);
  const decided = rows.length - left;
  const minutes = Math.max(1, Math.round((left * secondsPerPaper) / 60));
  return (
    <section
      // Named apart from the "Papers" region it sits in.
      aria-label="Triage queue"
      className="flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-4"
    >
      <div className="flex flex-col gap-1">
        <h2 className="reader-section-title">
          {formatCount(rows.length)} of {countOf(onTopics, "paper")}{" "}
          {rows.length === 1 ? "is" : "are"} worth a decision
        </h2>
        <p className="text-[13px] text-muted-foreground">{parts.join(" · ")}</p>
      </div>
      <div className="flex flex-col gap-1.5">
        <progress
          id={`${id}-progress`}
          className="triage-progress"
          max={Math.max(rows.length, 1)}
          value={decided}
        />
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-muted-foreground">
          <label htmlFor={`${id}-progress`}>
            {left
              ? `${formatCount(decided)} decided · ${formatCount(left)} left · about ${minutes} min`
              : `All ${formatCount(rows.length)} decided`}
          </label>
          <Link
            to="/app/library?status=to_read"
            className="text-primary underline-offset-4 hover:underline"
          >
            Library · To read {formatCount(triage.toRead)}
          </Link>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {triage.active ? (
          <Button variant="outline" onClick={triage.exit}>
            Back to the full list
          </Button>
        ) : (
          <Button onClick={triage.start}>
            {left === 0
              ? "Review the queue"
              : decided
                ? "Continue triage"
                : "Start triage"}
          </Button>
        )}
        {triage.hasTiers &&
          triage.tier2Rows.length > 0 &&
          !triage.tier2Expanded && (
            <Button variant="outline" onClick={triage.expandTier2}>
              Expand Tier 2 (+{formatCount(triage.tier2Rows.length)})
            </Button>
          )}
        {triage.hasTiers && triage.tier3Rows.length > 0 && (
          <Button variant="ghost" size="sm" onClick={triage.toggleTier3}>
            {triage.tier3Expanded
              ? "Hide collapsed queue"
              : `Show collapsed queue (${countOf(triage.tier3Rows.length, "paper")})`}
          </Button>
        )}
        <div
          role="group"
          aria-label="Queue size"
          className="flex items-center gap-0.5 rounded-md bg-control p-0.5"
        >
          {(
            [
              ["picks", "Brief's picks only"],
              ["all", "Picks + code"],
            ] as const
          ).map(([value, label]) => (
            <Button
              key={value}
              type="button"
              variant="ghost"
              size="sm"
              aria-pressed={triage.size === value}
              className="text-subtle aria-pressed:bg-card aria-pressed:text-foreground aria-pressed:shadow-xs"
              onClick={() => triage.setSize(value)}
            >
              {label}
            </Button>
          ))}
        </div>
      </div>
      {triage.hasTiers &&
        triage.tier3Expanded &&
        triage.tier3Rows.length > 0 && (
          <ul
            aria-label="Collapsed Tier 3 queue"
            className="flex flex-col gap-2 border-t pt-3"
          >
            {triage.tier3Rows.map((row) => (
              <li
                key={row.paperId}
                className="flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate font-serif text-sm text-foreground">
                    <MathText text={row.title} />
                  </p>
                  {row.rationale && (
                    <p className="text-muted-foreground">{row.rationale}</p>
                  )}
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    onClick={() => triage.decide(row, "to_read")}
                  >
                    To read
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => triage.decide(row, "saved")}
                  >
                    Save
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      {triage.chipPrompt?.kind === "rescue" && (
        <ReasonChipBar
          prompt={triage.chipPrompt}
          onTag={triage.tagReason}
          onDismiss={triage.dismissChip}
        />
      )}
    </section>
  );
}

const decisions: {
  to: Exclude<Decision, "none">;
  label: string;
  key: string;
  icon: LucideIcon;
}[] = [
  { to: "skipped", label: "Skip", key: "x", icon: EyeOff },
  { to: "to_read", label: "To read", key: "l", icon: Clock },
  { to: "saved", label: "Save", key: "s", icon: BookmarkPlus },
];
/** The keys of the decision bar, for the page's key handler. */
export const triageKeys = Object.fromEntries(
  decisions.map(({ key, to }) => [key, to]),
) as Record<string, Exclude<Decision, "none">>;

export function ReasonChipBar({
  prompt,
  onTag,
  onDismiss,
}: {
  prompt: ChipPrompt;
  onTag: (tag: string) => void;
  onDismiss: () => void;
}) {
  const chips = prompt.kind === "skip" ? skipReasonChips : rescueReasonChips;
  return (
    <div
      role="region"
      aria-label="Optional decision reason"
      className="flex flex-wrap items-center gap-1.5 rounded-md border bg-control/60 px-2.5 py-1.5 text-xs"
    >
      <span className="text-muted-foreground">
        {prompt.kind === "skip"
          ? "Why skip? (optional):"
          : "Why rescue? (optional):"}
      </span>
      {chips.map((chip) => (
        <Button
          key={chip.tag}
          type="button"
          size="sm"
          variant="ghost"
          className="h-6 px-2 text-xs"
          onClick={() => onTag(chip.tag)}
        >
          {chip.label}
        </Button>
      ))}
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="ml-auto h-6 px-1.5 text-xs text-muted-foreground"
        onClick={onDismiss}
      >
        Dismiss
      </Button>
    </div>
  );
}

/** The decision on the open paper, above it in the reader. Each choice
 * moves on to the next paper still to decide. */
export function TriageBar({
  paper,
  position,
  total,
  tiered,
  onDecide,
  onUndo,
  chipPrompt,
  onTagReason,
  onDismissChip,
}: {
  paper: TriageRow;
  position: number;
  total: number;
  tiered?: boolean;
  onDecide: (to: Exclude<Decision, "none">) => void;
  onUndo?: () => void;
  chipPrompt?: ChipPrompt | null;
  onTagReason?: (tag: string) => void;
  onDismissChip?: () => void;
}) {
  const decision = decisionOf(paper.readingState);
  const labelPrefix = tiered && paper.tier ? tierLabels[paper.tier] : "Triage";
  return (
    <div className="triage-bar mb-4 flex flex-col gap-2 border-b pb-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="flex flex-wrap items-center gap-2 text-[13px] text-muted-foreground">
          <span>
            {labelPrefix} · {formatCount(position)} of {formatCount(total)}
          </span>
          <Badge variant={paper.reason === "radar" ? "radar" : "secondary"}>
            {reasonLabels[paper.reason]}
          </Badge>
          {paper.isExploration && <Badge variant="outline">Explore</Badge>}
        </p>
        <div
          role="toolbar"
          aria-label="Triage decision"
          className="ml-auto flex flex-wrap items-center gap-1.5"
        >
          {decisions.map(({ to, label, key, icon: Icon }) => (
            <Button
              key={to}
              type="button"
              variant={to === "skipped" ? "outline" : "secondary"}
              aria-pressed={decision === to}
              aria-keyshortcuts={key}
              className="aria-pressed:bg-foreground aria-pressed:text-background"
              onClick={() => onDecide(to)}
            >
              <Icon data-icon="inline-start" aria-hidden="true" />
              {label}
              <kbd aria-hidden="true" className="triage-key">
                {key.toUpperCase()}
              </kbd>
            </Button>
          ))}
          <Button
            type="button"
            variant="ghost"
            aria-keyshortcuts="u"
            // aria-disabled keeps focus on the button when the history empties.
            aria-disabled={!onUndo}
            className="aria-disabled:opacity-45"
            onClick={() => onUndo?.()}
          >
            <Undo2 data-icon="inline-start" aria-hidden="true" />
            Undo
            <kbd aria-hidden="true" className="triage-key">
              U
            </kbd>
          </Button>
        </div>
      </div>
      {paper.rationale && (
        <p className="text-xs text-muted-foreground">{paper.rationale}</p>
      )}
      {chipPrompt && onTagReason && onDismissChip && (
        <ReasonChipBar
          prompt={chipPrompt}
          onTag={onTagReason}
          onDismiss={onDismissChip}
        />
      )}
    </div>
  );
}

/** The reader column in triage with no paper open: how far the queue is,
 * and what the decisions so far add up to. */
export function TriageSummary({
  triage,
  onOpen,
}: {
  triage: Triage;
  onOpen: (paper: TriageRow) => void;
}) {
  const { rows, left } = triage;
  const group = (decision: Decision) =>
    rows.filter((row) => decisionOf(row.readingState) === decision);
  const lists = [
    ["To read", group("to_read")],
    ["Saved", group("saved")],
  ] as const;
  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-col gap-1.5">
        <h2 className="font-serif text-xl font-semibold">
          {left
            ? `${countOf(left, "paper")} left in the queue`
            : "Queue cleared"}
        </h2>
        <p role="status" className="text-sm text-subtle">
          {left
            ? "Carry on where you stopped, or open any paper in the list."
            : `You decided on all ${countOf(rows.length, "paper")}: ${formatCount(group("to_read").length)} to read, ${formatCount(group("saved").length)} saved, ${formatCount(group("skipped").length)} skipped.`}
        </p>
        <div className="mt-1 flex flex-wrap gap-2">
          {left > 0 && <Button onClick={triage.start}>Continue triage</Button>}
          {triage.hasTiers &&
            triage.tier2Rows.length > 0 &&
            !triage.tier2Expanded && (
              <Button variant="outline" onClick={triage.expandTier2}>
                Expand Tier 2 (+{formatCount(triage.tier2Rows.length)})
              </Button>
            )}
          <Button asChild variant={left ? "outline" : "default"}>
            <Link to="/app/library?status=to_read">Open To read</Link>
          </Button>
          <Button variant="outline" onClick={triage.exit}>
            Back to the full list
          </Button>
        </div>
        {triage.chipPrompt && (
          <ReasonChipBar
            prompt={triage.chipPrompt}
            onTag={triage.tagReason}
            onDismiss={triage.dismissChip}
          />
        )}
      </div>
      {lists.map(([title, papers]) =>
        papers.length ? (
          <section key={title} className="flex flex-col gap-1.5">
            <h3 className="text-xs font-semibold text-subtle">
              {title} · {formatCount(papers.length)}
            </h3>
            <ul className="flex flex-col">
              {papers.map((paper) => (
                <li key={paper.paperId}>
                  <button
                    type="button"
                    className="w-full rounded-sm px-2 py-1.5 text-left font-serif text-[15px] leading-snug hover:bg-control"
                    onClick={() => onOpen(paper)}
                  >
                    <MathText text={paper.title} />
                  </button>
                </li>
              ))}
            </ul>
          </section>
        ) : null,
      )}
    </div>
  );
}
