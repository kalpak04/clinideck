// @vitest-environment node
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import type { GoogleGenAI } from '@google/genai';
import {
  __resetServerStateForTest,
  __setGeminiClientFactoryForTest,
  app,
  MODEL_POOL,
  parseGeminiJsonSafe,
} from '../../server';
import { invokeExpressApp } from '../helpers/inProcessExpress';

async function createSamplePdfBytes(pageCount = 2): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= pageCount; i++) {
    const page = doc.addPage([400, 400]);
    page.drawText(`NEET PG Notes Page ${i}: PSVT DOC is IV Adenosine.`, {
      x: 30,
      y: 350,
      size: 11,
      font,
    });
  }
  return doc.save();
}

describe('Priority 4: Gemini & PDF Server Integration (Deterministic Mocked AI)', () => {
  const originalEnv = { ...process.env };
  const originalFetch = globalThis.fetch;

  afterAll(() => {
    process.env = originalEnv;
    globalThis.fetch = originalFetch;
  });

  beforeEach(() => {
    __resetServerStateForTest();
    process.env = {
      ...originalEnv,
      AI_RATE_LIMIT_PER_MIN: '60',
      GROQ_API_KEY: '',
      OPENROUTER_API_KEY: '',
    };
  });

  afterEach(() => {
    __setGeminiClientFactoryForTest(null);
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('POST /api/extract-batch extracts structured flashcards, QAs, MCQs & topicRecalls from real PDF bytes', async () => {
    __setGeminiClientFactoryForTest(
      () =>
        ({
          models: {
            generateContent: vi.fn(async () => ({
              text: JSON.stringify({
                title: 'Cardiology Emergencies',
                subject: 'Internal Medicine',
                summary: 'Acute arrhythmias and management.',
                keyTopics: ['PSVT'],
                flashcards: [
                  {
                    format: 'exam_one_liner',
                    topic: 'PSVT',
                    pageNumber: 'p. 1',
                    front: 'Drug of choice for acute PSVT?',
                    back: 'IV Adenosine',
                    clinicalPearl: 'Give rapid IV push followed by saline flush.',
                  },
                ],
                qaItems: [
                  {
                    format: 'clinical_vignette',
                    topic: 'PSVT',
                    pageNumber: 'p. 2',
                    question: 'Next step in hemodynamically unstable PSVT?',
                    answer: 'Synchronized DC cardioversion.',
                    highYieldClue: 'Unstable -> electricity.',
                  },
                ],
                mcqs: [
                  {
                    format: 'exam_one_liner',
                    topic: 'PSVT',
                    pageNumber: 'p. 1',
                    stem: 'DOC for terminating stable narrow-complex PSVT?',
                    options: ['Verapamil', 'Adenosine', 'Amiodarone', 'Lidocaine'],
                    correctIndex: 1,
                    explanation: 'Adenosine transiently blocks AV node conduction.',
                    distractorNotes: 'Lidocaine is for ventricular arrhythmias.',
                  },
                ],
                topicRecalls: [
                  {
                    topic: 'PSVT',
                    locationOrContext: 'AV nodal reentrant tachycardia',
                    keyFacts: ['Narrow QRS regular tachycardia', 'IV Adenosine 6 mg rapid bolus'],
                    mechanismOrFunction: 'Re-entry circuit within AV node',
                    keywords: ['Adenosine', 'Vagal maneuvers'],
                    relatedKeywords: ['WPW syndrome'],
                    pageNumber: 'p. 1',
                  },
                ],
              }),
            })),
          },
        }) as unknown as GoogleGenAI
    );

    const pdfBytes = await createSamplePdfBytes(2);
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'cardio.pdf');
    form.append('sourceFile', 'cardio.pdf');
    form.append('pageList', '1,2');
    form.append('density', 'exhaustive');
    form.append('focus', 'balanced');

    const res = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/extract-batch',
      body: form,
    });
    expect(res.status).toBe(200);
    expect(res.body.title).toBe('Cardiology Emergencies');
    expect(res.body.modelUsed).toBe('gemini-2.5-flash');
    expect((res.body.flashcards as Array<Record<string, unknown>>)[0].sourceFile).toBe('cardio.pdf');
    expect((res.body.mcqs as Array<Record<string, unknown>>)[0].correctIndex).toBe(1);
    expect((res.body.topicRecalls as Array<unknown>).length).toBe(1);
  });

  it('rotates across model pool on HTTP 429 and HTTP 500/503 errors without dropping request', async () => {
    const calledModels: string[] = [];
    __setGeminiClientFactoryForTest(
      () =>
        ({
          models: {
            generateContent: vi.fn(async (req: { model: string }) => {
              calledModels.push(req.model);
              if (calledModels.length === 1) {
                throw new Error('429 RESOURCE_EXHAUSTED: retry in 12s');
              }
              if (calledModels.length === 2) {
                throw new Error('503 UNAVAILABLE: model overloaded');
              }
              return {
                text: JSON.stringify({
                  cards: [
                    {
                      cardStyle: 'one_word',
                      front: 'DOC for PSVT',
                      back: 'IV Adenosine',
                      tags: 'Cardiology',
                    },
                  ],
                  topicRecalls: [],
                }),
              };
            }),
          },
        }) as unknown as GoogleGenAI
    );

    const res = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/anki-cards',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deckName: 'Cardio', text: 'DOC for PSVT is IV Adenosine.' }),
    });

    expect(res.status).toBe(200);
    expect(calledModels).toEqual([
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-3.1-flash-lite',
    ]);
    expect(MODEL_POOL[0].cooldownUntil).toBeGreaterThan(Date.now());
    expect(MODEL_POOL[1].cooldownUntil).toBeGreaterThan(Date.now());
  });

  it('returns 429 with quotaScope="daily" when all models hit daily quota', async () => {
    __setGeminiClientFactoryForTest(
      () =>
        ({
          models: {
            generateContent: vi.fn(async () => {
              throw new Error('429 GenerateRequestsPerDayPerProjectPerModel exceeded');
            }),
          },
        }) as unknown as GoogleGenAI
    );

    const pdfBytes = await createSamplePdfBytes(1);
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'notes.pdf');
    form.append('pageList', '1');

    const res = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/extract-batch',
      body: form,
    });
    expect(res.status).toBe(429);
    expect(res.body.quotaScope).toBe('daily');
    expect(res.body.retryable).toBe(false);
  });

  it('handles malformed AI responses: markdown fences, trailing commas, truncated salvage, and unparseable 502 splitRecommended', async () => {
    const fenced =
      '```json\n{"title":"Renal","subject":"Medicine","summary":"S","keyTopics":["AKI"],"flashcards":[{"format":"exam_one_liner","topic":"AKI","pageNumber":"p. 1","front":"Prerenal FENa?","back":"< 1%",},],"qaItems":[],"mcqs":[],"topicRecalls":[]}\n```';
    const parsedFenced = parseGeminiJsonSafe(fenced);
    expect(parsedFenced.title).toBe('Renal');

    const truncatedAnki =
      '{"cards":[{"cardStyle":"one_word","front":"Salinity","back":"30%"},{"cardStyle":"one_word","front":"Cut';
    const salvaged = parseGeminiJsonSafe(truncatedAnki);
    expect((salvaged.cards as Array<unknown>).length).toBe(1);

    __setGeminiClientFactoryForTest(
      () =>
        ({
          models: {
            generateContent: vi.fn(async () => ({
              text: 'Sorry, I cannot process this as JSON right now.',
            })),
          },
        }) as unknown as GoogleGenAI
    );

    const pdfBytes = await createSamplePdfBytes(2);
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'dense.pdf');
    form.append('pageList', '1,2');

    const res = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/extract-batch',
      body: form,
    });
    expect(res.status).toBe(502);
    expect(res.body.retryable).toBe(true);
    expect(res.body.splitRecommended).toBe(true);
  });

  it('returns 500 when a non-retryable unexpected server error occurs', async () => {
    __setGeminiClientFactoryForTest(
      () =>
        ({
          models: {
            generateContent: vi.fn(async () => {
              throw new Error('Unexpected upstream socket hang up');
            }),
          },
        }) as unknown as GoogleGenAI
    );

    const res = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/extract',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ notesText: 'Nephrotic syndrome features proteinuria > 3.5 g/day.' }),
    });
    expect(res.status).toBe(500);
    expect(String(res.body.error)).toContain('Could not process medical notes');
  });
});
