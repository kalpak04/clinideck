import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnkiCardItem, SavedAnkiDeck, StudyDeck } from '../../src/types/study';

// In-memory Firestore store for testing cloudSync CRUD, chunking, and user isolation
const mockStore = new Map<string, Record<string, unknown>>();
let mockCurrentUser: {
  uid: string;
  email: string | null;
  getIdToken?: () => Promise<string>;
  getIdTokenResult: () => Promise<{ claims: Record<string, unknown> }>;
} | null = null;
let mockServerAdminResponse = false;

vi.mock('../../src/utils/firebase', () => ({
  getFirebaseServices: () => ({
    app: {},
    auth: {
      get currentUser() {
        return mockCurrentUser;
      },
    },
    db: { __mock: true },
    googleProvider: {},
  }),
  checkAdminStatusServerSide: async () => mockServerAdminResponse,
}));

vi.mock('firebase/firestore', () => {
  const doc = (_db: unknown, ...segments: string[]) => ({
    path: segments.join('/'),
    id: segments[segments.length - 1],
  });
  const collection = (_db: unknown, ...segments: string[]) => ({
    path: segments.join('/'),
  });
  const query = (colRef: { path: string }, ..._constraints: unknown[]) => colRef;
  const orderBy = (field: string, dir: string) => ({ field, dir });

  const getDoc = async (ref: { path: string }) => {
    const data = mockStore.get(ref.path);
    return {
      exists: () => Boolean(data),
      id: ref.path.split('/').pop(),
      data: () => data,
    };
  };

  const getDocs = async (colRef: { path: string }) => {
    const prefix = `${colRef.path}/`;
    const docs: Array<{ id: string; ref: { path: string }; data: () => Record<string, unknown> }> = [];
    for (const [k, v] of mockStore.entries()) {
      if (k.startsWith(prefix)) {
        const rest = k.slice(prefix.length);
        if (!rest.includes('/')) {
          docs.push({
            id: rest,
            ref: { path: k },
            data: () => v,
          });
        }
      }
    }
    docs.sort((a, b) => {
      const ai = Number(a.data().chunkIndex ?? 0);
      const bi = Number(b.data().chunkIndex ?? 0);
      return ai - bi;
    });
    return {
      docs,
      forEach: (cb: (d: (typeof docs)[number]) => void) => docs.forEach(cb),
    };
  };

  const setDoc = async (
    ref: { path: string },
    data: Record<string, unknown>,
    opts?: { merge?: boolean }
  ) => {
    if (opts?.merge && mockStore.has(ref.path)) {
      mockStore.set(ref.path, { ...mockStore.get(ref.path), ...data });
    } else {
      mockStore.set(ref.path, data);
    }
  };

  const deleteDoc = async (ref: { path: string }) => {
    mockStore.delete(ref.path);
  };

  const writeBatch = () => {
    const ops: Array<() => void> = [];
    return {
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        ops.push(() => mockStore.set(ref.path, data));
      },
      delete: (ref: { path: string }) => {
        ops.push(() => mockStore.delete(ref.path));
      },
      commit: async () => {
        ops.forEach((op) => op());
      },
    };
  };

  return {
    collection,
    deleteDoc,
    doc,
    getDoc,
    getDocs,
    orderBy,
    query,
    setDoc,
    writeBatch,
  };
});

import {
  checkUserIsAdmin,
  deleteAnkiDeckFromCloud,
  deleteStudyDeckFromCloud,
  fetchAnkiDecksFromCloud,
  fetchStudyDecksFromCloud,
  mergeAnkiDecks,
  mergeStudyDecks,
  syncAnkiDeckToCloud,
  syncStudyDeckToCloud,
  upsertUserProfileInCloud,
} from '../../src/utils/cloudSync';

function makeStudyDeck(id: string, cardCount: number, createdAt: string): StudyDeck {
  return {
    id,
    title: `Deck ${id}`,
    fileName: `${id}.pdf`,
    subject: 'Medicine',
    createdAt,
    summary: '',
    keyTopics: [],
    flashcards: Array.from({ length: cardCount }, (_, i) => ({
      id: `${id}_fc_${i}`,
      format: 'exam_one_liner',
      topic: 'Topic',
      front: `Q${i}`,
      back: `A${i}`,
      clinicalPearl: '',
      confidence: 'unseen',
      starred: false,
    })),
    qaItems: [],
    mcqs: [],
    quizHistory: [],
  };
}

