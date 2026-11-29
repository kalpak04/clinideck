import { test, expect } from '@playwright/test';
import { createTestPdfBuffer } from '../fixtures/mockData';

test.describe('API Validation & Security Audit', () => {
  test('GET /api/health returns ok: true and security headers', async ({ request }) => {
    const res = await request.get('/api/health');
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(res.headers()['x-content-type-options']).toBe('nosniff');
  });

  test('GET /api/public-config never leaks server-only secrets or admin email lists', async ({
    request,
  }) => {
    const res = await request.get('/api/public-config');
    expect(res.status()).toBe(200);
    const text = await res.text();
    const body = JSON.parse(text) as Record<string, unknown>;
    expect('adminEmails' in body).toBe(false);
    expect(text).not.toContain('GEMINI_API_KEY');
    expect(text).not.toContain('GROQ_API_KEY');
    expect(text).not.toContain('OPENROUTER_API_KEY');
    expect(text).not.toContain('gsk_');
    expect(text).not.toContain('sk-or-');
  });

  test('Admin endpoints reject unauthenticated callers', async ({ request }) => {
    const statusRes = await request.get('/api/admin/status');
    expect(statusRes.status()).toBe(401);

    const modelsRes = await request.get('/api/admin/models');
    expect([401, 403]).toContain(modelsRes.status());

    const resetRes = await request.post('/api/admin/reset-models');
    expect([401, 403]).toContain(resetRes.status());
  });

  test('Extraction and Anki endpoints validate missing and malformed payloads (400)', async ({
    request,
  }) => {
    const emptyExtract = await request.post('/api/extract', { data: {} });
    expect(emptyExtract.status()).toBe(400);

    const emptyBatch = await request.post('/api/extract-batch');
    expect(emptyBatch.status()).toBe(400);

    const invalidSigBatch = await request.post('/api/extract-batch', {
      multipart: {
        file: {
          name: 'fake.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('NOT_A_REAL_PDF_FILE'),
        },
      },
    });
    expect(invalidSigBatch.status()).toBe(400);

    const emptyAnki = await request.post('/api/anki-cards', { data: {} });
    expect(emptyAnki.status()).toBe(400);

    const invalidAnkiPdf = await request.post('/api/anki-cards', {
      multipart: {
        file: {
          name: 'fake.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('CORRUPT'),
        },
      },
    });
    expect(invalidAnkiPdf.status()).toBe(400);

    const emptyExpand = await request.post('/api/generate-more', { data: {} });
    expect(emptyExpand.status()).toBe(400);

    const emptyTopic = await request.post('/api/topic-recall', { data: {} });
    expect(emptyTopic.status()).toBe(400);
  });

  test('Rejects oversized plain-text notes over character cap (400)', async ({ request }) => {
    const hugeText = 'A'.repeat(180_500);
    const res1 = await request.post('/api/extract', { data: { notesText: hugeText } });
    expect(res1.status()).toBe(400);

    const res2 = await request.post('/api/anki-cards', { data: { text: hugeText } });
    expect(res2.status()).toBe(400);
  });

  test('Validates real PDF fixture buffer generation', async () => {
    const buf = await createTestPdfBuffer(2);
    expect(buf.subarray(0, 5).toString('latin1')).toBe('%PDF-');
  });
});
