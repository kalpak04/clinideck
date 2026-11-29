import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import type { AnkiCardItem, SavedAnkiDeck, StudyDeck } from '../types/study';
import { getFirebaseServices, checkAdminStatusServerSide } from './firebase';

const ANKI_CHUNK_SIZE = 250;

function stripUndefined<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}

export async function syncStudyDeckToCloud(uid: string, deck: StudyDeck): Promise<void> {
  const services = getFirebaseServices();
  if (!services) return;
  const ref = doc(services.db, 'users', uid, 'studyDecks', deck.id);
  const payload = stripUndefined({
    ...deck,
    updatedAt: new Date().toISOString(),
  });
  await setDoc(ref, payload, { merge: true });
}

export async function deleteStudyDeckFromCloud(uid: string, deckId: string): Promise<void> {
  const services = getFirebaseServices();
  if (!services) return;
  const ref = doc(services.db, 'users', uid, 'studyDecks', deckId);
  await deleteDoc(ref);
}

export async function fetchStudyDecksFromCloud(uid: string): Promise<StudyDeck[]> {
  const services = getFirebaseServices();
  if (!services) return [];
  const colRef = collection(services.db, 'users', uid, 'studyDecks');
  const snap = await getDocs(colRef);
  const list: StudyDeck[] = [];
  snap.forEach((d) => {
    const data = d.data() as StudyDeck;
    if (data && data.id && data.title) {
      list.push(data);
    }
  });
  return list.sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
}

export async function syncAnkiDeckToCloud(uid: string, deck: SavedAnkiDeck): Promise<void> {
  const services = getFirebaseServices();
  if (!services) return;
  const { db } = services;

  const chunks: AnkiCardItem[][] = [];
  for (let i = 0; i < deck.cards.length; i += ANKI_CHUNK_SIZE) {
    chunks.push(deck.cards.slice(i, i + ANKI_CHUNK_SIZE));
  }

  const deckRef = doc(db, 'users', uid, 'ankiDecks', deck.id);
  const metaPayload = stripUndefined({
    id: deck.id,
    deckName: deck.deckName,
    defaultTags: deck.defaultTags,
    cardCount: deck.cards.length,
    chunkCount: chunks.length,
    topicRecalls: deck.topicRecalls ?? [],
    createdAt: deck.createdAt,
    updatedAt: deck.updatedAt,
  });

  // Check existing chunks so we can remove any leftover chunks if deck shrank
  const chunksColRef = collection(db, 'users', uid, 'ankiDecks', deck.id, 'chunks');
  const existingChunksSnap = await getDocs(chunksColRef);

  const batch = writeBatch(db);
  batch.set(deckRef, metaPayload);

  chunks.forEach((cardsSlice, idx) => {
    const chunkRef = doc(db, 'users', uid, 'ankiDecks', deck.id, 'chunks', `chunk_${idx}`);
    batch.set(
      chunkRef,
      stripUndefined({
        chunkIndex: idx,
        cards: cardsSlice,
      })
    );
  });

  existingChunksSnap.forEach((existingDoc) => {
    const idx = Number.parseInt(existingDoc.id.replace('chunk_', ''), 10);
    if (!Number.isFinite(idx) || idx >= chunks.length) {
      batch.delete(existingDoc.ref);
    }
  });

  await batch.commit();
}

export async function deleteAnkiDeckFromCloud(uid: string, deckId: string): Promise<void> {
  const services = getFirebaseServices();
  if (!services) return;
  const { db } = services;

  const chunksColRef = collection(db, 'users', uid, 'ankiDecks', deckId, 'chunks');
  const chunksSnap = await getDocs(chunksColRef);

  const batch = writeBatch(db);
  chunksSnap.forEach((c) => batch.delete(c.ref));
  batch.delete(doc(db, 'users', uid, 'ankiDecks', deckId));
  await batch.commit();
}

