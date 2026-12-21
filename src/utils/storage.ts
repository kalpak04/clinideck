import type {
  StudyDeck,
  ConceptFormat,
  ConfidenceLevel,
  AnkiCardItem,
  AnkiCardStyle,
  SavedAnkiDeck,
  TopicRecallItem,
} from '../types/study';

const LEGACY_LOCALSTORAGE_KEY = 'clinideck_decks_v1';
const THEME_STORAGE_KEY = 'clinideck_theme';
const IDB_NAME = 'clinideck_db';
const IDB_VERSION = 3;
const IDB_STORE = 'decks';
const IDB_ANKI_STORE = 'anki_decks';
const IDB_SCOPED_DECKS = 'scoped_decks';
const IDB_SCOPED_ANKI = 'scoped_anki_decks';
const ACTIVE_UID_KEY = 'clinideck_active_uid';
export const GUEST_STORAGE_SCOPE = 'guest';

export interface ScopedStudyDeckRecord {
  storageKey: string;
  scope: string;
  id: string;
  syncPending: boolean;
  data: StudyDeck;
}

export interface ScopedAnkiDeckRecord {
  storageKey: string;
  scope: string;
  id: string;
  syncPending: boolean;
  data: SavedAnkiDeck;
}

export function getStorageScope(uid?: string | null): string {
  const trimmed = (uid || '').trim();
  return trimmed ? `user:${trimmed}` : GUEST_STORAGE_SCOPE;
}

function makeScopedStorageKey(scope: string, id: string): string {
  return `${scope}::${id}`;
}

let dbPromise: Promise<IDBDatabase> | null = null;

export function __resetStorageDbForTest(): void {
  dbPromise = null;
}

function openDeckDatabase(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const request = indexedDB.open(IDB_NAME, IDB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(IDB_STORE)) {
        db.createObjectStore(IDB_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_ANKI_STORE)) {
        db.createObjectStore(IDB_ANKI_STORE, { keyPath: 'id' });
      }
      if (!db.objectStoreNames.contains(IDB_SCOPED_DECKS)) {
        const store = db.createObjectStore(IDB_SCOPED_DECKS, { keyPath: 'storageKey' });
        store.createIndex('scope', 'scope', { unique: false });
      }
      if (!db.objectStoreNames.contains(IDB_SCOPED_ANKI)) {
        const store = db.createObjectStore(IDB_SCOPED_ANKI, { keyPath: 'storageKey' });
        store.createIndex('scope', 'scope', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      dbPromise = null;
      reject(request.error ?? new Error('Failed to open IndexedDB'));
    };
  });
  return dbPromise;
}

function loadLegacyLocalStorageDecks(): StudyDeck[] {
  try {
    const raw = localStorage.getItem(LEGACY_LOCALSTORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as StudyDeck[]) : [];
  } catch {
    return [];
  }
}

function scopedLocalStorageDecksKey(scope: string): string {
  return `${LEGACY_LOCALSTORAGE_KEY}__${scope}`;
}

function loadScopedLocalStorageDecks(scope: string): ScopedStudyDeckRecord[] {
  try {
    const raw = localStorage.getItem(scopedLocalStorageDecksKey(scope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is ScopedStudyDeckRecord => Boolean(item && typeof item === 'object' && item.data))
      .map((item) => ({
        storageKey: item.storageKey || makeScopedStorageKey(scope, item.data.id),
        scope,
        id: item.data.id,
        syncPending: Boolean(item.syncPending),
        data: item.data,
      }));
  } catch {
    return [];
  }
}

function saveScopedLocalStorageDecks(scope: string, records: ScopedStudyDeckRecord[]): void {
  localStorage.setItem(scopedLocalStorageDecksKey(scope), JSON.stringify(records));
}

function inferLegacyMigrationScope(): string {
  try {
    const activeUid = localStorage.getItem(ACTIVE_UID_KEY);
    return getStorageScope(activeUid);
  } catch {
    return GUEST_STORAGE_SCOPE;
  }
}

async function migrateLegacyV2DecksIfNeeded(db: IDBDatabase): Promise<void> {
  if (!db.objectStoreNames.contains(IDB_STORE)) return;
  const legacyIdbDecks = await new Promise<StudyDeck[]>((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, 'readonly');
    const req = tx.objectStore(IDB_STORE).getAll();
    req.onsuccess = () => resolve((req.result as StudyDeck[]) || []);
    req.onerror = () => reject(req.error);
  }).catch(() => [] as StudyDeck[]);

  const legacyLsDecks = loadLegacyLocalStorageDecks();
  const combined = [...legacyIdbDecks, ...legacyLsDecks];
  if (combined.length === 0) return;

  const targetScope = inferLegacyMigrationScope();
  const tx = db.transaction([IDB_SCOPED_DECKS, IDB_STORE], 'readwrite');
  const scopedStore = tx.objectStore(IDB_SCOPED_DECKS);
  for (const deck of combined) {
    if (!deck || !deck.id) continue;
    scopedStore.put({
      storageKey: makeScopedStorageKey(targetScope, deck.id),
      scope: targetScope,
      id: deck.id,
      syncPending: true,
      data: deck,
    } satisfies ScopedStudyDeckRecord);
  }
  tx.objectStore(IDB_STORE).clear();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  if (legacyLsDecks.length > 0) {
    try {
      localStorage.removeItem(LEGACY_LOCALSTORAGE_KEY);
    } catch {
      // Ignore
    }
  }
}

