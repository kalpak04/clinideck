import { describe, expect, it, beforeEach, vi } from 'vitest';
import {
  __resetStorageDbForTest,
  clearSyncedDecksForScope,
  convertAnkiCardsToStudyDeck,
  convertStudyDeckToSavedAnkiDeck,
  exportDeckToAnkiColonCsv,
  formatAnkiColonCsv,
  formatAnkiStandardCsv,
  getStorageScope,
  getUnsyncedDecksForScope,
  GUEST_STORAGE_SCOPE,
  inferAnkiCardStyle,
  isLegacyAnkiStudyDeck,
  loadAnkiDecksFromDb,
  loadDecksFromDb,
  markDeckSyncStatusInDb,
  parseImportedDeckJson,
  sanitizeAnkiColonField,
  saveAnkiDeckToDb,
  saveDeckToDb,
} from '../../src/utils/storage';
import type { AnkiCardItem, SavedAnkiDeck, StudyDeck } from '../../src/types/study';

describe('storage & Anki CSV utilities', () => {
  beforeEach(() => {
    localStorage.clear();
    __resetStorageDbForTest();
  });

  describe('sanitizeAnkiColonField & CSV formatting', () => {
    it('strips colons, arrows, and newlines safely', () => {
      expect(sanitizeAnkiColonField('Line 1\nLine 2: A -> B → C')).toBe(
        'Line 1 Line 2; A; B; C'
      );
    });

    it('formats colon-separated Anki CSV with required header and no extra colons', () => {
      const cards: AnkiCardItem[] = [
        {
          id: '1',
          noteType: 'Basic',
          deckName: 'Dead Sea',
          front: 'Salinity: Dead Sea',
          back: '7x ocean -> 30% salt',
          tags: 'geo rapid',
        },
        {
          id: '2',
          noteType: 'Basic',
          deckName: 'Dead Sea',
          front: 'Location',
          back: 'Israel-Jordan border',
          tags: '',
        },
      ];

      const out = formatAnkiColonCsv(cards, 'Dead Sea', '');
      const lines = out.split('\n');
      expect(lines.slice(0, 5)).toEqual([
        '#separator:colon',
        '#html:true',
        '#notetype column:1',
        '#deck column:2',
        '#tags column:5',
      ]);
      expect(lines[5]).toBe('Basic:Dead Sea:Salinity; Dead Sea:7x ocean; 30% salt:geo_rapid');
      expect(lines[6]).toBe('Basic:Dead Sea:Location:Israel-Jordan border');
      // Each data row must only use colons as column delimiters (3 or 4 colons)
      expect(lines[5].split(':')).toHaveLength(5);
      expect(lines[6].split(':')).toHaveLength(4);
    });

    it('guards spreadsheet formula injection in standard CSV', () => {
      const cards: AnkiCardItem[] = [
        {
          id: '1',
          noteType: 'Basic',
          deckName: 'Test',
          front: '=HYPERLINK("http://evil")',
          back: '  +cmd_leading_space',
          tags: '@tag',
        },
      ];
      const csv = formatAnkiStandardCsv(cards, 'Test', '');
      expect(csv).toContain(`"'=HYPERLINK`);
      expect(csv).toContain(`"'  +cmd_leading_space"`);
      expect(csv).toContain(`"'@tag"`);
    });
  });

  describe('parseImportedDeckJson', () => {
    it('parses valid schemaVersion 2 wrapper and generates a fresh deck ID', () => {
      const raw = JSON.stringify({
        schemaVersion: 2,
        deck: {
          id: 'old_id',
          title: 'Neuroanatomy',
          subject: 'Anatomy',
          flashcards: [
            {
              id: 'fc1',
              format: 'clinical_vignette',
              topic: 'Cranial Nerves',
              front: 'CN VIII lesion?',
              back: 'Vertigo + SNHL',
              clinicalPearl: 'CP angle',
              confidence: 'mastered',
              starred: true,
            },
          ],
          qaItems: [],
          mcqs: [
            {
              id: 'm1',
              stem: 'Best test?',
              options: ['A', 'B', 'C', 'D'],
              correctIndex: 99, // invalid index should clamp to 0
              explanation: 'A is best',
            },
          ],
        },
      });

      const parsed = parseImportedDeckJson(raw);
      expect(parsed.id).not.toBe('old_id');
      expect(parsed.title).toBe('Neuroanatomy');
      expect(parsed.flashcards[0].confidence).toBe('mastered');
      expect(parsed.mcqs[0].correctIndex).toBe(0);
    });

    it('rejects malformed, incomplete, or empty decks', () => {
      expect(() => parseImportedDeckJson('{bad json')).toThrow();
      expect(() => parseImportedDeckJson(JSON.stringify({ foo: 'bar' }))).toThrow(
        /not a valid CliniDeck export/i
      );
      expect(() =>
        parseImportedDeckJson(
          JSON.stringify({ title: 'Empty', flashcards: [], qaItems: [], mcqs: [] })
        )
      ).toThrow(/contains no flashcards/i);
    });
  });

  describe('Anki deck classification & conversion', () => {
    it('infers one_word, fill_blank, and descriptive styles accurately', () => {
      expect(inferAnkiCardStyle('CN ___ carries taste', 'Chorda tympani')).toBe('fill_blank');
      expect(inferAnkiCardStyle('DOC for PSVT?', 'Adenosine')).toBe('one_word');
      expect(
        inferAnkiCardStyle(
          'Approach to RV MI?',
          'Avoid nitrates; give IV fluids; check V4R'
        )
      ).toBe('descriptive');
    });

    it('detects legacy Anki StudyDecks and converts cleanly', () => {
      const ankiCards: AnkiCardItem[] = [
        {
          id: 'a1',
          noteType: 'Basic',
          deckName: 'Pharma',
          front: 'Atropine blocks ___ receptors',
          back: 'Muscarinic',
          tags: 'ANS',
        },
      ];
      const studyDeck: StudyDeck = convertAnkiCardsToStudyDeck(
        ankiCards,
        'Pharma',
        'Source text'
      );
      expect(isLegacyAnkiStudyDeck(studyDeck)).toBe(true);

      const converted = convertStudyDeckToSavedAnkiDeck(studyDeck);
      expect(converted.deckName).toBe('Pharma');
      expect(converted.cards[0].cardStyle).toBe('fill_blank');
    });

    it('exports a StudyDeck as colon-separated Anki CSV with delayed mobile URL revocation', async () => {
      const studyDeck: StudyDeck = {
        id: 'd_colon',
        title: 'Cardio: Emergencies',
        fileName: 'cardio.pdf',
        subject: 'Medicine',
        createdAt: '2026-12-21T00:00:00.000Z',
        summary: '',
        keyTopics: [],
        flashcards: [
          {
            id: 'f1',
            format: 'exam_one_liner',
            topic: 'PSVT',
            front: 'DOC for PSVT: stable?',
            back: 'IV Adenosine -> rapid bolus',
            clinicalPearl: 'Flush with saline',
            confidence: 'unseen',
            starred: false,
          },
        ],
        qaItems: [],
        mcqs: [],
        quizHistory: [],
      };

      const capturedBlobs: Blob[] = [];
      const capturedDownloads: string[] = [];
      const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation((obj: Blob | MediaSource) => {
        capturedBlobs.push(obj as Blob);
        return 'blob:mock-colon';
      });
      const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      const clickSpy = vi
        .spyOn(HTMLAnchorElement.prototype, 'click')
        .mockImplementation(function (this: HTMLAnchorElement) {
          capturedDownloads.push(this.download);
        });
      const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

      try {
        exportDeckToAnkiColonCsv(studyDeck);
        expect(capturedDownloads).toEqual(['cardio-emergencies-anki-colon.csv']);
        expect(capturedBlobs).toHaveLength(1);
        expect(capturedBlobs[0].type).toBe('text/csv;charset=utf-8');
        const text = await capturedBlobs[0].text();
        expect(text.startsWith('#separator:colon\n')).toBe(true);
        expect(text).toContain('Basic:Cardio; Emergencies:DOC for PSVT; stable?:IV Adenosine; rapid bolus');
        expect(setTimeoutSpy.mock.calls.some((args) => args[1] === 60_000)).toBe(true);
      } finally {
        createUrlSpy.mockRestore();
        revokeUrlSpy.mockRestore();
        clickSpy.mockRestore();
        setTimeoutSpy.mockRestore();
      }
    });
  });

  describe('IndexedDB unavailable fallback & legacy migration', () => {
    it('falls back to legacy localStorage when IndexedDB is unavailable', async () => {
      const sample: StudyDeck = {
        id: 'legacy_1',
        title: 'Legacy Deck',
        fileName: 'legacy.pdf',
        subject: 'Medicine',
        createdAt: '2026-01-01T00:00:00.000Z',
        summary: '',
        keyTopics: [],
        flashcards: [],
        qaItems: [],
        mcqs: [],
        quizHistory: [],
      };
      localStorage.setItem('clinideck_decks_v1', JSON.stringify([sample]));
      const loaded = await loadDecksFromDb();
      expect(loaded).toHaveLength(1);
      expect(loaded[0].id).toBe('legacy_1');
    });

    it('returns empty array when stored localStorage JSON is corrupted', async () => {
      localStorage.setItem('clinideck_decks_v1', '{broken-json');
      const loaded = await loadDecksFromDb();
      expect(loaded).toEqual([]);
    });
  });

  describe('Priority 5: Owner-scoped storage isolation & unsynced data preservation', () => {
    const makeDeck = (id: string, title: string): StudyDeck => ({
      id,
      title,
      fileName: `${id}.pdf`,
      subject: 'Medicine',
      createdAt: '2026-11-29T10:00:00.000Z',
      summary: '',
      keyTopics: [],
      flashcards: [],
      qaItems: [],
      mcqs: [],
      quizHistory: [],
    });

    const makeAnki = (id: string, deckName: string): SavedAnkiDeck => ({
      id,
      deckName,
      defaultTags: '',
      cards: [],
      topicRecalls: [],
      createdAt: '2026-11-29T10:00:00.000Z',
      updatedAt: '2026-11-29T10:00:00.000Z',
    });

    it('isolates decks across guest, user:alice, and user:bob scopes', async () => {
      const aliceScope = getStorageScope('alice_uid');
      const bobScope = getStorageScope('bob_uid');

      await saveDeckToDb(makeDeck('guest_d', 'Guest Study'), GUEST_STORAGE_SCOPE, { syncPending: true });
      await saveDeckToDb(makeDeck('alice_d', 'Alice Study'), aliceScope, { syncPending: true });
      await saveDeckToDb(makeDeck('bob_d', 'Bob Study'), bobScope, { syncPending: false });

      expect((await loadDecksFromDb(GUEST_STORAGE_SCOPE)).map((d) => d.id)).toEqual(['guest_d']);
      expect((await loadDecksFromDb(aliceScope)).map((d) => d.id)).toEqual(['alice_d']);
      expect((await loadDecksFromDb(bobScope)).map((d) => d.id)).toEqual(['bob_d']);
    });

    it('clearSyncedDecksForScope deletes synced decks while preserving unsynced study & Anki materials', async () => {
      const aliceScope = getStorageScope('alice_uid');

      await saveDeckToDb(makeDeck('d_synced', 'Synced Deck'), aliceScope, { syncPending: false });
      await saveDeckToDb(makeDeck('d_pending', 'Unsynced Deck'), aliceScope, { syncPending: true });
      await saveAnkiDeckToDb(makeAnki('a_synced', 'Synced Anki'), aliceScope, { syncPending: false });
      await saveAnkiDeckToDb(makeAnki('a_pending', 'Unsynced Anki'), aliceScope, { syncPending: true });

      const beforeUnsynced = await getUnsyncedDecksForScope(aliceScope);
      expect(beforeUnsynced.totalUnsynced).toBe(2);

      const summary = await clearSyncedDecksForScope(aliceScope);
      expect(summary.clearedCount).toBe(2);
      expect(summary.preservedUnsyncedCount).toBe(2);

      // Unsynced decks MUST survive cleanup; synced decks MUST be cleared
      expect((await loadDecksFromDb(aliceScope)).map((d) => d.id)).toEqual(['d_pending']);
      expect((await loadAnkiDecksFromDb(aliceScope)).map((a) => a.id)).toEqual(['a_pending']);

      // Once cloud sync finally succeeds, marking syncPending=false lets cleanup remove it
      await markDeckSyncStatusInDb('study', 'd_pending', aliceScope, false);
      const afterMark = await getUnsyncedDecksForScope(aliceScope);
      expect(afterMark.totalUnsynced).toBe(1);
    });
  });
});
