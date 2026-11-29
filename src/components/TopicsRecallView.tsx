import React, { useEffect, useMemo, useState } from 'react';
import {
  MapPin,
  Cpu,
  ListChecks,
  Tag,
  GitBranch,
  Search,
  Eye,
  EyeOff,
  Sparkles,
  Loader2,
  BookOpen,
} from 'lucide-react';
import type { TopicRecallItem } from '../types/study';

interface TopicsRecallViewProps {
  topics: TopicRecallItem[];
  isGenerating?: boolean;
  onGenerateTopics?: () => void;
}

export const TopicsRecallView: React.FC<TopicsRecallViewProps> = ({
  topics,
  isGenerating = false,
  onGenerateTopics,
}) => {
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(topics[0]?.id ?? null);
  const [recallMode, setRecallMode] = useState(false);
  const [revealedIds, setRevealedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (topics.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !topics.some((t) => t.id === selectedId)) {
      setSelectedId(topics[0].id);
    }
  }, [topics, selectedId]);

  const filteredTopics = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return topics;
    return topics.filter(
      (t) =>
        t.topic.toLowerCase().includes(q) ||
        t.locationOrContext.toLowerCase().includes(q) ||
        t.keywords.some((k) => k.toLowerCase().includes(q)) ||
        t.relatedKeywords.some((k) => k.toLowerCase().includes(q))
    );
  }, [topics, searchQuery]);

  const activeTopic = useMemo(
    () =>
      filteredTopics.find((t) => t.id === selectedId) ??
      filteredTopics[0] ??
      topics[0] ??
      null,
    [filteredTopics, selectedId, topics]
  );

  const isDetailsHidden =
    Boolean(activeTopic) && recallMode && !revealedIds[activeTopic!.id];

  const handleToggleReveal = () => {
    if (!activeTopic) return;
    setRevealedIds((prev) => ({
      ...prev,
      [activeTopic.id]: !prev[activeTopic.id],
    }));
  };

  const handleKeywordClick = (kw: string) => {
    const match = topics.find(
      (t) =>
        t.id !== activeTopic?.id &&
        t.topic.toLowerCase().includes(kw.toLowerCase())
    );
    if (match) {
      setSelectedId(match.id);
      return;
    }
    setSearchQuery(kw);
  };

  if (topics.length === 0) {
    return (
      <div className="mx-auto max-w-3xl rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-xs dark:border-slate-800 dark:bg-[#111827]">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-sky-100 text-sky-600 dark:bg-sky-950/70 dark:text-sky-400">
          <BookOpen className="h-6 w-6" />
        </div>
        <h3 className="mt-4 font-display text-lg font-bold text-slate-900 dark:text-slate-100">
          No Topic Recall Sheets Yet
        </h3>
        <p className="mx-auto mt-1.5 max-w-md text-sm text-slate-600 dark:text-slate-400">
          Click any topic to revise where it is located, key facts, how it works, recall keywords, and related concepts.
        </p>
        {onGenerateTopics && (
          <button
            type="button"
            disabled={isGenerating}
            onClick={onGenerateTopics}
            className="mt-5 inline-flex items-center gap-2 rounded-xl bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-sky-700 disabled:opacity-50 dark:bg-sky-500 dark:text-slate-950 dark:hover:bg-sky-400"
          >
            {isGenerating ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" />
                <span>Building Topic Sheets...</span>
              </>
            ) : (
              <>
                <Sparkles className="h-4 w-4" />
                <span>Generate Topic Recall Sheets</span>
              </>
            )}
          </button>
        )}
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-5xl">
      {/* Top Controls */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div className="relative min-w-[220px] flex-1 sm:max-w-xs">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter topics or keywords..."
            className="w-full rounded-xl border border-slate-200 bg-white py-2 pl-9 pr-3 text-xs text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
          />
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setRecallMode((prev) => !prev);
              setRevealedIds({});
            }}
            className={`inline-flex items-center gap-1.5 rounded-xl border px-3.5 py-2 text-xs font-semibold transition-colors ${
              recallMode
                ? 'border-amber-400 bg-amber-50 text-amber-900 dark:border-amber-700 dark:bg-amber-950/60 dark:text-amber-300'
                : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800'
            }`}
          >
            {recallMode ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            <span>{recallMode ? 'Active Recall: ON' : 'Active Recall Mode'}</span>
          </button>

          {onGenerateTopics && (
            <button
              type="button"
              disabled={isGenerating}
              onClick={onGenerateTopics}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 bg-white px-3.5 py-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-200 dark:hover:bg-slate-800"
            >
              {isGenerating ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              )}
              <span>Refresh Topics</span>
            </button>
          )}
        </div>
      </div>

      {/* Master-Detail Layout */}
      <div className="grid gap-5 lg:grid-cols-[290px_1fr]">
        {/* Topic Selector List */}
        <div className="max-h-[560px] overflow-y-auto rounded-2xl border border-slate-200 bg-white p-2 dark:border-slate-800 dark:bg-[#111827]">
          {filteredTopics.length === 0 ? (
            <p className="p-4 text-center text-xs text-slate-500 dark:text-slate-400">
              No topics match "{searchQuery}".
            </p>
          ) : (
            <ul className="space-y-1">
              {filteredTopics.map((item) => {
                const isSelected = activeTopic?.id === item.id;
                return (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => setSelectedId(item.id)}
                      className={`w-full rounded-xl px-3 py-2.5 text-left transition-colors ${
                        isSelected
                          ? 'bg-sky-50 text-sky-900 ring-1 ring-sky-200 dark:bg-sky-950/60 dark:text-sky-200 dark:ring-sky-800'
                          : 'text-slate-700 hover:bg-slate-50 dark:text-slate-300 dark:hover:bg-slate-800/60'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-xs font-semibold leading-snug">
                          {item.topic}
                        </span>
                        {item.pageNumber && (
                          <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                            {item.pageNumber}
                          </span>
                        )}
                      </div>
                      {item.keywords.length > 0 && (
                        <p className="mt-1 truncate text-[11px] text-slate-500 dark:text-slate-400">
                          {item.keywords.slice(0, 3).join(' · ')}
                        </p>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Selected Topic Recall Sheet */}
        {activeTopic && (
          <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-[#111827] sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-100 pb-4 dark:border-slate-800">
              <div>
                <h2 className="font-display text-xl font-bold text-slate-900 dark:text-slate-100">
                  {activeTopic.topic}
                </h2>
                {activeTopic.pageNumber && (
                  <span className="mt-1 inline-block rounded-full bg-slate-100 px-2.5 py-0.5 font-mono text-[11px] text-slate-600 dark:bg-slate-800 dark:text-slate-400">
                    {activeTopic.pageNumber}
                  </span>
                )}
              </div>

              {recallMode && (
                <button
                  type="button"
                  onClick={handleToggleReveal}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-sky-700 dark:bg-sky-500 dark:text-slate-950"
                >
                  {isDetailsHidden ? (
                    <>
                      <Eye className="h-3.5 w-3.5" />
                      <span>Reveal Recall Sheet</span>
                    </>
                  ) : (
                    <>
                      <EyeOff className="h-3.5 w-3.5" />
                      <span>Hide Again</span>
                    </>
                  )}
                </button>
              )}
            </div>

            <div className="mt-5 space-y-5">
              {/* Keywords (always visible as recall cues!) */}
              {activeTopic.keywords.length > 0 && (
                <div>
                  <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                    <Tag className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                    <span>Recall Keywords</span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {activeTopic.keywords.map((kw, idx) => (
                      <span
                        key={`${kw}_${idx}`}
                        className="rounded-lg border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs font-medium text-sky-800 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300"
                      >
                        {kw}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* Recall Details (blurred in Active Recall Mode until revealed) */}
              <div
                className={`space-y-5 transition-all duration-200 ${
                  isDetailsHidden ? 'select-none blur-md opacity-40 pointer-events-none' : ''
                }`}
              >
                {/* Where it is / Context */}
                {activeTopic.locationOrContext && (
                  <div className="rounded-xl border border-slate-200/80 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-900/50">
                    <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                      <MapPin className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                      <span>Where It Is / Context</span>
                    </div>
                    <p className="text-sm leading-relaxed text-slate-800 dark:text-slate-200">
                      {activeTopic.locationOrContext}
                    </p>
                  </div>
                )}

                {/* Key Facts */}
                {activeTopic.keyFacts.length > 0 && (
                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                      <ListChecks className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                      <span>Key Facts</span>
                    </div>
                    <ul className="space-y-1.5">
                      {activeTopic.keyFacts.map((fact, idx) => (
                        <li
                          key={idx}
                          className="flex items-start gap-2.5 rounded-lg border border-slate-100 bg-slate-50/40 px-3 py-2 text-sm text-slate-800 dark:border-slate-800/80 dark:bg-slate-900/40 dark:text-slate-200"
                        >
                          <span className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-sky-500" />
                          <span>{fact}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {/* How it works / Mechanism */}
                {activeTopic.mechanismOrFunction && (
                  <div className="rounded-xl border border-slate-200/80 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-900/50">
                    <div className="mb-1.5 flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                      <Cpu className="h-3.5 w-3.5 text-violet-600 dark:text-violet-400" />
                      <span>How It Works / Mechanism</span>
                    </div>
                    <p className="text-sm leading-relaxed text-slate-800 dark:text-slate-200">
                      {activeTopic.mechanismOrFunction}
                    </p>
                  </div>
                )}

                {/* Related Keywords */}
                {activeTopic.relatedKeywords.length > 0 && (
                  <div>
                    <div className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
                      <GitBranch className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />
                      <span>Related Keywords</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {activeTopic.relatedKeywords.map((kw, idx) => (
                        <button
                          key={`${kw}_${idx}`}
                          type="button"
                          onClick={() => handleKeywordClick(kw)}
                          className="rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 transition-colors hover:border-sky-400 hover:text-sky-700 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:border-sky-500 dark:hover:text-sky-300"
                        >
                          {kw}
                        </button>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