export async function loadDeckRecordsFromDb(
  scope: string = GUEST_STORAGE_SCOPE
): Promise<ScopedStudyDeckRecord[]> {
  try {
    const db = await openDeckDatabase();
    await migrateLegacyV2DecksIfNeeded(db);

    const records = await new Promise<ScopedStudyDeckRecord[]>((resolve, reject) => {
      const tx = db.transaction(IDB_SCOPED_DECKS, 'readonly');
      const idx = tx.objectStore(IDB_SCOPED_DECKS).index('scope');
      const req = idx.getAll(scope);
      req.onsuccess = () => resolve((req.result as ScopedStudyDeckRecord[]) || []);
      req.onerror = () => reject(req.error);
    });

    return records.sort(
      (a, b) => new Date(b.data.createdAt).getTime() - new Date(a.data.createdAt).getTime()
    );
  } catch {
    // Graceful fallback if IndexedDB is blocked
    const scoped = loadScopedLocalStorageDecks(scope);
    if (scope === GUEST_STORAGE_SCOPE) {
      const legacy = loadLegacyLocalStorageDecks();
      if (legacy.length > 0) {
        const existingIds = new Set(scoped.map((r) => r.id));
        for (const d of legacy) {
          if (d?.id && !existingIds.has(d.id)) {
            scoped.push({
              storageKey: makeScopedStorageKey(scope, d.id),
              scope,
              id: d.id,
              syncPending: true,
              data: d,
            });
          }
        }
      }
    }
    return scoped.sort(
      (a, b) => new Date(b.data.createdAt).getTime() - new Date(a.data.createdAt).getTime()
    );
  }
}

export async function loadDecksFromDb(scope: string = GUEST_STORAGE_SCOPE): Promise<StudyDeck[]> {
  const records = await loadDeckRecordsFromDb(scope);
  return records.map((r) => r.data);
}

export async function saveDeckToDb(
  deck: StudyDeck,
  scope: string = GUEST_STORAGE_SCOPE,
  options?: { syncPending?: boolean }
): Promise<{ ok: boolean; error?: string }> {
  const syncPending = options?.syncPending ?? true;
  const record: ScopedStudyDeckRecord = {
    storageKey: makeScopedStorageKey(scope, deck.id),
    scope,
    id: deck.id,
    syncPending,
    data: deck,
  };
  try {
    const db = await openDeckDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_SCOPED_DECKS, 'readwrite');
      tx.objectStore(IDB_SCOPED_DECKS).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return { ok: true };
  } catch {
    try {
      const existing = loadScopedLocalStorageDecks(scope).filter((r) => r.id !== deck.id);
      saveScopedLocalStorageDecks(scope, [record, ...existing]);
      return { ok: true };
    } catch {
      return {
        ok: false,
        error: 'Could not persist study deck to local browser storage.',
      };
    }
  }
}

export async function deleteDeckFromDb(
  deckId: string,
  scope: string = GUEST_STORAGE_SCOPE
): Promise<void> {
  const storageKey = makeScopedStorageKey(scope, deckId);
  try {
    const db = await openDeckDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_SCOPED_DECKS, 'readwrite');
      tx.objectStore(IDB_SCOPED_DECKS).delete(storageKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    try {
      const next = loadScopedLocalStorageDecks(scope).filter((r) => r.id !== deckId);
      saveScopedLocalStorageDecks(scope, next);
    } catch {
      // Ignore
    }
  }
}

