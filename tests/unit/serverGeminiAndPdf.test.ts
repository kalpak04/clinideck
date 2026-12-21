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

  it('rotates across remaining Gemini API keys when one key hits daily quota without pausing extraction', async () => {
    process.env.TEST_MULTI_KEY = 'true';
    process.env.GEMINI_API_KEY = 'key_exhausted_0,key_healthy_1';

    __setGeminiClientFactoryForTest((keyIndex = 0) =>
      ({
        models: {
          generateContent: vi.fn(async () => {
            if (keyIndex === 0) {
              throw new Error('429 GenerateRequestsPerDayPerProjectPerModel exceeded');
            }
            return {
              text: JSON.stringify({
                title: 'Multi-Key Recovery',
                subject: 'Pharmacology',
                summary: 'Recovered via second key.',
                keyTopics: ['Atropine'],
                flashcards: [
                  {
                    format: 'exam_one_liner',
                    topic: 'Atropine',
                    pageNumber: 'p. 1',
                    front: 'DOC for organophosphate poisoning?',
                    back: 'Atropine + Pralidoxime',
                    clinicalPearl: 'Titrate atropine to clear secretions.',
                  },
                ],
                qaItems: [],
                mcqs: [],
                topicRecalls: [],
              }),
            };
          }),
        },
      }) as unknown as GoogleGenAI
    );

    const pdfBytes = await createSamplePdfBytes(1);
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'pharma.pdf');
    form.append('pageList', '1');

    const res = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/extract-batch',
      body: form,
    });
    expect(res.status).toBe(200);
    expect(res.body.title).toBe('Multi-Key Recovery');
    expect((res.body.flashcards as Array<unknown>).length).toBe(1);
  });

  it('retries with alternate model on malformed JSON before returning 502 and salvages truncated flashcards', async () => {
    const truncatedStudy =
      '{"title":"Cardio","flashcards":[{"format":"exam_one_liner","topic":"ECG","front":"Sawtooth waves?","back":"Atrial flutter"},{"front":"Broken';
    const salvaged = parseGeminiJsonSafe(truncatedStudy);
    expect((salvaged.flashcards as Array<unknown>).length).toBe(1);

    let attempts = 0;
    __setGeminiClientFactoryForTest(
      () =>
        ({
          models: {
            generateContent: vi.fn(async () => {
              attempts += 1;
              if (attempts === 1) {
                return { text: 'Invalid non-json response from first model' };
              }
              return {
                text: JSON.stringify({
                  title: 'Recovered From Retry',
                  subject: 'Medicine',
                  summary: 'Recovered',
                  keyTopics: ['ECG'],
                  flashcards: [
                    {
                      format: 'exam_one_liner',
                      topic: 'ECG',
                      pageNumber: 'p. 1',
                      front: 'Sawtooth waves?',
                      back: 'Atrial flutter',
                      clinicalPearl: '2:1 AV block common.',
                    },
                  ],
                  qaItems: [],
                  mcqs: [],
                  topicRecalls: [],
                }),
              };
            }),
          },
        }) as unknown as GoogleGenAI
    );

    const pdfBytes = await createSamplePdfBytes(1);
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'ecg.pdf');
    form.append('pageList', '1');

    const res = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/extract-batch',
      body: form,
    });
    expect(attempts).toBe(2);
    expect(res.status).toBe(200);
    expect(res.body.title).toBe('Recovered From Retry');
  });

  it('does not misclassify 404 NOT_FOUND models as daily quota exhaustion', async () => {
    __setGeminiClientFactoryForTest(
      () =>
        ({
          models: {
            generateContent: vi.fn(async () => {
              throw new Error('404 NOT_FOUND: model not found');
            }),
          },
        }) as unknown as GoogleGenAI
    );

    const pdfBytes = await createSamplePdfBytes(1);
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(pdfBytes)], { type: 'application/pdf' }), 'm.pdf');
    form.append('pageList', '1');

    const res = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/extract-batch',
      body: form,
    });
    expect(res.status).toBe(502);
    expect(res.body.quotaScope).toBeUndefined();
  });

  it('POST /api/anki-cards applies standard, exhaustive, and ultra_dense density targets', async () => {
    const capturedPrompts: string[] = [];
    __setGeminiClientFactoryForTest(
      () =>
        ({
          models: {
            generateContent: vi.fn(async (req: { contents: { parts: Array<{ text?: string }> } }) => {
              const textPart = req.contents.parts.map((p) => p.text ?? '').join('\n');
              capturedPrompts.push(textPart);
              return {
                text: JSON.stringify({
                  cards: [
                    {
                      cardStyle: 'one_word',
                      front: 'Drug of choice for acute PSVT',
                      back: 'IV Adenosine; rapid push followed by saline flush',
                      tags: 'cardio',
                    },
                  ],
                  topicRecalls: [],
                }),
              };
            }),
          },
        }) as unknown as GoogleGenAI
    );

    const stdRes = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/anki-cards',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'PSVT DOC is IV Adenosine.', density: 'standard', deckName: 'Cardio' }),
    });
    expect(stdRes.status).toBe(200);
    expect(stdRes.body.density).toBe('standard');
    expect(capturedPrompts[0]).toContain('STANDARD ANKI MODE');

    const exhRes = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/anki-cards',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'PSVT DOC is IV Adenosine.', density: 'exhaustive', deckName: 'Cardio' }),
    });
    expect(exhRes.status).toBe(200);
    expect(exhRes.body.density).toBe('exhaustive');
    expect(capturedPrompts[1]).toContain('EXHAUSTIVE ANKI MODE');

    const ultraRes = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/anki-cards',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'PSVT DOC is IV Adenosine.', density: 'ultra_dense', deckName: 'Cardio' }),
    });
    expect(ultraRes.status).toBe(200);
    expect(ultraRes.body.density).toBe('ultra_dense');
    expect(capturedPrompts[2]).toContain('ULTRA-DENSE ANKI MODE');
  });

  it('POST /api/anki-cards/generate-more validates input, deduplicates existing cards, and scales by density', async () => {
    const emptyRes = await invokeExpressApp(app, {
      method: 'POST',
      path: '/api/anki-cards/generate-more',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(emptyRes.status).toBe(400);

    let capturedPrompt = '';
    __setGeminiClientFactoryForTest(
      () =>
        ({
          models: {
            generateContent: vi.fn(async (req: { contents: { parts: Array<{ text?: string }> } }) => {
              capturedPrompt = req.contents.parts.map((p) => p.text ?? '').join('\n');
              return {
                text: JSON.stringify({
                  cards: [
                    {
                      cardStyle: 'one_word',
                      front: 'Drug of choice for acute PSVT?',
                      back: 'IV Adenosine',
                    },
                    {
                      cardStyle: 'fill_blank',
                      front: 'Unstable PSVT is managed with ______ cardioversion',
                      back: 'Synchronized DC; unstable -> immediate electricity',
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
      path: '/api/anki-cards/generate-more',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        deckName: 'Cardio Anki',
        density: 'ultra_dense',
        topics: ['PSVT'],
        existingPrompts: ['Drug of choice for acute PSVT'],
        generationNonce: 'batch_abc_123',
      }),
    });
    expect(res.status).toBe(200);
    expect(res.body.density).toBe('ultra_dense');
    expect(capturedPrompt).toContain('ULTRA-DENSE EXPANSION MODE');
    expect(capturedPrompt).toContain('batch_abc_123');
    expect(capturedPrompt).toContain('Drug of choice for acute PSVT');

    const returnedCards = res.body.cards as Array<{ front: string; back: string }>;
    expect(returnedCards.length).toBe(1);
    expect(returnedCards[0].front).toBe('Unstable PSVT is managed with ______ cardioversion');
    expect(returnedCards[0].back).not.toContain('->');
  });
});
