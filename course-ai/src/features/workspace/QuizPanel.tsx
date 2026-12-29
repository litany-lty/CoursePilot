import { useEffect, useMemo, useState } from "react";
import { queries } from "@/lib/queries";
import { qk } from "@/lib/queryKeys";
import { useTranslation } from "react-i18next";
import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Brain, Check, CheckCircle2, CircleHelp, RotateCcw, XCircle } from "lucide-react";
import { ipc } from "@/lib/ipc";
import { formatMs } from "@/lib/time";
import { usePlayer } from "@/stores/player";
import type { QuizQuestion } from "@/lib/types";
import { PanelEmptyState } from "@/ui/empty-state";
import { ErrorNote } from "@/ui/ErrorNote";
import { Skeleton } from "@/ui/skeleton";
import { Button } from "@/ui/button";
import { MathText } from "@/ui/MathText";
import { PanelActions, GenerateEmptyAction } from "./PanelActions";
import { useStaleArtifacts } from "@/lib/useStaleArtifacts";
import { useAiGeneration } from "@/lib/useAiGeneration";

function answerText(answer: QuizQuestion["answer"], t: (key: string) => string): string {
  if (Array.isArray(answer)) return answer.join("、");
  if (typeof answer === "boolean") return answer ? t("quiz.correct") : t("quiz.incorrect");
  return answer;
}

/**
 * 把库里存的一条题目收敛成能安全渲染的形状；不合格返回 null。
 *
 * 后端现在逐题校验了，但**已经存在库里的**题库是在那之前生成的，里面可能有
 * `{}`、`stem: null`、options 写成字符串这些东西。渲染时 `options.map` 撞上字符串
 * 就是 TypeError，整个面板白屏——一道坏题不该毁掉整套题。
 */
function sanitizeQuestion(raw: unknown): QuizQuestion | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, unknown>;
  const stem = typeof item.stem === "string" ? item.stem.trim() : "";
  if (!stem) return null;

  const answer = item.answer;
  const answerOk =
    typeof answer === "string" ||
    typeof answer === "boolean" ||
    (Array.isArray(answer) && answer.every((one) => typeof one === "string"));
  if (!answerOk) return null;

  // 没有 options 是正常的（判断题就没有）；有但不是字符串数组，说明这道题本身坏了：
  // 渲染出来是一道选不了的选择题，不如不显示。
  const hasOptions = item.options !== undefined && item.options !== null;
  const optionsOk =
    Array.isArray(item.options) && item.options.every((one) => typeof one === "string");
  if (hasOptions && !optionsOk) return null;
  const options = optionsOk ? (item.options as string[]) : undefined;

  return {
    type: item.type === "multi" || item.type === "judge" ? item.type : "single",
    stem,
    options,
    answer: answer as QuizQuestion["answer"],
    explanation: typeof item.explanation === "string" ? item.explanation : undefined,
    ref_ms: typeof item.ref_ms === "number" && item.ref_ms >= 0 ? item.ref_ms : undefined,
  };
}

/** 自评结果：对 / 错 / 跳过（可改判）。 */
type SelfRating = "correct" | "wrong" | "skip";

function matchesOptionAnswer(target: string, optText: string, optLetter: string): boolean {
  const normTarget = target.trim();
  const normOpt = optText.trim();
  if (!normTarget) return false;
  return (
    normTarget === normOpt ||
    normTarget.toUpperCase() === optLetter ||
    normTarget.startsWith(`${optLetter}.`) ||
    normTarget.startsWith(`${optLetter}、`) ||
    normOpt.startsWith(`${normTarget}.`) ||
    normOpt.startsWith(`${normTarget}、`)
  );
}

function isCorrectOption(q: QuizQuestion, opt: string, optIndex: number): boolean {
  const letter = String.fromCharCode(65 + optIndex);
  if (typeof q.answer === "string") {
    return matchesOptionAnswer(q.answer, opt, letter);
  }
  if (Array.isArray(q.answer)) {
    return q.answer.some((ans) => matchesOptionAnswer(ans, opt, letter));
  }
  return false;
}

interface QuizSessionCache {
  raw: string;
  revealed: Record<number, boolean>;
  ratings: Record<number, SelfRating>;
  selectedByQuestion: Record<number, number[]>;
}

const quizSessionByClient = new WeakMap<QueryClient, Map<string, QuizSessionCache>>();

