import { test, expect } from '@playwright/test';

const runLive = process.env.RUN_LIVE_SMOKE === 'true';

test.describe('Optional Live Gemini Smoke Test', () => {
  test.skip(!runLive, 'Skipped unless RUN_LIVE_SMOKE=true is explicitly set');

  test('POST /api/anki-cards succeeds against live Gemini API', async ({ request }) => {
    const res = await request.post('/api/anki-cards', {
      data: {
        deckName: 'Live Smoke',
        text: 'Acute vestibular neuritis presents with acute vertigo and nausea without hearing loss after a viral infection.',
      },
    });
    expect(res.status()).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body.cards)).toBe(true);
    expect(body.cards.length).toBeGreaterThan(0);
  });
});