export function loadThemePreference(): 'light' | 'dark' {
  try {
    return localStorage.getItem(THEME_STORAGE_KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function saveThemePreference(theme: 'light' | 'dark'): void {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // Ignore storage errors in restricted contexts
  }
  if (theme === 'dark') {
    document.documentElement.classList.add('dark');
  } else {
    document.documentElement.classList.remove('dark');
  }
}

/**
 * Prevents spreadsheet formula injection (CSV injection) when exporting to Excel/Google Sheets/Anki.
 */
function sanitizeCsvCell(value: string): string {
  const clean = value.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const needsFormulaGuard = /^[\s]*[=+\-@\t]/.test(clean);
  const safe = needsFormulaGuard ? `'${clean}` : clean;
  return `"${safe.replace(/"/g, '""')}"`;
}

function triggerDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.rel = 'noopener';
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  // Delay revocation so mobile browsers (Safari/Chrome) finish reading the blob
  // before the object URL is invalidated.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'clinideck'
  );
}

export function exportDeckToAnkiCsv(deck: StudyDeck): void {
  const header = ['Front', 'Back', 'Tags'];
  const rows = deck.flashcards.map((card) => {
    const formatLabel =
      card.format === 'clinical_vignette' ? 'Clinical_Vignette' : 'Exam_One_Liner';
    const backParts = [card.back];
    if (card.clinicalPearl) {
      backParts.push(`Clinical Pearl: ${card.clinicalPearl}`);
    }
    if (card.sourceFile || card.pageNumber) {
      const ref = [card.sourceFile, card.pageNumber].filter(Boolean).join(' · ');
      backParts.push(`Source: ${ref}`);
    }
    const tags = [
      deck.subject.replace(/\s+/g, '_'),
      formatLabel,
      card.topic.replace(/\s+/g, '_'),
      card.pageNumber ? card.pageNumber.replace(/\s+/g, '_') : '',
    ]
      .filter(Boolean)
      .join(' ');
    return [
      sanitizeCsvCell(card.front),
      sanitizeCsvCell(backParts.join('\n\n')),
      sanitizeCsvCell(tags),
    ].join(',');
  });

  const csvContent = [header.join(','), ...rows].join('\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  triggerDownload(blob, `${slugify(deck.title)}-anki-flashcards.csv`);
}

export function exportDeckToJson(deck: StudyDeck): void {
  const payload = {
    schemaVersion: 2,
    exportedAt: new Date().toISOString(),
    deck,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json;charset=utf-8;',
  });
  triggerDownload(blob, `${slugify(deck.title)}-clinideck.json`);
}

const VALID_FORMATS: ConceptFormat[] = ['clinical_vignette', 'exam_one_liner'];
const VALID_CONFIDENCE: ConfidenceLevel[] = ['unseen', 'again', 'review', 'mastered'];