function getQuizSessionMap(client: QueryClient): Map<string, QuizSessionCache> {
  let map = quizSessionByClient.get(client);
  if (!map) {
    map = new Map();
    quizSessionByClient.set(client, map);
  }
  return map;
}

export function QuizPanel({ videoId }: { videoId: string }) {
  const { t } = useTranslation();
  const requestSeek = usePlayer((s) => s.requestSeek);
  const queryClient = useQueryClient();
  const {
    data: raw,
    isLoading,
    isError,
    error,
    refetch,
  } = useQuery(queries.quiz(videoId));
  const cachedSession =
    typeof raw === "string" ? getQuizSessionMap(queryClient).get(videoId) : undefined;
  const validCache = cachedSession && cachedSession.raw === raw ? cachedSession : undefined;

  const [revealedState, setRevealedState] = useState<{
    videoId: string;
    raw: string | null | undefined;
    values: Record<number, boolean>;
  }>(() => ({
    videoId,
    raw,
    values: validCache?.revealed ?? {},
  }));
  // 题库版本一变，本次 render 就使用空状态（若同版本有会话缓存则恢复）。
  const revealed =
    revealedState.videoId === videoId && revealedState.raw === raw
      ? revealedState.values
      : (validCache?.revealed ?? {});
  // 每题自评（也随题库版本重置）。correct 数累积成小结。
  const [ratingsState, setRatingsState] = useState<{
    videoId: string;
    raw: string | null | undefined;
    values: Record<number, SelfRating>;
  }>(() => ({
    videoId,
    raw,
    values: validCache?.ratings ?? {},
  }));
  const ratings =
    ratingsState.videoId === videoId && ratingsState.raw === raw
      ? ratingsState.values
      : (validCache?.ratings ?? {});
  // 交互式选项选择状态（随题库版本重置）。
  const [selectedState, setSelectedState] = useState<{
    videoId: string;
    raw: string | null | undefined;
    values: Record<number, number[]>;
  }>(() => ({
    videoId,
    raw,
    values: validCache?.selectedByQuestion ?? {},
  }));
  const selectedByQuestion =
    selectedState.videoId === videoId && selectedState.raw === raw
      ? selectedState.values
      : (validCache?.selectedByQuestion ?? {});

  useEffect(() => {
    if (typeof raw !== "string") return;
    getQuizSessionMap(queryClient).set(videoId, {
      raw,
      revealed,
      ratings,
      selectedByQuestion,
    });
  }, [queryClient, videoId, raw, revealed, ratings, selectedByQuestion]);

  // 把这套题加入每日间隔重复复习。
  const addToReview = useMutation({
    mutationFn: () => ipc.srs.generate(videoId),
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: qk.srs.countDue() }),
  });

  const stale = useStaleArtifacts(videoId);
  const generate = useAiGeneration(videoId, "quiz");

  const questions = useMemo<QuizQuestion[]>(() => {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      // 校验前生成的旧题库可能不是数组（如 {"questions":[...]}），非数组直接当空，避免渲染时崩溃。
      if (!Array.isArray(parsed)) return [];
      // 逐题过筛：坏题丢掉、好题照常显示（见 sanitizeQuestion）。
      return parsed
        .map(sanitizeQuestion)
        .filter((one): one is QuizQuestion => one !== null);
    } catch {
      return [];
    }
  }, [raw]);

  const wrongQuestions = useMemo(
    () => questions.filter((_q, i) => ratings[i] === "wrong"),
    [questions, ratings],
  );

  // 仅将答错的题目定向加入间隔复习。
  const addWrongToReview = useMutation({
    mutationFn: async () => {
      if (typeof ipc.srs.addCard === "function" && wrongQuestions.length > 0) {
        await Promise.all(
          wrongQuestions.map((q) => {
            const ans = answerText(q.answer, t);
            const back = q.explanation?.trim() ? `${ans}\n${q.explanation.trim()}` : ans;
            return ipc.srs.addCard(videoId, "quiz", q.stem, back, q.ref_ms ?? null);
          }),
        );
        return wrongQuestions.length;
      }
      return ipc.srs.generate(videoId);
    },
    onSuccess: () =>
      queryClient.invalidateQueries({ queryKey: qk.srs.countDue() }),
  });

  // 小结：全部自评过后出现「答对 x/y」。重置自评可重来。
  const ratedCount = Object.keys(ratings).length;
  const correctCount = questions.reduce(
    (sum, _q, i) => (ratings[i] === "correct" ? sum + 1 : sum),
    0,
  );
  const allRated = questions.length > 0 && ratedCount === questions.length;

  function rate(index: number, value: SelfRating) {
    setRatingsState((current) => ({
      videoId,
      raw,
      values: {
        ...(current.videoId === videoId && current.raw === raw ? current.values : ratings),
        [index]: value,
      },
    }));
  }

  function revealQuestion(index: number, nextRevealed: boolean) {
    setRevealedState((current) => {
      const values =
        current.videoId === videoId && current.raw === raw
          ? current.values
          : revealed;
      return {
        videoId,
        raw,
        values: { ...values, [index]: nextRevealed },
      };
    });
  }

  function selectOption(qIndex: number, optIndex: number, q: QuizQuestion) {
    if (q.type === "multi") {
      setSelectedState((current) => {
        const values =
          current.videoId === videoId && current.raw === raw ? current.values : selectedByQuestion;
        const prev = values[qIndex] ?? [];
        const next = prev.includes(optIndex)
          ? prev.filter((item) => item !== optIndex)
          : [...prev, optIndex];
        return {
          videoId,
          raw,
          values: { ...values, [qIndex]: next },
        };
      });
      return;
    }

    // 单选题：点选选项即揭晓答案并自动判分（对标 YouLearn / RemNote 主动回忆流）。
    setSelectedState((current) => {
      const values =
        current.videoId === videoId && current.raw === raw ? current.values : selectedByQuestion;
      return {
        videoId,
        raw,
        values: { ...values, [qIndex]: [optIndex] },
      };
    });
    const opt = q.options?.[optIndex] ?? "";
    const correct = isCorrectOption(q, opt, optIndex);
    revealQuestion(qIndex, true);
    rate(qIndex, correct ? "correct" : "wrong");
  }

  function submitMultiChoice(qIndex: number, q: QuizQuestion) {
    const chosen = selectedByQuestion[qIndex] ?? [];
    const options = q.options ?? [];
    const correctIndices = options
      .map((opt, idx) => (isCorrectOption(q, opt, idx) ? idx : -1))
      .filter((idx) => idx >= 0);
    const isAllCorrect =
      chosen.length > 0 &&
      chosen.length === correctIndices.length &&
      chosen.every((idx) => correctIndices.includes(idx));
    revealQuestion(qIndex, true);
    rate(qIndex, isAllCorrect ? "correct" : "wrong");
  }

  function clearRatings() {
    if (typeof raw === "string") {
      getQuizSessionMap(queryClient).set(videoId, {
        raw,
        revealed: {},
        ratings: {},
        selectedByQuestion: {},
      });
    }
    setRatingsState({ videoId, raw, values: {} });
    setSelectedState({ videoId, raw, values: {} });
    setRevealedState({ videoId, raw, values: {} });
  }

  // 加载中和空题库原先共用外壳：右下角「生成」按钮在最需要的空状态下也存在。
  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        aria-label={t("quiz.scrollArea")}
        className="min-h-0 flex-1 space-y-4 overflow-y-auto p-4 pb-12"
      >
        {!isError && generate.isError && (
          <ErrorNote error={generate.error} onRetry={generate.start} />
        )}
        {isLoading ? (
          <div className="space-y-4" role="status" aria-label={t("quiz.loading")}>
            {Array.from({ length: 3 }).map((_, i) => (
              <Skeleton key={i} className="h-24 w-full" />
            ))}
          </div>
        ) : isError ? (
          <ErrorNote error={error} onRetry={() => void refetch()} />
        ) : questions.length === 0 ? (
          <PanelEmptyState
            icon={<CircleHelp className="h-7 w-7" />}
            title={t("quiz.emptyTitle")}
            description={t("quiz.emptyDescription")}
            action={<GenerateEmptyAction onGenerate={generate.start} generating={generate.isPending} />}
          />
        ) : (
          <>
            {addToReview.isError && (
              <ErrorNote
                error={addToReview.error}
                onRetry={() => addToReview.mutate()}
              />
            )}
            {/* 进度：第 x/y 题 + 已自评进度条；全部自评后出小结。 */}
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-[var(--text-muted)]">
                    {t("quiz.progress", {
                      current: Math.min(ratedCount + 1, questions.length),
                      total: questions.length,
                    })}
                  </span>
                  <span className="tabular-nums text-[var(--text-faint)]">
                    {t("quiz.ratedCount", { count: ratedCount, total: questions.length })}
                  </span>
                </div>
                <div className="mt-1.5 h-1 overflow-hidden rounded-full bg-[var(--surface-card-hover)]">
                  <div
                    className="ca-fill-grad h-full rounded-full transition-[width] duration-300 ease-out"
                    style={{ width: `${(ratedCount / questions.length) * 100}%` }}
                  />
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => addToReview.mutate()}
                disabled={addToReview.isPending}
                className="ca-touch-44 flex-none gap-1.5"
              >
                {addToReview.isSuccess ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                    {t("quiz.addedToReview")}
                  </>
                ) : (
                  <>
                    <Brain className="h-3.5 w-3.5" />
                    {addToReview.isPending ? t("quiz.addingToReview") : t("quiz.addToReview")}
                  </>
                )}
              </Button>
              <PanelActions
                inline
                onRegenerate={generate.start}
                regenerating={generate.isPending}
                hasContent={questions.length > 0}
                stale={stale.has("quiz")}
              />
            </div>

            {allRated && (
              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-card)] p-3">
                <div className="flex items-center gap-2 text-sm font-semibold text-[var(--text-strong)]">
                  <CheckCircle2 className="h-4 w-4 text-[var(--status-ok)]" />
                  {t("quiz.summaryTitle")}
                </div>
                <p className="mt-1 text-sm text-[var(--text-normal)]">
                  {t("quiz.summaryDetail", { correct: correctCount, total: questions.length })}
                </p>
                {correctCount < questions.length && (
                  <div className="mt-2 flex flex-wrap items-center gap-3">
                    {wrongQuestions.length > 0 && (
                      <button
                        type="button"
                        onClick={() => addWrongToReview.mutate()}
                        disabled={addWrongToReview.isPending}
                        className="ca-touch-44 inline-flex items-center gap-1 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5 py-1 text-xs font-medium text-[var(--text-strong)] transition hover:bg-[var(--surface-card-hover)]"
                      >
                        {addWrongToReview.isSuccess ? (
                          <>
                            <Check className="h-3.5 w-3.5 text-[var(--status-ok)]" />
                            {t("quiz.addedWrongToReview", { defaultValue: "错题已加入复习" })}
                          </>
                        ) : (
                          <>
                            <Brain className="h-3.5 w-3.5 text-primary" />
                            {t("quiz.addWrongToReview", {
                              count: wrongQuestions.length,
                              defaultValue: `仅将错题加入复习 (${wrongQuestions.length})`,
                            })}
                          </>
                        )}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={clearRatings}
                      className="ca-touch-44 inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {t("quiz.retrySelfReview")}
                    </button>
                  </div>
                )}
              </div>
            )}

            {questions.map((q, i) => {
              const rating = ratings[i];
              const selectedIdxs = selectedByQuestion[i] ?? [];
              const isRevealed = Boolean(revealed[i]);
              return (
                <div
                  key={i}
                  className={`rounded-lg border p-3 ${
                    rating === "wrong"
                      ? "border-[var(--status-err)]/50 bg-[var(--status-err-bg)]/40"
                      : rating === "correct"
                        ? "border-[var(--status-ok)]/50 bg-[var(--status-ok-bg)]/40"
                        : "border-[var(--border-subtle)]"
                  }`}
                >
                  <div className="mb-2 text-sm">
                    <span className="mr-1 text-[var(--text-faint)]">{i + 1}.</span>
                    <MathText text={q.stem} />
                  </div>
                  {q.options && (
                    <ul className="mb-2 space-y-1.5 text-sm text-[var(--text-normal)]">
                      {q.options.map((opt, j) => {
                        const isSelected = selectedIdxs.includes(j);
                        const optionCorrect = isCorrectOption(q, opt, j);
                        let optionStyle =
                          "border-[var(--border-subtle)] bg-transparent text-[var(--text-normal)] hover:bg-[var(--surface-card-hover)]";
                        if (isRevealed && selectedIdxs.length > 0) {
                          if (optionCorrect) {
                            optionStyle =
                              "border-[var(--status-ok)]/60 bg-[var(--status-ok)]/15 text-[var(--status-ok)] font-medium";
                          } else if (isSelected) {
                            optionStyle =
                              "border-[var(--status-err)]/60 bg-[var(--status-err)]/15 text-[var(--status-err)]";
                          }
                        } else if (isSelected) {
                          optionStyle =
                            "border-primary/60 bg-[var(--accent-weak)] text-[var(--accent-text)] font-medium";
                        }
                        return (
                          <li key={j}>
                            <button
                              type="button"
                              aria-pressed={isSelected}
                              onClick={() => selectOption(i, j, q)}
                              className={`ca-touch-44 flex w-full items-start gap-2 rounded-md border px-2.5 py-1.5 text-left transition-colors ${optionStyle}`}
                            >
                              <span className="flex-none font-medium">
                                {String.fromCharCode(65 + j)}.
                              </span>
                              <span className="min-w-0 flex-1">
                                <MathText text={opt} />
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                    {q.type === "multi" && selectedIdxs.length > 0 && !isRevealed && (
                      <button
                        type="button"
                        onClick={() => submitMultiChoice(i, q)}
                        className="ca-touch-44 inline-flex items-center rounded-md bg-primary px-2.5 py-1 text-xs font-medium text-white transition hover:opacity-90"
                      >
                        {t("quiz.submitAnswer", { defaultValue: "确认答案" })}
                      </button>
                    )}
                    <button
                      className="ca-touch-44 inline-flex items-center text-xs text-primary hover:underline"
                      onClick={() => revealQuestion(i, !isRevealed)}
                    >
                      {isRevealed ? t("quiz.hideAnswer") : t("quiz.showAnswer")}
                    </button>
                    {/* 自评：对/错/跳过。未作答/未揭晓答案前退居次要视觉层级，揭晓或已评后完整显影。 */}
                    <span
                      className={`ml-auto flex items-center gap-1 transition-opacity ${
                        isRevealed || rating != null ? "opacity-100" : "opacity-55 hover:opacity-100"
                      }`}
                    >
                      {(
                        [
                          ["correct", t("quiz.selfCorrect"), CheckCircle2],
                          ["wrong", t("quiz.selfWrong"), XCircle],
                          ["skip", t("quiz.selfSkip"), CircleHelp],
                        ] as const
                      ).map(([value, label, Icon]) => (
                        <button
                          key={value}
                          type="button"
                          aria-pressed={rating === value}
                          onClick={() => rate(i, value)}
                          className={`ca-touch-44 inline-flex items-center gap-1 rounded-md border px-2 py-1 text-xs font-medium transition-colors ${
                            rating === value
                              ? value === "correct"
                                ? "border-[var(--status-ok)]/60 bg-[var(--status-ok)]/15 text-[var(--status-ok)]"
                                : value === "wrong"
                                  ? "border-[var(--status-err)]/60 bg-[var(--status-err)]/15 text-[var(--status-err)]"
                                  : "border-[var(--border-strong)] bg-[var(--surface-card-hover)] text-[var(--text-normal)]"
                              : "border-[var(--border-subtle)] text-[var(--text-muted)] hover:bg-[var(--surface-card-hover)] hover:text-[var(--text-normal)]"
                          }`}
                        >
                          <Icon className="h-3.5 w-3.5" />
                          {label}
                        </button>
                      ))}
                    </span>
                  </div>
                  {isRevealed && (
                    <div className="mt-2 space-y-1 text-sm">
                      {/* 答案色走主题 token：深浅主题对比都达标，不硬编码 tailwind 绿。 */}
                      <div className="text-[var(--status-ok)]">
                        {t("quiz.answerLabel")}<MathText text={answerText(q.answer, t)} />
                      </div>
                      {q.explanation && (
                        <div className="text-[var(--text-muted)]">
                          <MathText text={q.explanation} />
                        </div>
                      )}
                      {/* 答错后给回看入口：直接跳去这句讲的地方。 */}
                      {typeof q.ref_ms === "number" && (
                        <button
                          className="ca-touch-44 inline-flex items-center text-xs text-primary"
                          onClick={() => requestSeek(q.ref_ms!)}
                        >
                          {t("quiz.jumpTo", { time: formatMs(q.ref_ms) })}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>
      {!isError && questions.length === 0 && (
        <PanelActions
          onRegenerate={generate.start}
          regenerating={generate.isPending}
          hasContent={false}
          stale={stale.has("quiz")}
        />
      )}
    </div>
  );
}