function makeAnkiCards(count: number): AnkiCardItem[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `card_${i}`,
    noteType: 'Basic',
    deckName: 'Test Anki',
    front: `Front ${i}`,
    back: `Back ${i}`,
    tags: 'tag1',
    cardStyle: 'one_word',
  }));
}

function makeAnkiDeck(id: string, updatedAt: string, cardCount = 0): SavedAnkiDeck {
  return {
    id,
    deckName: `Anki ${id}`,
    defaultTags: '',
    cards: makeAnkiCards(cardCount),
    topicRecalls: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
  };
}

describe('cloudSync merge helpers & Firestore synchronization', () => {
  beforeEach(() => {
    mockStore.clear();
    mockCurrentUser = null;
    mockServerAdminResponse = false;
  });

  it('merges local-only and cloud-only study decks and resolves duplicates by item count', () => {
    const local = [
      makeStudyDeck('shared', 5, '2026-01-02T00:00:00.000Z'),
      makeStudyDeck('local_only', 2, '2026-01-03T00:00:00.000Z'),
    ];
    const cloud = [
      makeStudyDeck('shared', 3, '2026-01-02T00:00:00.000Z'),
      makeStudyDeck('cloud_only', 4, '2026-01-04T00:00:00.000Z'),
    ];

    const { merged, toUpload } = mergeStudyDecks(local, cloud);
    expect(merged.map((d) => d.id)).toEqual(['cloud_only', 'local_only', 'shared']);
    expect(merged.find((d) => d.id === 'shared')?.flashcards).toHaveLength(5);
    expect(toUpload.map((d) => d.id).sort()).toEqual(['local_only', 'shared']);
  });

  it('restores cloud-only decks when local is empty and keeps cloud copy when cloud has more items', () => {
    const cloudDeck = makeStudyDeck('d_cloud', 8, '2026-01-05T00:00:00.000Z');
    const localSmaller = makeStudyDeck('d_cloud', 2, '2026-01-05T00:00:00.000Z');

    const restored = mergeStudyDecks([], [cloudDeck]);
    expect(restored.merged).toHaveLength(1);
    expect(restored.toUpload).toHaveLength(0);

    const dedup = mergeStudyDecks([localSmaller], [cloudDeck]);
    expect(dedup.merged[0].flashcards).toHaveLength(8);
    expect(dedup.toUpload).toHaveLength(0);
  });

  it('preserves pending local edits (ratings/stars/renames) over stale cloud copies even with equal card count', () => {
    const cloudDeck = {
      ...makeStudyDeck('d_rated', 2, '2026-01-05T00:00:00.000Z'),
      updatedAt: '2026-01-05T01:00:00.000Z',
    };
    const localEdited = {
      ...makeStudyDeck('d_rated', 2, '2026-01-05T00:00:00.000Z'),
      title: 'Offline Renamed Deck',
      updatedAt: '2026-01-05T02:00:00.000Z',
    };
    localEdited.flashcards[0].confidence = 'mastered';
    localEdited.flashcards[0].starred = true;

    const { merged, toUpload } = mergeStudyDecks(
      [localEdited],
      [cloudDeck],
      new Set(['d_rated'])
    );
    expect(merged[0].title).toBe('Offline Renamed Deck');
    expect(merged[0].flashcards[0].confidence).toBe('mastered');
    expect(toUpload.map((d) => d.id)).toEqual(['d_rated']);
  });

  it('merges Anki decks by newest updatedAt timestamp', () => {
    const local = [
      makeAnkiDeck('a1', '2026-02-01T00:00:00.000Z'),
      makeAnkiDeck('a2', '2026-02-05T00:00:00.000Z'),
    ];
    const cloud = [
      makeAnkiDeck('a1', '2026-02-03T00:00:00.000Z'),
      makeAnkiDeck('a3', '2026-02-04T00:00:00.000Z'),
    ];

    const { merged, toUpload } = mergeAnkiDecks(local, cloud);
    expect(merged.map((d) => d.id)).toEqual(['a2', 'a3', 'a1']);
    expect(merged.find((d) => d.id === 'a1')?.updatedAt).toBe('2026-02-03T00:00:00.000Z');
    expect(toUpload.map((d) => d.id)).toEqual(['a2']);
  });

  it('syncs, fetches, and deletes StudyDecks per-user with strict user path isolation', async () => {
    const deckA = makeStudyDeck('deck_a', 3, '2026-02-01T00:00:00.000Z');
    const deckB = makeStudyDeck('deck_b', 4, '2026-02-02T00:00:00.000Z');

    await syncStudyDeckToCloud('uid_alice', deckA);
    await syncStudyDeckToCloud('uid_bob', deckB);

    const aliceDecks = await fetchStudyDecksFromCloud('uid_alice');
    const bobDecks = await fetchStudyDecksFromCloud('uid_bob');
    expect(aliceDecks.map((d) => d.id)).toEqual(['deck_a']);
    expect(bobDecks.map((d) => d.id)).toEqual(['deck_b']);

    await deleteStudyDeckFromCloud('uid_alice', 'deck_a');
    expect(await fetchStudyDecksFromCloud('uid_alice')).toEqual([]);
    expect((await fetchStudyDecksFromCloud('uid_bob')).map((d) => d.id)).toEqual(['deck_b']);
  });

  it('chunks large Anki decks (>250 cards), cleans stale chunks on shrink, and deletes cleanly', async () => {
    const bigDeck = makeAnkiDeck('anki_big', '2026-02-10T00:00:00.000Z', 520);
    await syncAnkiDeckToCloud('uid_alice', bigDeck);

    // 520 cards -> 3 chunks (250 + 250 + 20)
    expect(mockStore.has('users/uid_alice/ankiDecks/anki_big/chunks/chunk_0')).toBe(true);
    expect(mockStore.has('users/uid_alice/ankiDecks/anki_big/chunks/chunk_1')).toBe(true);
    expect(mockStore.has('users/uid_alice/ankiDecks/anki_big/chunks/chunk_2')).toBe(true);

    const fetched = await fetchAnkiDecksFromCloud('uid_alice');
    expect(fetched).toHaveLength(1);
    expect(fetched[0].cards).toHaveLength(520);

    // Shrink to 120 cards -> stale chunk_1 & chunk_2 must be deleted
    const shrunk = { ...bigDeck, cards: makeAnkiCards(120), updatedAt: '2026-02-11T00:00:00.000Z' };
    await syncAnkiDeckToCloud('uid_alice', shrunk);
    expect(mockStore.has('users/uid_alice/ankiDecks/anki_big/chunks/chunk_0')).toBe(true);
    expect(mockStore.has('users/uid_alice/ankiDecks/anki_big/chunks/chunk_1')).toBe(false);
    expect(mockStore.has('users/uid_alice/ankiDecks/anki_big/chunks/chunk_2')).toBe(false);

    await deleteAnkiDeckFromCloud('uid_alice', 'anki_big');
    expect(await fetchAnkiDecksFromCloud('uid_alice')).toEqual([]);
  });

  it('checks admin privileges via server-side /api/admin/status, custom claim, and admins/{uid} doc, and upserts profile', async () => {
    // Primary path: verified ID token delegates to server-side /api/admin/status
    mockServerAdminResponse = true;
    mockCurrentUser = {
      uid: 'u1',
      email: 'lead@clinideck.test',
      getIdToken: async () => 'signed-token-u1',
      getIdTokenResult: async () => ({ claims: {} }),
    };
    expect(await checkUserIsAdmin('u1', 'LEAD@clinideck.test')).toBe(true);

    mockServerAdminResponse = false;
    expect(await checkUserIsAdmin('u1', 'LEAD@clinideck.test')).toBe(false);

    // Fallback when getIdToken is unavailable: custom claim or admins/{uid} doc
    mockCurrentUser = {
      uid: 'u2',
      email: 'regular@clinideck.test',
      getIdTokenResult: async () => ({ claims: { admin: true } }),
    };
    expect(await checkUserIsAdmin('u2', 'regular@clinideck.test')).toBe(true);

    mockCurrentUser = {
      uid: 'u3',
      email: 'regular@clinideck.test',
      getIdTokenResult: async () => ({ claims: {} }),
    };
    expect(await checkUserIsAdmin('u3', 'regular@clinideck.test')).toBe(false);

    mockStore.set('admins/u3', { role: 'admin' });
    expect(await checkUserIsAdmin('u3', 'regular@clinideck.test')).toBe(true);

    await upsertUserProfileInCloud('u3', 'regular@clinideck.test', 'Dr. Test');
    expect(mockStore.get('users/u3')).toMatchObject({
      email: 'regular@clinideck.test',
      displayName: 'Dr. Test',
    });
  });
});
