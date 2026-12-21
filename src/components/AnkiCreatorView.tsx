import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Sparkles,
  Copy,
  Check,
  Download,
  FileSpreadsheet,
  Plus,
  Trash2,
  Loader2,
  AlertCircle,
  Layers,
  FileUp,
  FileText,
  X,
  Square,
  Save,
  FolderOpen,
} from 'lucide-react';
import type {
  AnkiCardItem,
  AnkiCardStyle,
  ExtractionDensity,
  SavedAnkiDeck,
  TopicRecallItem,
} from '../types/study';
import { TopicsRecallView } from './TopicsRecallView';
import { getOptionalAuthHeaders } from '../utils/firebase';
import {
  exportAnkiCardsToColonCsv,
  exportAnkiCardsToStandardCsv,
  formatAnkiColonCsv,
  formatAnkiStandardCsv,
} from '../utils/storage';
import {
  MAX_SINGLE_PDF_BYTES,
  chunkPages,
  formatPageNumbersCompact,
  inspectPdfPageCount,
  loadPdfDocument,
  parsePageRangeInput,
  slicePdfBatchAdaptive,
} from '../utils/pdfSlicer';

interface AnkiCreatorViewProps {
  savedAnkiDecks: SavedAnkiDeck[];
  activeAnkiDeckId: string | null;
  onSaveAnkiDeck: (deck: SavedAnkiDeck) => void;
  onSelectAnkiDeck: (deckId: string) => void;
  onDeleteAnkiDeck: (deckId: string) => void;
  onNotify: (message: string, type?: 'info' | 'error') => void;
}

type InputMode = 'pdf' | 'text';
type OutputTab = 'editor' | 'topics' | 'colon_csv' | 'standard_csv';

interface LocalPdfItem {
  id: string;
  file: File;
  totalPages: number | null;
  inspecting: boolean;
  inspectError?: string;
  pageRangeInput: string;
  rangeError?: string;
  selectedPages: number[];
}

const CLINICAL_EXAMPLE =
  'A patient presents with acute onset vertigo, nausea, no hearing loss after viral infection.';

const DEAD_SEA_EXAMPLE =
  "The characteristics of the Dead Sea: Salt lake located on the border between Israel and Jordan. Its shoreline is the lowest point on the Earth's surface, averaging 396 m below sea level. It is 74 km long. It is seven times as salty (30% by volume) as the ocean. Its density keeps swimmers afloat. Only simple organisms can live in its saline waters.";

const ANKI_DENSITY_OPTIONS: Array<{
  id: ExtractionDensity;
  label: string;
  sublabel: string;
  pagesPerBatch: number;
  cardsPerPage: number;
  moreRange: string;
}> = [
  {
    id: 'standard',
    label: 'Standard',
    sublabel: '~5–8 cards/pg · 8 pp/batch',
    pagesPerBatch: 8,
    cardsPerPage: 6,
    moreRange: '8–12',
  },
  {
    id: 'exhaustive',
    label: 'Exhaustive',
    sublabel: '~10–15 cards/pg · 5 pp/batch',
    pagesPerBatch: 5,
    cardsPerPage: 12,
    moreRange: '14–20',
  },
  {
    id: 'ultra_dense',
    label: 'Ultra-Dense',
    sublabel: '~18–25+ cards/pg · 3 pp/batch',
    pagesPerBatch: 3,
    cardsPerPage: 22,
    moreRange: '22–30',
  },
];

function normalizeAnkiPromptKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export const AnkiCreatorView: React.FC<AnkiCreatorViewProps> = ({
  savedAnkiDecks,
  activeAnkiDeckId,
  onSaveAnkiDeck,
  onSelectAnkiDeck,
  onDeleteAnkiDeck,
  onNotify,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const stopRequestedRef = useRef(false);
  const abortControllerRef = useRef<AbortController | null>(null);

  const [inputMode, setInputMode] = useState<InputMode>('pdf');
  const [density, setDensity] = useState<ExtractionDensity>('exhaustive');
  const [deckName, setDeckName] = useState('NEET PG Anki');
  const [deckNameEdited, setDeckNameEdited] = useState(false);
  const [defaultTags, setDefaultTags] = useState('');
  const [sourceText, setSourceText] = useState('');
  const [queue, setQueue] = useState<LocalPdfItem[]>([]);
  const [isDragging, setIsDragging] = useState(false);

  const [cards, setCards] = useState<AnkiCardItem[]>([]);
  const [topicRecalls, setTopicRecalls] = useState<TopicRecallItem[]>([]);
  const [styleFilter, setStyleFilter] = useState<'all' | AnkiCardStyle>('all');
  const [editorPage, setEditorPage] = useState(0);
  const [activeTab, setActiveTab] = useState<OutputTab>('editor');
  const [isGeneratingMore, setIsGeneratingMore] = useState(false);
  const [generatingMoreDeckId, setGeneratingMoreDeckId] = useState<string | null>(null);

  useEffect(() => {
    if (!activeAnkiDeckId) return;
    const found = savedAnkiDecks.find((d) => d.id === activeAnkiDeckId);
    if (!found) return;
    setDeckName(found.deckName);
    setDeckNameEdited(true);
    setDefaultTags(found.defaultTags);
    if (found.extractionDensity) {
      setDensity(found.extractionDensity);
    }
    setCards(found.cards);
    setTopicRecalls(found.topicRecalls ?? []);
    setStyleFilter('all');
    setEditorPage(0);
    setActiveTab('editor');
  }, [activeAnkiDeckId, savedAnkiDecks]);
  const [isGenerating, setIsGenerating] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    completed: number;
    total: number;
    label: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [modelUsed, setModelUsed] = useState<string | null>(null);
  const [copiedColon, setCopiedColon] = useState(false);

  const colonCsvPreview = useMemo(
    () => formatAnkiColonCsv(cards, deckName || 'CliniDeck', defaultTags),
    [cards, deckName, defaultTags]
  );

  const standardCsvPreview = useMemo(
    () => formatAnkiStandardCsv(cards, deckName || 'CliniDeck', defaultTags),
    [cards, deckName, defaultTags]
  );

  const activeDensityMeta = useMemo(
    () => ANKI_DENSITY_OPTIONS.find((opt) => opt.id === density) ?? ANKI_DENSITY_OPTIONS[1],
    [density]
  );

  const pdfSummary = useMemo(() => {
    const validItems = queue.filter(
      (q) => !q.inspecting && !q.inspectError && !q.rangeError && q.selectedPages.length > 0
    );
    const totalSelectedPages = validItems.reduce((sum, q) => sum + q.selectedPages.length, 0);
    const estimatedBatches = validItems.reduce(
      (sum, q) => sum + Math.ceil(q.selectedPages.length / activeDensityMeta.pagesPerBatch),
      0
    );
    const estimatedCards = Math.round(totalSelectedPages * activeDensityMeta.cardsPerPage);
    return {
      validItems,
      totalSelectedPages,
      estimatedBatches,
      estimatedCards,
      hasInspecting: queue.some((q) => q.inspecting),
      hasErrors: queue.some((q) => Boolean(q.inspectError || q.rangeError)),
    };
  }, [queue, activeDensityMeta]);

  const addPdfFiles = async (fileList: FileList | File[]) => {
    setError(null);
    const incoming = Array.from(fileList);
    if (incoming.length === 0) return;

    const newItems: LocalPdfItem[] = [];
    const errors: string[] = [];

    for (const file of incoming) {
      const isPdf =
        file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
      if (!isPdf) {
        errors.push(`"${file.name}" is not a PDF file.`);
        continue;
      }
      if (file.size > MAX_SINGLE_PDF_BYTES) {
        errors.push(`"${file.name}" exceeds the 250 MB limit.`);
        continue;
      }
      if (queue.some((q) => q.file.name === file.name && q.file.size === file.size)) {
        continue;
      }
      newItems.push({
        id: `anki_pdf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        file,
        totalPages: null,
        inspecting: true,
        pageRangeInput: 'All',
        selectedPages: [],
      });
    }

    if (errors.length > 0) setError(errors.join(' '));
    if (newItems.length === 0) return;

    setQueue((prev) => [...prev, ...newItems]);

    if (!deckNameEdited && queue.length === 0) {
      const baseName = newItems[0].file.name
        .replace(/\.pdf$/i, '')
        .replace(/[_-]+/g, ' ')
        .trim();
      if (baseName) setDeckName(baseName);
    }

    await Promise.all(
      newItems.map(async (item) => {
        try {
          const totalPages = await inspectPdfPageCount(item.file);
          const allPages = Array.from({ length: totalPages }, (_, i) => i + 1);
          setQueue((prev) =>
            prev.map((q) =>
              q.id === item.id
                ? {
                  ...q,
                  totalPages,
                  inspecting: false,
                  selectedPages: allPages,
                  pageRangeInput: 'All',
                }
                : q
            )
          );
        } catch {
          setQueue((prev) =>
            prev.map((q) =>
              q.id === item.id
                ? {
                  ...q,
                  inspecting: false,
                  inspectError:
                    'Could not read PDF structure. Make sure the file is not password-locked or corrupted.',
                }
                : q
            )
          );
        }
      })
    );
  };

  const updateRangeForItem = (id: string, rawValue: string) => {
    setQueue((prev) =>
      prev.map((item) => {
        if (item.id !== id) return item;
        if (!item.totalPages) return { ...item, pageRangeInput: rawValue };
        const parsed = parsePageRangeInput(rawValue, item.totalPages);
        return {
          ...item,
          pageRangeInput: rawValue,
          selectedPages: parsed.pages,
          rangeError: parsed.error,
        };
      })
    );
  };

  const removeQueueItem = (id: string) => {
    setQueue((prev) => prev.filter((item) => item.id !== id));
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      setInputMode('pdf');
      void addPdfFiles(e.dataTransfer.files);
    }
  };

  const handleStopGeneration = () => {
    stopRequestedRef.current = true;
    abortControllerRef.current?.abort();
  };

  const waitWithModelSwitchNotice = async (seconds: number, contextLabel?: string) => {
    for (let rem = seconds; rem > 0; rem--) {
      if (stopRequestedRef.current) return false;
      setStatusNotice(
        `${contextLabel ? `${contextLabel} · ` : ''}Switching to another free model and retrying in ${rem}s...`
      );
      await new Promise((resolve) => window.setTimeout(resolve, 1000));
    }
    return !stopRequestedRef.current;
  };

  const fetchAnkiEndpointWithRetry = async (
    endpoint: string,
    buildRequest: (signal: AbortSignal) => RequestInit,
    contextLabel?: string
  ) => {
    const MAX_ATTEMPTS = 6;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
      if (stopRequestedRef.current) {
        throw new DOMException('Aborted', 'AbortError');
      }

      const controller = new AbortController();
      abortControllerRef.current = controller;

      const init = buildRequest(controller.signal);
      const authHeaders = await getOptionalAuthHeaders();
      const mergedHeaders = {
        ...(init.headers as Record<string, string> | undefined),
        ...authHeaders,
      };

      const res = await fetch(endpoint, {
        ...init,
        headers: mergedHeaders,
        signal: controller.signal,
      });

      const data = await res.json().catch(() => null);

      if (res.ok) {
        if (typeof data?.switchedFrom === 'string' && typeof data?.modelLabel === 'string') {
          setStatusNotice(`Switched from ${data.switchedFrom} to ${data.modelLabel}.`);
        } else {
          setStatusNotice(null);
        }
        return data;
      }

      const isDailyExhausted = res.status === 429 && data?.quotaScope === 'daily';
      const isRetryable =
        !isDailyExhausted &&
        (Boolean(data?.retryable) || res.status === 429 || res.status === 503 || res.status === 502);

      if (isRetryable && attempt < MAX_ATTEMPTS) {
        const retryHeader = Number.parseInt(res.headers.get('retry-after') || '', 10);
        const waitSec =
          typeof data?.retryAfterSeconds === 'number' && data.retryAfterSeconds > 0
            ? Math.min(45, data.retryAfterSeconds)
            : Number.isFinite(retryHeader) && retryHeader > 0
              ? Math.min(45, retryHeader)
              : Math.min(25, attempt * 6);
        const shouldContinue = await waitWithModelSwitchNotice(waitSec, contextLabel);
        if (!shouldContinue) {
          throw new DOMException('Aborted', 'AbortError');
        }
        continue;
      }

      throw new Error(data?.error || `Request failed (${res.status})`);
    }
    throw new Error('Could not complete request after switching models.');
  };

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setStatusNotice(null);

    if (inputMode === 'text') {
      const trimmed = sourceText.trim();
      if (!trimmed) {
        setError('Paste or enter source text first.');
        return;
      }

      stopRequestedRef.current = false;
      setIsGenerating(true);
      try {
        const data = await fetchAnkiEndpointWithRetry(
          '/api/anki-cards',
          (signal) => ({
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              text: trimmed,
              deckName: deckName.trim() || 'CliniDeck',
              tags: defaultTags.trim(),
              density,
            }),
            signal,
          })
        );

        const generated: AnkiCardItem[] = Array.isArray(data?.cards) ? data.cards : [];
        if (generated.length === 0) {
          throw new Error('No Anki cards were returned for this text.');
        }

        setCards(generated);
        setTopicRecalls(Array.isArray(data?.topicRecalls) ? data.topicRecalls : []);
        setModelUsed(typeof data?.modelLabel === 'string' ? data.modelLabel : null);
        setStatusNotice(null);
        onNotify(`Created ${generated.length} atomic Anki cards.`);
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          onNotify('Cancelled.');
        } else {
          const msg = err instanceof Error ? err.message : 'Failed to generate Anki cards.';
          setError(msg);
          onNotify(msg, 'error');
        }
      } finally {
        abortControllerRef.current = null;
        setStatusNotice(null);
        setIsGenerating(false);
      }
      return;
    }

    // PDF Upload Mode (client-side micro-PDF slicing matching UploadStage)
    if (queue.length === 0) {
      setError('Please drop or browse for at least one PDF file.');
      return;
    }
    if (pdfSummary.hasInspecting) {
      setError('Please wait a moment while CliniDeck finishes reading PDF page counts.');
      return;
    }
    if (pdfSummary.hasErrors || pdfSummary.totalSelectedPages === 0) {
      setError('Please fix any invalid page ranges or unreadable PDFs before starting.');
      return;
    }

    stopRequestedRef.current = false;
    setIsGenerating(true);
    setCards([]);
    setTopicRecalls([]);

    const batches: Array<{ item: LocalPdfItem; pages: number[] }> = [];
    for (const item of pdfSummary.validItems) {
      for (const pageChunk of chunkPages(item.selectedPages, activeDensityMeta.pagesPerBatch)) {
        batches.push({ item, pages: pageChunk });
      }
    }

    let completed = 0;
    let totalCardsAdded = 0;
    const loadedDocs = new Map<string, Awaited<ReturnType<typeof loadPdfDocument>>>();

    try {
      for (const batch of batches) {
        if (stopRequestedRef.current) break;

        const pageLabel = formatPageNumbersCompact(batch.pages);
        setBatchProgress({
          completed,
          total: batches.length,
          label: `${batch.item.file.name} · pp. ${pageLabel}`,
        });

        let pdfDoc = loadedDocs.get(batch.item.id);
        if (!pdfDoc) {
          pdfDoc = await loadPdfDocument(batch.item.file);
          loadedDocs.set(batch.item.id, pdfDoc);
        }

        const sliced = await slicePdfBatchAdaptive(pdfDoc, batch.pages);

        for (const subSlice of sliced) {
          if (stopRequestedRef.current) break;

          const pdfBlob = new Blob([new Uint8Array(subSlice.bytes)], {
            type: 'application/pdf',
          });
          const formData = new FormData();
          formData.append('file', pdfBlob, batch.item.file.name);
          formData.append('deckName', deckName.trim() || 'CliniDeck');
          formData.append('tags', defaultTags.trim());
          formData.append('density', density);
          formData.append('sourceFile', batch.item.file.name);
          formData.append('pageList', subSlice.pages.join(','));

          const data = await fetchAnkiEndpointWithRetry(
            '/api/anki-cards',
            (signal) => ({
              method: 'POST',
              body: formData,
              signal,
            }),
            `pp. ${pageLabel}`
          );

          const newCards: AnkiCardItem[] = Array.isArray(data?.cards) ? data.cards : [];
          if (newCards.length > 0) {
            totalCardsAdded += newCards.length;
            setCards((prev) => [...prev, ...newCards]);
          }
          const newTopics: TopicRecallItem[] = Array.isArray(data?.topicRecalls)
            ? data.topicRecalls
            : [];
          if (newTopics.length > 0) {
            setTopicRecalls((prev) => [
              ...prev,
              ...newTopics.filter(
                (nt) => !prev.some((ex) => ex.topic.toLowerCase() === nt.topic.toLowerCase())
              ),
            ]);
          }
          if (typeof data?.modelLabel === 'string') {
            setModelUsed(data.modelLabel);
          }
        }

        completed += 1;
        setBatchProgress({
          completed,
          total: batches.length,
          label: `${batch.item.file.name} · pp. ${pageLabel}`,
        });
      }

      if (stopRequestedRef.current) {
        onNotify(`Stopped after ${completed} of ${batches.length} batches (${totalCardsAdded} cards).`);
      } else {
        onNotify(`Created ${totalCardsAdded} atomic Anki cards from ${pdfSummary.totalSelectedPages} pages.`);
      }
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        onNotify(`Stopped generation (${totalCardsAdded} cards kept).`);
      } else {
        const msg = err instanceof Error ? err.message : 'Failed to extract Anki cards from PDF.';
        setError(msg);
        onNotify(msg, 'error');
      }
    } finally {
      abortControllerRef.current = null;
      setStatusNotice(null);
      setIsGenerating(false);
      setBatchProgress(null);
    }
  };

  const handleUpdateCard = (
    id: string,
    field: 'front' | 'back' | 'tags',
    value: string
  ) => {
    setCards((prev) =>
      prev.map((card) => (card.id === id ? { ...card, [field]: value } : card))
    );
  };

  const handleDeleteCard = (id: string) => {
    setCards((prev) => prev.filter((card) => card.id !== id));
  };

  const handleAddManualCard = () => {
    const newCard: AnkiCardItem = {
      id: `anki_manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      noteType: 'Basic',
      deckName: deckName.trim() || 'CliniDeck',
      front: '',
      back: '',
      tags: defaultTags.trim(),
    };
    setCards((prev) => [...prev, newCard]);
    setActiveTab('editor');
  };

  const handleCopyColonCsv = async () => {
    try {
      await navigator.clipboard.writeText(colonCsvPreview);
      setCopiedColon(true);
      onNotify('Copied Anki colon-separated CSV to clipboard.');
      window.setTimeout(() => setCopiedColon(false), 2000);
    } catch {
      onNotify('Could not copy to clipboard. Use Download CSV instead.', 'error');
    }
  };

  const handleGenerateMoreCards = async (targetSavedDeck?: SavedAnkiDeck) => {
    const baseDeck =
      targetSavedDeck ??
      (activeAnkiDeckId ? savedAnkiDecks.find((d) => d.id === activeAnkiDeckId) : undefined);

    const activeCards = baseDeck && targetSavedDeck ? baseDeck.cards : cards;
    const activeTopics = baseDeck && targetSavedDeck ? baseDeck.topicRecalls ?? [] : topicRecalls;
    const effectiveDeckName = (
      targetSavedDeck ? targetSavedDeck.deckName : deckName
    ).trim() || 'CliniDeck';
    const effectiveTags = (targetSavedDeck ? targetSavedDeck.defaultTags : defaultTags).trim();
    const effectiveDensity = targetSavedDeck?.extractionDensity ?? density;

    if (activeCards.length === 0 && !sourceText.trim()) {
      setError('Generate or open an Anki deck first before generating more cards.');
      return;
    }

    if (targetSavedDeck && activeAnkiDeckId !== targetSavedDeck.id) {
      onSelectAnkiDeck(targetSavedDeck.id);
    }

    setError(null);
    setStatusNotice(null);
    stopRequestedRef.current = false;
    setIsGeneratingMore(true);
    setGeneratingMoreDeckId(baseDeck?.id ?? '__current__');

    try {
      const existingPrompts = activeCards
        .map((c) => c.front.trim())
        .filter(Boolean);
      const generationNonce = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const data = await fetchAnkiEndpointWithRetry(
        '/api/anki-cards/generate-more',
        (signal) => ({
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deckName: effectiveDeckName,
            tags: effectiveTags,
            density: effectiveDensity,
            topics: activeTopics.map((t) => t.topic).filter(Boolean).slice(0, 24),
            existingPrompts: existingPrompts.slice(-120),
            sourceText:
              !targetSavedDeck && inputMode === 'text' && sourceText.trim()
                ? sourceText.trim()
                : '',
            generationNonce,
          }),
          signal,
        }),
        'Generating unique cards'
      );

      const incomingCards: AnkiCardItem[] = Array.isArray(data?.cards) ? data.cards : [];
      const seenKeys = new Set(existingPrompts.map((p) => normalizeAnkiPromptKey(p)).filter(Boolean));
      const uniqueNewCards = incomingCards.filter((c) => {
        if (!c?.front?.trim() || !c?.back?.trim()) return false;
        const key = normalizeAnkiPromptKey(c.front);
        if (!key || seenKeys.has(key)) return false;
        seenKeys.add(key);
        return true;
      });

      if (uniqueNewCards.length === 0) {
        onNotify('No brand-new unique cards were returned. Try clicking again or changing density.', 'info');
        return;
      }

      const incomingTopics: TopicRecallItem[] = Array.isArray(data?.topicRecalls)
        ? data.topicRecalls
        : [];
      const mergedCards = [...activeCards, ...uniqueNewCards];
      const mergedTopics = [
        ...activeTopics,
        ...incomingTopics.filter(
          (nt) => !activeTopics.some((ex) => ex.topic.toLowerCase() === nt.topic.toLowerCase())
        ),
      ];

      setCards(mergedCards);
      setTopicRecalls(mergedTopics);
      setActiveTab('editor');
      if (typeof data?.modelLabel === 'string') {
        setModelUsed(data.modelLabel);
      }

      if (baseDeck) {
        const now = new Date().toISOString();
        onSaveAnkiDeck({
          ...baseDeck,
          deckName: effectiveDeckName,
          defaultTags: effectiveTags,
          extractionDensity: effectiveDensity,
          cards: mergedCards,
          topicRecalls: mergedTopics,
          updatedAt: now,
        });
      }

      onNotify(`Added ${uniqueNewCards.length} unique new Anki cards.`);
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        onNotify('Cancelled generating more cards.');
      } else {
        const msg = err instanceof Error ? err.message : 'Failed to generate more Anki cards.';
        setError(msg);
        onNotify(msg, 'error');
      }
    } finally {
      abortControllerRef.current = null;
      setStatusNotice(null);
      setIsGeneratingMore(false);
      setGeneratingMoreDeckId(null);
    }
  };

  const handleSaveAnkiDeckSeparately = () => {
    const validCards = cards.filter((c) => c.front.trim() && c.back.trim());
    if (validCards.length === 0) {
      onNotify('Add at least one card with Front and Back before saving.', 'error');
      return;
    }
    const now = new Date().toISOString();
    const id =
      activeAnkiDeckId ??
      `anki_deck_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const existing = savedAnkiDecks.find((d) => d.id === id);
    const saved: SavedAnkiDeck = {
      id,
      deckName: deckName.trim() || 'Anki Capsule Deck',
      defaultTags: defaultTags.trim(),
      cards: validCards,
      topicRecalls,
      extractionDensity: density,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    onSaveAnkiDeck(saved);
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-8 sm:px-8 lg:px-10">
      {/* Header */}
      <div className="mb-6 flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 rounded-full border border-sky-200 bg-sky-50 px-3 py-1 text-xs font-semibold text-sky-700 dark:border-sky-900/60 dark:bg-sky-950/60 dark:text-sky-300">
            <Layers className="h-3.5 w-3.5" />
            <span>Extra Feature · Minimum Information Principle</span>
          </div>
          <h1 className="mt-3 font-display text-2xl font-bold tracking-tight text-slate-900 dark:text-slate-100 sm:text-3xl">
            Anki Card Creator
          </h1>
          <p className="mt-1.5 max-w-2xl text-sm text-slate-600 dark:text-slate-400">
            Upload your medical PDF notes or paste text to distill atomic, fact-dense knowledge capsules. Export as{' '}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-xs text-slate-800 dark:bg-slate-800 dark:text-slate-200">
              #separator:colon
            </code>{' '}
            Anki CSV, standard CSV, or save directly to your CliniDeck library.
          </p>
        </div>
      </div>

      {/* Saved Anki Decks (separate from Flashcards/Q&A/MCQ library) */}
      {savedAnkiDecks.length > 0 && (
        <div className="mb-6 rounded-2xl border border-slate-200 bg-white p-4 shadow-xs dark:border-slate-800 dark:bg-[#111827]">
          <div className="mb-2.5 flex items-center justify-between">
            <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-300">
              <FolderOpen className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
              <span>Saved Anki Decks ({savedAnkiDecks.length})</span>
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            {savedAnkiDecks.map((saved) => {
              const isCurrent = activeAnkiDeckId === saved.id;
              return (
                <div
                  key={saved.id}
                  className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs transition-colors ${isCurrent
                    ? 'border-sky-500 bg-sky-50 text-sky-900 dark:border-sky-400 dark:bg-sky-950/60 dark:text-sky-200'
                    : 'border-slate-200 bg-slate-50/70 text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300 dark:hover:bg-slate-800'
                    }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectAnkiDeck(saved.id)}
                    className="font-semibold text-left"
                  >
                    {saved.deckName}{' '}
                    <span className="font-mono text-[11px] opacity-70">
                      ({saved.cards.length})
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={isGenerating || isGeneratingMore}
                    onClick={() => void handleGenerateMoreCards(saved)}
                    title="Generate more unique cards for this deck"
                    aria-label={`Generate more cards for ${saved.deckName}`}
                    className="ml-0.5 rounded p-0.5 text-sky-600 hover:bg-sky-100 disabled:opacity-40 dark:text-sky-400 dark:hover:bg-sky-900/60"
                  >
                    {generatingMoreDeckId === saved.id ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <Sparkles className="h-3 w-3" />
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => onDeleteAnkiDeck(saved.id)}
                    aria-label={`Delete ${saved.deckName}`}
                    className="ml-0.5 rounded p-0.5 text-slate-400 hover:bg-rose-100 hover:text-rose-600 dark:hover:bg-rose-950/70 dark:hover:text-rose-400"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Input Form */}
      <form
        onSubmit={handleGenerate}
        className="rounded-2xl border border-slate-200 bg-white p-5 shadow-xs dark:border-slate-800 dark:bg-[#111827] sm:p-6"
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label
              htmlFor="anki-deck-name"
              className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-300"
            >
              Anki Deck Name (Column 2)
            </label>
            <input
              id="anki-deck-name"
              type="text"
              value={deckName}
              onChange={(e) => {
                setDeckName(e.target.value);
                setDeckNameEdited(true);
              }}
              placeholder="e.g. NEET PG::Medicine"
              className="w-full rounded-xl border border-slate-200 bg-slate-50/60 px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:focus:bg-slate-900"
            />
          </div>

          <div>
            <label
              htmlFor="anki-default-tags"
              className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-300"
            >
              Default Tags (Column 5, optional)
            </label>
            <input
              id="anki-default-tags"
              type="text"
              value={defaultTags}
              onChange={(e) => setDefaultTags(e.target.value)}
              placeholder="e.g. high_yield ent_rapid"
              className="w-full rounded-xl border border-slate-200 bg-slate-50/60 px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:focus:bg-slate-900"
            />
          </div>
        </div>

        {/* Extraction Density Selector (matching UploadStage) */}
        <div className="mt-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              Extraction Density (Coverage Depth)
            </span>
            {inputMode === 'pdf' && pdfSummary.totalSelectedPages > 0 ? (
              <span className="font-mono text-[11px] tabular-nums text-sky-700 dark:text-sky-400">
                ~{pdfSummary.estimatedCards} Anki cards across {pdfSummary.estimatedBatches}{' '}
                batch{pdfSummary.estimatedBatches > 1 ? 'es' : ''}
              </span>
            ) : (
              <span className="font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                Generate More adds ~{activeDensityMeta.moreRange} unique cards
              </span>
            )}
          </div>
          <div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-3">
            {ANKI_DENSITY_OPTIONS.map((opt) => {
              const selected = density === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={isGenerating || isGeneratingMore}
                  onClick={() => setDensity(opt.id)}
                  className={`rounded-xl border px-3 py-2.5 text-left transition-colors disabled:opacity-60 ${
                    selected
                      ? 'border-sky-500 bg-sky-50/70 dark:border-sky-500 dark:bg-sky-950/40'
                      : 'border-slate-200 bg-white hover:border-slate-300 dark:border-slate-800 dark:bg-slate-900/60 dark:hover:border-slate-700'
                  }`}
                >
                  <p
                    className={`text-xs font-semibold ${
                      selected
                        ? 'text-sky-800 dark:text-sky-300'
                        : 'text-slate-900 dark:text-slate-100'
                    }`}
                  >
                    {opt.label}
                  </p>
                  <p className="mt-0.5 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                    {opt.sublabel}
                  </p>
                </button>
              );
            })}
          </div>
        </div>

        {/* Source Mode Switcher (PDF Uploader vs Paste Text) */}
        <div className="mt-5 flex items-center gap-1 rounded-xl bg-slate-100 p-1 w-fit dark:bg-slate-900">
          <button
            type="button"
            onClick={() => {
              setInputMode('pdf');
              setError(null);
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${inputMode === 'pdf'
              ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-slate-100'
              : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
          >
            <FileUp className="h-3.5 w-3.5" />
            <span>Upload PDF Notes</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setInputMode('text');
              setError(null);
            }}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-1.5 text-xs font-semibold transition-colors ${inputMode === 'text'
              ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-slate-100'
              : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
              }`}
          >
            <FileText className="h-3.5 w-3.5" />
            <span>Paste Text</span>
          </button>
        </div>

        {inputMode === 'pdf' ? (
          <div className="mt-4">
            <input
              ref={fileInputRef}
              type="file"
              accept=".pdf,application/pdf"
              multiple
              onChange={(e) => {
                if (e.target.files) {
                  void addPdfFiles(e.target.files);
                  e.target.value = '';
                }
              }}
              className="hidden"
            />

            <div
              onDragOver={(e) => {
                e.preventDefault();
                setIsDragging(true);
              }}
              onDragLeave={() => setIsDragging(false)}
              onDrop={handleDrop}
              onClick={() => fileInputRef.current?.click()}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  fileInputRef.current?.click();
                }
              }}
              className={`flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed px-6 py-8 text-center transition-colors ${isDragging
                ? 'border-sky-500 bg-sky-50/70 dark:border-sky-400 dark:bg-sky-950/30'
                : 'border-slate-300 bg-slate-50/50 hover:border-sky-400 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900/40 dark:hover:border-sky-500'
                }`}
            >
              <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-sky-100 text-sky-600 dark:bg-sky-950/70 dark:text-sky-400">
                <FileUp className="h-5 w-5" />
              </div>
              <p className="mt-3 text-sm font-semibold text-slate-900 dark:text-slate-100">
                Drop PDF notes here, or click to browse
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                Supports single or multiple PDFs (up to 250 MB each) · Select exact page ranges
              </p>
            </div>

            {queue.length > 0 && (
              <div className="mt-4 space-y-2.5">
                {queue.map((item) => (
                  <div
                    key={item.id}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-slate-50/60 px-3.5 py-2.5 dark:border-slate-800 dark:bg-slate-900/60"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-semibold text-slate-800 dark:text-slate-200">
                        {item.file.name}
                      </p>
                      <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        {item.inspecting
                          ? 'Reading page count...'
                          : item.inspectError
                            ? item.inspectError
                            : `${item.totalPages} pages · ${(item.file.size / (1024 * 1024)).toFixed(1)} MB · ${item.selectedPages.length} selected`}
                      </p>
                      {item.rangeError && (
                        <p className="mt-0.5 text-[11px] text-rose-600 dark:text-rose-400">
                          {item.rangeError}
                        </p>
                      )}
                    </div>

                    {!item.inspecting && !item.inspectError && (
                      <div className="flex items-center gap-2">
                        <label className="text-[11px] font-medium text-slate-500 dark:text-slate-400">
                          Pages:
                        </label>
                        <input
                          type="text"
                          value={item.pageRangeInput}
                          onChange={(e) => updateRangeForItem(item.id, e.target.value)}
                          placeholder="All or 1-10, 15"
                          className="w-28 rounded-lg border border-slate-200 bg-white px-2.5 py-1 font-mono text-xs text-slate-800 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                        />
                      </div>
                    )}

                    <button
                      type="button"
                      onClick={() => removeQueueItem(item.id)}
                      aria-label={`Remove ${item.file.name}`}
                      className="flex h-7 w-7 items-center justify-center rounded-lg text-slate-400 hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="mt-4">
            <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="anki-source-text"
                className="text-xs font-semibold text-slate-700 dark:text-slate-300"
              >
                Source Text
              </label>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setSourceText(CLINICAL_EXAMPLE);
                    if (!deckNameEdited) setDeckName('ENT Rapid Recall');
                  }}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                >
                  Load Clinical Example
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSourceText(DEAD_SEA_EXAMPLE);
                    if (!deckNameEdited) setDeckName('Dead Sea');
                  }}
                  className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300 dark:hover:bg-slate-700"
                >
                  Load Dead Sea Example
                </button>
              </div>
            </div>

            <textarea
              id="anki-source-text"
              rows={6}
              value={sourceText}
              onChange={(e) => setSourceText(e.target.value)}
              placeholder="Paste lecture notes, textbook paragraphs, or clinical vignettes..."
              className="w-full rounded-xl border border-slate-200 bg-slate-50/60 px-3.5 py-3 text-sm leading-relaxed text-slate-900 placeholder:text-slate-400 focus:border-sky-500 focus:bg-white focus:outline-none focus:ring-2 focus:ring-sky-500/20 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100 dark:focus:bg-slate-900"
            />
          </div>
        )}

        {batchProgress && (
          <div className="mt-4 rounded-xl border border-sky-200 bg-sky-50/70 p-3.5 dark:border-sky-900/60 dark:bg-sky-950/30">
            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="font-semibold text-sky-900 dark:text-sky-200">
                Processing batch {Math.min(batchProgress.completed + 1, batchProgress.total)} of{' '}
                {batchProgress.total} · {batchProgress.label}
              </span>
              <span className="font-mono text-sky-700 dark:text-sky-300">
                {cards.length} cards
              </span>
            </div>
            <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-sky-200/80 dark:bg-sky-900">
              <div
                className="h-full rounded-full bg-sky-600 transition-all duration-300 dark:bg-sky-400"
                style={{
                  width: `${Math.round((batchProgress.completed / Math.max(1, batchProgress.total)) * 100)}%`,
                }}
              />
            </div>
          </div>
        )}

        {statusNotice && (
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-xs font-medium text-sky-800 dark:border-sky-900/60 dark:bg-sky-950/50 dark:text-sky-300">
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
            <span>{statusNotice}</span>
          </div>
        )}

        {error && (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-700 dark:border-rose-900/60 dark:bg-rose-950/50 dark:text-rose-300">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
          <span className="text-xs text-slate-500 dark:text-slate-400">
            {inputMode === 'pdf' && pdfSummary.totalSelectedPages > 0
              ? `${pdfSummary.totalSelectedPages} pages selected · ~${pdfSummary.estimatedBatches} batch(es)`
              : 'Strict boundaries: grounded only in your source · colon-safe output'}
          </span>

          <div className="flex items-center gap-2">
            {isGenerating && inputMode === 'pdf' && (
              <button
                type="button"
                onClick={handleStopGeneration}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-100 dark:border-rose-900 dark:bg-rose-950/60 dark:text-rose-300"
              >
                <Square className="h-3.5 w-3.5 fill-current" />
                <span>Stop</span>
              </button>
            )}

            <button
              type="submit"
              disabled={
                isGenerating ||
                (inputMode === 'text' ? !sourceText.trim() : pdfSummary.validItems.length === 0)
              }
              className="inline-flex items-center gap-2 rounded-xl bg-sky-600 px-5 py-2.5 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-sky-700 disabled:cursor-not-allowed disabled:opacity-50 dark:bg-sky-500 dark:text-slate-950 dark:hover:bg-sky-400"
            >
              {isGenerating ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>Distilling Cards...</span>
                </>
              ) : (
                <>
                  <Sparkles className="h-4 w-4" />
                  <span>Generate Anki Cards</span>
                </>
              )}
            </button>
          </div>
        </div>
      </form>

      {/* Output Section */}
      {cards.length > 0 && (
        <div className="mt-7 rounded-2xl border border-slate-200 bg-white shadow-xs dark:border-slate-800 dark:bg-[#111827]">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-5 py-3.5 dark:border-slate-800">
            <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1 dark:bg-slate-900">
              {(
                [
                  { id: 'editor', label: `Cards (${cards.length})` },
                  { id: 'topics', label: `Topics (${topicRecalls.length})` },
                  { id: 'colon_csv', label: 'Anki Colon CSV' },
                  { id: 'standard_csv', label: 'Standard CSV' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${activeTab === tab.id
                    ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-800 dark:text-slate-100'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
                    }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {modelUsed && (
                <span className="hidden sm:inline-block rounded-full bg-slate-100 px-2.5 py-1 font-mono text-[11px] text-slate-500 dark:bg-slate-800 dark:text-slate-400">
                  {modelUsed}
                </span>
              )}

              <button
                type="button"
                onClick={handleCopyColonCsv}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                {copiedColon ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>Copy Colon CSV</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  exportAnkiCardsToColonCsv(cards, deckName || 'CliniDeck', defaultTags);
                  onNotify('Downloaded Anki colon-separated CSV.');
                }}
                className="hidden sm:inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <Download className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" />
                <span>Colon CSV</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  exportAnkiCardsToStandardCsv(cards, deckName || 'CliniDeck', defaultTags);
                  onNotify('Downloaded standard CSV.');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 dark:hover:bg-slate-700"
              >
                <FileSpreadsheet className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                <span>Standard CSV</span>
              </button>

              <button
                type="button"
                disabled={isGenerating || isGeneratingMore}
                onClick={() => void handleGenerateMoreCards()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-sky-200 bg-sky-50 px-3 py-1.5 text-xs font-semibold text-sky-700 transition-colors hover:bg-sky-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-sky-800 dark:bg-sky-950/60 dark:text-sky-300 dark:hover:bg-sky-900/60"
              >
                {isGeneratingMore ? (
                  <>
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    <span>Generating...</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>Generate More Cards</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={handleSaveAnkiDeckSeparately}
                className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-sky-700 dark:bg-sky-500 dark:text-slate-950 dark:hover:bg-sky-400"
              >
                <Save className="h-3.5 w-3.5" />
                <span>{activeAnkiDeckId ? 'Update Anki Deck' : 'Save Anki Deck'}</span>
              </button>
            </div>
          </div>

          {/* Dedicated Mobile Download Button for Anki Colon CSV */}
          <div className="border-b border-slate-200 bg-sky-50/70 px-5 py-3 dark:border-slate-800 dark:bg-sky-950/30 sm:hidden">
            <button
              type="button"
              data-testid="mobile-download-colon-csv"
              onClick={() => {
                exportAnkiCardsToColonCsv(cards, deckName || 'CliniDeck', defaultTags);
                onNotify('Downloaded Anki colon-separated CSV.');
              }}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-sky-600 px-4 py-2.5 text-sm font-semibold text-white shadow-xs transition-colors hover:bg-sky-700 active:bg-sky-800 dark:bg-sky-500 dark:text-slate-950 dark:hover:bg-sky-400"
            >
              <Download className="h-4 w-4 shrink-0" />
              <span>Download as Colon CSV</span>
            </button>
          </div>

          {/* Tab Content */}
          <div className="p-5">
            {activeTab === 'editor' && (() => {
              const CARDS_PER_PAGE = 50;
              const filteredCards = cards.filter((card) => {
                if (styleFilter === 'all') return true;
                const style = card.cardStyle ?? 'descriptive';
                return style === styleFilter;
              });
              const totalPages = Math.max(1, Math.ceil(filteredCards.length / CARDS_PER_PAGE));
              const safePage = Math.min(editorPage, totalPages - 1);
              const pageStart = safePage * CARDS_PER_PAGE;
              const visibleCards = filteredCards.slice(pageStart, pageStart + CARDS_PER_PAGE);

              return (
                <div className="space-y-3">
                  {/* Style Filter Pills & Pagination */}
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(
                        [
                          { id: 'all', label: `All (${cards.length})` },
                          {
                            id: 'one_word',
                            label: `One-Word (${cards.filter((c) => c.cardStyle === 'one_word').length})`,
                          },
                          {
                            id: 'fill_blank',
                            label: `Fill-in-Blank (${cards.filter((c) => c.cardStyle === 'fill_blank').length})`,
                          },
                          {
                            id: 'descriptive',
                            label: `Descriptive (${cards.filter((c) => !c.cardStyle || c.cardStyle === 'descriptive').length})`,
                          },
                        ] as const
                      ).map((pill) => (
                        <button
                          key={pill.id}
                          type="button"
                          onClick={() => {
                            setStyleFilter(pill.id);
                            setEditorPage(0);
                          }}
                          className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${styleFilter === pill.id
                            ? 'bg-sky-100 text-sky-800 dark:bg-sky-950/70 dark:text-sky-300'
                            : 'bg-slate-100 text-slate-600 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-400 dark:hover:bg-slate-700'
                            }`}
                        >
                          {pill.label}
                        </button>
                      ))}
                    </div>

                    {totalPages > 1 && (
                      <div className="flex items-center gap-1.5 text-xs">
                        <button
                          type="button"
                          disabled={safePage === 0}
                          onClick={() => setEditorPage((p) => Math.max(0, p - 1))}
                          className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          Prev
                        </button>
                        <span className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                          {safePage + 1}/{totalPages}
                        </span>
                        <button
                          type="button"
                          disabled={safePage >= totalPages - 1}
                          onClick={() => setEditorPage((p) => Math.min(totalPages - 1, p + 1))}
                          className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                        >
                          Next
                        </button>
                      </div>
                    )}
                  </div>

                  {visibleCards.map((card, index) => {
                    const style = card.cardStyle ?? 'descriptive';
                    const styleLabel =
                      style === 'one_word'
                        ? 'One-Word'
                        : style === 'fill_blank'
                          ? 'Fill Blank'
                          : 'Descriptive';
                    const styleBadgeClass =
                      style === 'one_word'
                        ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/70 dark:text-amber-300'
                        : style === 'fill_blank'
                          ? 'bg-violet-100 text-violet-800 dark:bg-violet-950/70 dark:text-violet-300'
                          : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/70 dark:text-emerald-300';

                    return (
                      <div
                        key={card.id}
                        className="grid gap-3 rounded-xl border border-slate-200/90 bg-slate-50/50 p-3.5 dark:border-slate-800 dark:bg-slate-900/50 sm:grid-cols-[84px_1fr_1fr_130px_32px] sm:items-start"
                      >
                        <div className="flex items-center gap-1.5 pt-1">
                          <span className="font-mono text-xs font-semibold text-slate-400 dark:text-slate-500">
                            {pageStart + index + 1}
                          </span>
                          <span
                            className={`rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${styleBadgeClass}`}
                          >
                            {styleLabel}
                          </span>
                        </div>

                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400 sm:hidden">
                            Front
                          </label>
                          <textarea
                            rows={2}
                            value={card.front}
                            onChange={(e) => handleUpdateCard(card.id, 'front', e.target.value)}
                            placeholder="Front prompt"
                            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                          />
                        </div>

                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400 sm:hidden">
                            Back
                          </label>
                          <textarea
                            rows={2}
                            value={card.back}
                            onChange={(e) => handleUpdateCard(card.id, 'back', e.target.value)}
                            placeholder="Back answer"
                            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs text-slate-900 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-100"
                          />
                        </div>

                        <div>
                          <label className="mb-1 block text-[11px] font-medium text-slate-500 dark:text-slate-400 sm:hidden">
                            Tags
                          </label>
                          <input
                            type="text"
                            value={card.tags}
                            onChange={(e) => handleUpdateCard(card.id, 'tags', e.target.value)}
                            placeholder="Tags (optional)"
                            className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-700 focus:border-sky-500 focus:outline-none dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
                          />
                        </div>

                        <button
                          type="button"
                          onClick={() => handleDeleteCard(card.id)}
                          aria-label="Delete card"
                          className="flex h-8 w-8 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-rose-50 hover:text-rose-600 dark:hover:bg-rose-950/60 dark:hover:text-rose-400"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    );
                  })}

                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={handleAddManualCard}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-dashed border-slate-300 px-3.5 py-2 text-xs font-semibold text-slate-600 transition-colors hover:border-sky-400 hover:text-sky-700 dark:border-slate-700 dark:text-slate-400 dark:hover:border-sky-600 dark:hover:text-sky-300"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>Add Card</span>
                    </button>
                    <button
                      type="button"
                      disabled={isGenerating || isGeneratingMore}
                      onClick={() => void handleGenerateMoreCards()}
                      className="inline-flex items-center gap-1.5 rounded-xl border border-sky-200 bg-sky-50 px-3.5 py-2 text-xs font-semibold text-sky-700 transition-colors hover:bg-sky-100 disabled:cursor-not-allowed disabled:opacity-50 dark:border-sky-800 dark:bg-sky-950/60 dark:text-sky-300 dark:hover:bg-sky-900/60"
                    >
                      {isGeneratingMore ? (
                        <>
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          <span>Generating Unique Cards...</span>
                        </>
                      ) : (
                        <>
                          <Sparkles className="h-3.5 w-3.5" />
                          <span>Generate More Cards ({activeDensityMeta.moreRange})</span>
                        </>
                      )}
                    </button>
                  </div>
                </div>
              );
            })()}

            {activeTab === 'topics' && (
              <TopicsRecallView topics={topicRecalls} />
            )}

            {activeTab === 'colon_csv' && (
              <div>
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Ready for Anki Desktop import (File → Import, separator auto-detected via{' '}
                    <code className="font-mono">#separator:colon</code>).
                  </p>
                  <button
                    type="button"
                    data-testid="tab-download-colon-csv"
                    onClick={() => {
                      exportAnkiCardsToColonCsv(cards, deckName || 'CliniDeck', defaultTags);
                      onNotify('Downloaded Anki colon-separated CSV.');
                    }}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-3.5 py-2 text-xs font-semibold text-white shadow-xs transition-colors hover:bg-sky-700 dark:bg-sky-500 dark:text-slate-950 dark:hover:bg-sky-400"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>Download Colon CSV</span>
                  </button>
                </div>
                <pre className="max-h-[420px] overflow-auto rounded-xl border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-emerald-300 dark:border-slate-800">
                  {colonCsvPreview}
                </pre>
              </div>
            )}

            {activeTab === 'standard_csv' && (
              <div>
                <p className="mb-2 text-xs text-slate-500 dark:text-slate-400">
                  Standard RFC-4180 comma-separated CSV (Notetype, Deck, Front, Back, Tags).
                </p>
                <pre className="max-h-[420px] overflow-auto rounded-xl border border-slate-200 bg-slate-950 p-4 font-mono text-xs leading-relaxed text-sky-300 dark:border-slate-800">
                  {standardCsvPreview}
                </pre>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