export function parseImportedDeckJson(rawText: string): StudyDeck {
  const parsed = JSON.parse(rawText);
  const candidate = parsed?.deck && typeof parsed.deck === 'object' ? parsed.deck : parsed;

  if (!candidate || typeof candidate !== 'object' || typeof candidate.title !== 'string') {
    throw new Error('This JSON file is not a valid CliniDeck export.');
  }

  const flashcards = Array.isArray(candidate.flashcards)
    ? candidate.flashcards
        .filter((c: unknown): c is Record<string, unknown> => Boolean(c && typeof c === 'object'))
        .map((c: Record<string, unknown>, idx: number) => ({
          id: typeof c.id === 'string' ? c.id : `fc_imp_${Date.now()}_${idx}`,
          format: VALID_FORMATS.includes(c.format as ConceptFormat)
            ? (c.format as ConceptFormat)
            : 'exam_one_liner',
          topic: String(c.topic || 'General').trim(),
          front: String(c.front || '').trim(),
          back: String(c.back || '').trim(),
          clinicalPearl: String(c.clinicalPearl || '').trim(),
          confidence: VALID_CONFIDENCE.includes(c.confidence as ConfidenceLevel)
            ? (c.confidence as ConfidenceLevel)
            : 'unseen',
          starred: Boolean(c.starred),
          sourceFile: typeof c.sourceFile === 'string' ? c.sourceFile : undefined,
          pageNumber: typeof c.pageNumber === 'string' ? c.pageNumber : undefined,
        }))
        .filter((c: { front: string; back: string }) => c.front && c.back)
    : [];

  const qaItems = Array.isArray(candidate.qaItems)
    ? candidate.qaItems
        .filter((q: unknown): q is Record<string, unknown> => Boolean(q && typeof q === 'object'))
        .map((q: Record<string, unknown>, idx: number) => ({
          id: typeof q.id === 'string' ? q.id : `qa_imp_${Date.now()}_${idx}`,
          format: VALID_FORMATS.includes(q.format as ConceptFormat)
            ? (q.format as ConceptFormat)
            : 'exam_one_liner',
          topic: String(q.topic || 'General').trim(),
          question: String(q.question || '').trim(),
          answer: String(q.answer || '').trim(),
          highYieldClue: String(q.highYieldClue || '').trim(),
          revised: Boolean(q.revised),
          starred: Boolean(q.starred),
          sourceFile: typeof q.sourceFile === 'string' ? q.sourceFile : undefined,
          pageNumber: typeof q.pageNumber === 'string' ? q.pageNumber : undefined,
        }))
        .filter((q: { question: string; answer: string }) => q.question && q.answer)
    : [];

  const mcqs = Array.isArray(candidate.mcqs)
    ? candidate.mcqs
        .filter((m: unknown): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
        .map((m: Record<string, unknown>, idx: number) => {
          const opts = Array.isArray(m.options)
            ? m.options.map((o) => String(o).trim()).filter(Boolean).slice(0, 4)
            : [];
          const ci =
            typeof m.correctIndex === 'number' && m.correctIndex >= 0 && m.correctIndex < opts.length
              ? m.correctIndex
              : 0;
          return {
            id: typeof m.id === 'string' ? m.id : `mcq_imp_${Date.now()}_${idx}`,
            format: VALID_FORMATS.includes(m.format as ConceptFormat)
              ? (m.format as ConceptFormat)
              : 'clinical_vignette',
            topic: String(m.topic || 'General').trim(),
            stem: String(m.stem || '').trim(),
            options: opts,
            correctIndex: ci,
            explanation: String(m.explanation || '').trim(),
            distractorNotes: String(m.distractorNotes || '').trim(),
            starred: Boolean(m.starred),
            sourceFile: typeof m.sourceFile === 'string' ? m.sourceFile : undefined,
            pageNumber: typeof m.pageNumber === 'string' ? m.pageNumber : undefined,
          };
        })
        .filter((m: { stem: string; options: string[] }) => m.stem && m.options.length === 4)
    : [];

  if (flashcards.length === 0 && qaItems.length === 0 && mcqs.length === 0) {
    throw new Error('The imported JSON file contains no flashcards, Q&A items, or MCQs.');
  }

  return {
    id: `deck_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    title: String(candidate.title).trim(),
    fileName: String(candidate.fileName || 'Imported Deck.json'),
    subject: String(candidate.subject || 'Medical Sciences'),
    createdAt: new Date().toISOString(),
    summary: String(candidate.summary || ''),
    keyTopics: Array.isArray(candidate.keyTopics)
      ? candidate.keyTopics.map((t: unknown) => String(t).trim()).filter(Boolean)
      : [],
    flashcards,
    qaItems,
    mcqs,
    quizHistory: Array.isArray(candidate.quizHistory) ? candidate.quizHistory : [],
    sourceFiles: Array.isArray(candidate.sourceFiles) ? candidate.sourceFiles : undefined,
    extractionDensity: candidate.extractionDensity,
  };
}

/**
 * Sanitizes a field for Anki colon-separated output:
 * - Replaces colons with semicolons so Anki column parsing never breaks
 * - Removes arrow symbols (->, =>, →, ←, ↔)
 * - Collapses newlines into clean single-line text
 */
export function sanitizeAnkiColonField(value: string): string {
  return value
    .replace(/\r?\n+/g, ' ')
    .replace(/\s*(?:->|=>|[→←↔])\s*/g, '; ')
    .replace(/:/g, ';')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function formatAnkiColonCsv(
  cards: AnkiCardItem[],
  fallbackDeckName = 'CliniDeck',
  fallbackTags = ''
): string {
  const header = [
    '#separator:colon',
    '#html:true',
    '#notetype column:1',
    '#deck column:2',
    '#tags column:5',
  ];

  const rows = cards.map((card) => {
    const noteType = sanitizeAnkiColonField(card.noteType || 'Basic') || 'Basic';
    const deck = sanitizeAnkiColonField(card.deckName || fallbackDeckName) || 'CliniDeck';
    const front = sanitizeAnkiColonField(card.front);
    const back = sanitizeAnkiColonField(card.back);
    const tags = sanitizeAnkiColonField(card.tags || fallbackTags).replace(/\s+/g, '_');

    return tags
      ? `${noteType}:${deck}:${front}:${back}:${tags}`
      : `${noteType}:${deck}:${front}:${back}`;
  });

  return [...header, ...rows].join('\n');
}

export function formatAnkiStandardCsv(
  cards: AnkiCardItem[],
  fallbackDeckName = 'CliniDeck',
  fallbackTags = ''
): string {
  const header = ['Notetype', 'Deck', 'Front', 'Back', 'Tags'];
  const rows = cards.map((card) => {
    const noteType = card.noteType || 'Basic';
    const deck = card.deckName || fallbackDeckName;
    const tags = (card.tags || fallbackTags).trim();
    return [
      sanitizeCsvCell(noteType),
      sanitizeCsvCell(deck),
      sanitizeCsvCell(card.front),
      sanitizeCsvCell(card.back),
      sanitizeCsvCell(tags),
    ].join(',');
  });
  return [header.join(','), ...rows].join('\n');
}

export function exportAnkiCardsToColonCsv(
  cards: AnkiCardItem[],
  deckName: string,
  defaultTags = ''
): void {
  const content = formatAnkiColonCsv(cards, deckName, defaultTags);
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  triggerDownload(blob, `${slugify(deckName)}-anki-colon.csv`);
}

export function exportDeckToAnkiColonCsv(deck: StudyDeck): void {
  const cards: AnkiCardItem[] = deck.flashcards.map((card) => {
    const formatLabel =
      card.format === 'clinical_vignette' ? 'Clinical_Vignette' : 'Exam_One_Liner';
    const backParts = [card.back];
    if (card.clinicalPearl?.trim()) {
      backParts.push(`Pearl; ${card.clinicalPearl.trim()}`);
    }
    const tags = [deck.subject, card.topic, formatLabel]
      .filter(Boolean)
      .map((t) => sanitizeAnkiColonField(t).replace(/\s+/g, '_'))
      .join('_');
    return {
      id: card.id,
      noteType: 'Basic',
      deckName: deck.title,
      front: card.front,
      back: backParts.join(' — '),
      tags,
    };
  });
  exportAnkiCardsToColonCsv(cards, deck.title);
}

export function exportAnkiCardsToStandardCsv(
  cards: AnkiCardItem[],
  deckName: string,
  defaultTags = ''
): void {
  const content = formatAnkiStandardCsv(cards, deckName, defaultTags);
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' });
  triggerDownload(blob, `${slugify(deckName)}-anki-standard.csv`);
}

export function convertAnkiCardsToStudyDeck(
  cards: AnkiCardItem[],
  deckName: string,
  sourceText: string,
  topicRecalls?: TopicRecallItem[]
): StudyDeck {
  const cleanTitle = deckName.trim() || 'Anki Capsule Deck';
  const now = new Date().toISOString();
  const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

  return {
    id: `deck_anki_${suffix}`,
    title: cleanTitle,
    fileName: 'Anki Card Creator',
    subject: 'Anki Rapid Recall',
    createdAt: now,
    summary:
      sourceText.trim().slice(0, 240) + (sourceText.trim().length > 240 ? '...' : ''),
    keyTopics: Array.from(
      new Set([
        ...(topicRecalls ?? []).map((t) => t.topic.trim()),
        ...cards.map((c) => c.tags.trim()),
      ].filter(Boolean))
    ).slice(0, 12),
    flashcards: cards.map((card, idx) => ({
      id: `fc_anki_${suffix}_${idx}`,
      format: 'exam_one_liner',
      topic: card.tags.trim() || cleanTitle,
      front: card.front,
      back: card.back,
      clinicalPearl: '',
      confidence: 'unseen',
      starred: false,
    })),
    qaItems: [],
    mcqs: [],
    topicRecalls: topicRecalls && topicRecalls.length > 0 ? topicRecalls : undefined,
    quizHistory: [],
  };
}

const ANKI_DECKS_STORAGE_KEY = 'clinideck_anki_decks_v1';

export function inferAnkiCardStyle(front: string, back: string): AnkiCardStyle {
  if (front.includes('___')) return 'fill_blank';
  const cleanBack = back.trim();
  if (cleanBack.length <= 42 && !cleanBack.includes(';') && cleanBack.split(/\s+/).length <= 4) {
    return 'one_word';
  }
  return 'descriptive';
}

export function isLegacyAnkiStudyDeck(deck: StudyDeck): boolean {
  return deck.fileName === 'Anki Card Creator' || deck.subject === 'Anki Rapid Recall';
}

export function convertStudyDeckToSavedAnkiDeck(deck: StudyDeck): SavedAnkiDeck {
  return {
    id: deck.id.startsWith('anki_') ? deck.id : `anki_deck_${deck.id}`,
    deckName: deck.title,
    defaultTags: '',
    cards: deck.flashcards.map((fc) => ({
      id: fc.id,
      noteType: 'Basic',
      deckName: deck.title,
      front: fc.front,
      back: fc.back,
      tags: fc.topic === deck.title ? '' : fc.topic.replace(/\s+/g, '_'),
      cardStyle: inferAnkiCardStyle(fc.front, fc.back),
    })),
    topicRecalls: deck.topicRecalls ?? [],
    createdAt: deck.createdAt,
    updatedAt: deck.createdAt,
  };
}

function loadLegacyLocalAnkiDecks(): SavedAnkiDeck[] {
  try {
    const raw = localStorage.getItem(ANKI_DECKS_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as SavedAnkiDeck[]) : [];
  } catch {
    return [];
  }
}

function scopedLocalStorageAnkiKey(scope: string): string {
  return `${ANKI_DECKS_STORAGE_KEY}__${scope}`;
}

function loadScopedLocalStorageAnki(scope: string): ScopedAnkiDeckRecord[] {
  try {
    const raw = localStorage.getItem(scopedLocalStorageAnkiKey(scope));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is ScopedAnkiDeckRecord => Boolean(item && typeof item === 'object' && item.data))
      .map((item) => ({
        storageKey: item.storageKey || makeScopedStorageKey(scope, item.data.id),
        scope,
        id: item.data.id,
        syncPending: Boolean(item.syncPending),
        data: item.data,
      }));
  } catch {
    return [];
  }
}

function saveScopedLocalStorageAnki(scope: string, records: ScopedAnkiDeckRecord[]): void {
  localStorage.setItem(scopedLocalStorageAnkiKey(scope), JSON.stringify(records));
}

async function migrateLegacyV2AnkiIfNeeded(db: IDBDatabase): Promise<void> {
  if (!db.objectStoreNames.contains(IDB_ANKI_STORE)) return;
  const legacyIdbAnki = await new Promise<SavedAnkiDeck[]>((resolve, reject) => {
    const tx = db.transaction(IDB_ANKI_STORE, 'readonly');
    const req = tx.objectStore(IDB_ANKI_STORE).getAll();
    req.onsuccess = () => resolve((req.result as SavedAnkiDeck[]) || []);
    req.onerror = () => reject(req.error);
  }).catch(() => [] as SavedAnkiDeck[]);

  const legacyLsAnki = loadLegacyLocalAnkiDecks();
  const combined = [...legacyIdbAnki, ...legacyLsAnki];
  if (combined.length === 0) return;

  const targetScope = inferLegacyMigrationScope();
  const tx = db.transaction([IDB_SCOPED_ANKI, IDB_ANKI_STORE], 'readwrite');
  const scopedStore = tx.objectStore(IDB_SCOPED_ANKI);
  for (const deck of combined) {
    if (!deck || !deck.id) continue;
    scopedStore.put({
      storageKey: makeScopedStorageKey(targetScope, deck.id),
      scope: targetScope,
      id: deck.id,
      syncPending: true,
      data: deck,
    } satisfies ScopedAnkiDeckRecord);
  }
  tx.objectStore(IDB_ANKI_STORE).clear();
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  if (legacyLsAnki.length > 0) {
    try {
      localStorage.removeItem(ANKI_DECKS_STORAGE_KEY);
    } catch {
      // Ignore
    }
  }
}

export async function loadAnkiDeckRecordsFromDb(
  scope: string = GUEST_STORAGE_SCOPE
): Promise<ScopedAnkiDeckRecord[]> {
  try {
    const db = await openDeckDatabase();
    await migrateLegacyV2AnkiIfNeeded(db);

    const records = await new Promise<ScopedAnkiDeckRecord[]>((resolve, reject) => {
      const tx = db.transaction(IDB_SCOPED_ANKI, 'readonly');
      const idx = tx.objectStore(IDB_SCOPED_ANKI).index('scope');
      const req = idx.getAll(scope);
      req.onsuccess = () => resolve((req.result as ScopedAnkiDeckRecord[]) || []);
      req.onerror = () => reject(req.error);
    });

    return records.sort(
      (a, b) => new Date(b.data.updatedAt).getTime() - new Date(a.data.updatedAt).getTime()
    );
  } catch {
    const scoped = loadScopedLocalStorageAnki(scope);
    if (scope === GUEST_STORAGE_SCOPE) {
      const legacy = loadLegacyLocalAnkiDecks();
      if (legacy.length > 0) {
        const existingIds = new Set(scoped.map((r) => r.id));
        for (const d of legacy) {
          if (d?.id && !existingIds.has(d.id)) {
            scoped.push({
              storageKey: makeScopedStorageKey(scope, d.id),
              scope,
              id: d.id,
              syncPending: true,
              data: d,
            });
          }
        }
      }
    }
    return scoped.sort(
      (a, b) => new Date(b.data.updatedAt).getTime() - new Date(a.data.updatedAt).getTime()
    );
  }
}

export async function loadAnkiDecksFromDb(
  scope: string = GUEST_STORAGE_SCOPE
): Promise<SavedAnkiDeck[]> {
  const records = await loadAnkiDeckRecordsFromDb(scope);
  return records.map((r) => r.data);
}

export async function saveAnkiDeckToDb(
  deck: SavedAnkiDeck,
  scope: string = GUEST_STORAGE_SCOPE,
  options?: { syncPending?: boolean }
): Promise<void> {
  const syncPending = options?.syncPending ?? true;
  const record: ScopedAnkiDeckRecord = {
    storageKey: makeScopedStorageKey(scope, deck.id),
    scope,
    id: deck.id,
    syncPending,
    data: deck,
  };
  try {
    const db = await openDeckDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_SCOPED_ANKI, 'readwrite');
      tx.objectStore(IDB_SCOPED_ANKI).put(record);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    const existing = loadScopedLocalStorageAnki(scope).filter((r) => r.id !== deck.id);
    try {
      saveScopedLocalStorageAnki(scope, [record, ...existing]);
    } catch {
      // Ignore
    }
  }
}

export async function deleteAnkiDeckFromDb(
  deckId: string,
  scope: string = GUEST_STORAGE_SCOPE
): Promise<void> {
  const storageKey = makeScopedStorageKey(scope, deckId);
  try {
    const db = await openDeckDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(IDB_SCOPED_ANKI, 'readwrite');
      tx.objectStore(IDB_SCOPED_ANKI).delete(storageKey);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    const next = loadScopedLocalStorageAnki(scope).filter((r) => r.id !== deckId);
    try {
      saveScopedLocalStorageAnki(scope, next);
    } catch {
      // Ignore
    }
  }
}

export async function markDeckSyncStatusInDb(
  kind: 'study' | 'anki',
  deckId: string,
  scope: string,
  syncPending: boolean
): Promise<void> {
  const storeName = kind === 'study' ? IDB_SCOPED_DECKS : IDB_SCOPED_ANKI;
  const storageKey = makeScopedStorageKey(scope, deckId);
  try {
    const db = await openDeckDatabase();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      const store = tx.objectStore(storeName);
      const req = store.get(storageKey);
      req.onsuccess = () => {
        const rec = req.result as { syncPending?: boolean } | undefined;
        if (rec) {
          rec.syncPending = syncPending;
          store.put(rec);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    try {
      if (kind === 'study') {
        const records = loadScopedLocalStorageDecks(scope).map((r) =>
          r.id === deckId ? { ...r, syncPending } : r
        );
        saveScopedLocalStorageDecks(scope, records);
      } else {
        const records = loadScopedLocalStorageAnki(scope).map((r) =>
          r.id === deckId ? { ...r, syncPending } : r
        );
        saveScopedLocalStorageAnki(scope, records);
      }
    } catch {
      // Ignore
    }
  }
}

export async function getUnsyncedDecksForScope(scope: string): Promise<{
  studyDecks: StudyDeck[];
  ankiDecks: SavedAnkiDeck[];
  totalUnsynced: number;
}> {
  const [studyRecords, ankiRecords] = await Promise.all([
    loadDeckRecordsFromDb(scope),
    loadAnkiDeckRecordsFromDb(scope),
  ]);
  const studyDecks = studyRecords.filter((r) => r.syncPending).map((r) => r.data);
  const ankiDecks = ankiRecords.filter((r) => r.syncPending).map((r) => r.data);
  return {
    studyDecks,
    ankiDecks,
    totalUnsynced: studyDecks.length + ankiDecks.length,
  };
}

/**
 * Deletes only already-synced decks for the given scope (for shared-device privacy),
 * while preserving any unsynchronized decks so failed syncs or offline edits never
 * result in silent data loss.
 */
export async function clearSyncedDecksForScope(scope: string): Promise<{
  clearedCount: number;
  preservedUnsyncedCount: number;
}> {
  let clearedCount = 0;
  let preservedUnsyncedCount = 0;
  try {
    const db = await openDeckDatabase();
    const [studyRecords, ankiRecords] = await Promise.all([
      loadDeckRecordsFromDb(scope),
      loadAnkiDeckRecordsFromDb(scope),
    ]);

    const tx = db.transaction([IDB_SCOPED_DECKS, IDB_SCOPED_ANKI], 'readwrite');
    const studyStore = tx.objectStore(IDB_SCOPED_DECKS);
    const ankiStore = tx.objectStore(IDB_SCOPED_ANKI);

    for (const r of studyRecords) {
      if (r.syncPending) {
        preservedUnsyncedCount += 1;
      } else {
        studyStore.delete(r.storageKey);
        clearedCount += 1;
      }
    }
    for (const r of ankiRecords) {
      if (r.syncPending) {
        preservedUnsyncedCount += 1;
      } else {
        ankiStore.delete(r.storageKey);
        clearedCount += 1;
      }
    }

    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    try {
      const studyRecords = loadScopedLocalStorageDecks(scope);
      const ankiRecords = loadScopedLocalStorageAnki(scope);
      const keptStudy = studyRecords.filter((r) => r.syncPending);
      const keptAnki = ankiRecords.filter((r) => r.syncPending);
      clearedCount =
        studyRecords.length - keptStudy.length + (ankiRecords.length - keptAnki.length);
      preservedUnsyncedCount = keptStudy.length + keptAnki.length;
      saveScopedLocalStorageDecks(scope, keptStudy);
      saveScopedLocalStorageAnki(scope, keptAnki);
    } catch {
      // Ignore
    }
  }
  return { clearedCount, preservedUnsyncedCount };
}

export async function clearAllLocalDecksAndAnki(scope?: string): Promise<void> {
  const targetScopes = scope ? [scope] : [GUEST_STORAGE_SCOPE];
  try {
    const db = await openDeckDatabase();
    for (const s of targetScopes) {
      const [studyRecords, ankiRecords] = await Promise.all([
        loadDeckRecordsFromDb(s),
        loadAnkiDeckRecordsFromDb(s),
      ]);
      const tx = db.transaction([IDB_SCOPED_DECKS, IDB_SCOPED_ANKI], 'readwrite');
      for (const r of studyRecords) tx.objectStore(IDB_SCOPED_DECKS).delete(r.storageKey);
      for (const r of ankiRecords) tx.objectStore(IDB_SCOPED_ANKI).delete(r.storageKey);
      await new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    }
  } catch {
    // Ignore IDB errors
  }
  try {
    for (const s of targetScopes) {
      localStorage.removeItem(scopedLocalStorageDecksKey(s));
      localStorage.removeItem(scopedLocalStorageAnkiKey(s));
    }
    if (!scope) {
      localStorage.removeItem(LEGACY_LOCALSTORAGE_KEY);
      localStorage.removeItem(ANKI_DECKS_STORAGE_KEY);
    }
  } catch {
    // Ignore
  }
}