export async function fetchAnkiDecksFromCloud(uid: string): Promise<SavedAnkiDeck[]> {
  const services = getFirebaseServices();
  if (!services) return [];
  const { db } = services;

  const colRef = collection(db, 'users', uid, 'ankiDecks');
  const snap = await getDocs(colRef);

  const decks: SavedAnkiDeck[] = [];
  for (const metaDoc of snap.docs) {
    const meta = metaDoc.data();
    const chunksColRef = collection(db, 'users', uid, 'ankiDecks', metaDoc.id, 'chunks');
    const chunksSnap = await getDocs(query(chunksColRef, orderBy('chunkIndex', 'asc')));
    const cards: AnkiCardItem[] = [];
    chunksSnap.forEach((chunkDoc) => {
      const data = chunkDoc.data();
      if (Array.isArray(data.cards)) {
        cards.push(...(data.cards as AnkiCardItem[]));
      }
    });

    decks.push({
      id: String(meta.id || metaDoc.id),
      deckName: String(meta.deckName || 'Anki Deck'),
      defaultTags: String(meta.defaultTags || ''),
      cards,
      topicRecalls: Array.isArray(meta.topicRecalls) ? meta.topicRecalls : [],
      createdAt: String(meta.createdAt || new Date().toISOString()),
      updatedAt: String(meta.updatedAt || meta.createdAt || new Date().toISOString()),
    });
  }

  return decks.sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );
}

export function mergeStudyDecks(
  local: StudyDeck[],
  cloud: StudyDeck[],
  pendingLocalIds?: Set<string>
): { merged: StudyDeck[]; toUpload: StudyDeck[] } {
  const byId = new Map<string, StudyDeck>();
  for (const d of cloud) byId.set(d.id, d);

  const toUpload: StudyDeck[] = [];
  for (const d of local) {
    const existing = byId.get(d.id);
    if (!existing) {
      byId.set(d.id, d);
      toUpload.push(d);
    } else {
      const isPending = Boolean(pendingLocalIds?.has(d.id));
      const localUpdatedMs = d.updatedAt ? new Date(d.updatedAt).getTime() : 0;
      const cloudUpdatedMs = existing.updatedAt ? new Date(existing.updatedAt).getTime() : 0;
      const localCount = d.flashcards.length + d.qaItems.length + d.mcqs.length;
      const cloudCount =
        existing.flashcards.length + existing.qaItems.length + existing.mcqs.length;
      if (isPending || (localUpdatedMs > cloudUpdatedMs && localCount >= cloudCount) || localCount > cloudCount) {
        byId.set(d.id, d);
        toUpload.push(d);
      }
    }
  }

  const merged = Array.from(byId.values()).sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
  );
  return { merged, toUpload };
}

export function mergeAnkiDecks(
  local: SavedAnkiDeck[],
  cloud: SavedAnkiDeck[]
): { merged: SavedAnkiDeck[]; toUpload: SavedAnkiDeck[] } {
  const byId = new Map<string, SavedAnkiDeck>();
  for (const d of cloud) byId.set(d.id, d);

  const toUpload: SavedAnkiDeck[] = [];
  for (const d of local) {
    const existing = byId.get(d.id);
    if (!existing) {
      byId.set(d.id, d);
      toUpload.push(d);
    } else if (new Date(d.updatedAt).getTime() > new Date(existing.updatedAt).getTime()) {
      byId.set(d.id, d);
      toUpload.push(d);
    }
  }

  const merged = Array.from(byId.values()).sort(
    (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
  );
  return { merged, toUpload };
}

export async function checkUserIsAdmin(uid: string, email?: string | null): Promise<boolean> {
  // Primary: server-side verification via /api/admin/status (no admin emails sent to client)
  const services = getFirebaseServices();
  if (services) {
    try {
      const idToken = await services.auth.currentUser?.getIdToken();
      if (idToken) {
        return await checkAdminStatusServerSide(idToken);
      }
    } catch {
      // Fall through to legacy checks
    }
  }

  // Fallback: check custom claim or Firestore admins/{uid} directly
  if (!services) return false;
  try {
    const tokenResult = await services.auth.currentUser?.getIdTokenResult();
    if (tokenResult?.claims?.admin === true) return true;
    const adminDoc = await getDoc(doc(services.db, 'admins', uid));
    return adminDoc.exists();
  } catch {
    return false;
  }
}

export async function upsertUserProfileInCloud(
  uid: string,
  email?: string | null,
  displayName?: string | null
): Promise<void> {
  const services = getFirebaseServices();
  if (!services) return;
  try {
    await setDoc(
      doc(services.db, 'users', uid),
      stripUndefined({
        email: email || undefined,
        displayName: displayName || undefined,
        updatedAt: new Date().toISOString(),
      }),
      { merge: true }
    );
  } catch {
    // Non-blocking
  }
}
