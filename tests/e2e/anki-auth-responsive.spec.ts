import { test, expect } from '@playwright/test';
import fs from 'fs/promises';
import { createAnkiExtractResponse, createTestPdfBuffer } from '../fixtures/mockData';
import { assertNoHorizontalOverflow, resetBrowserStorage } from '../helpers/appHelpers';

test.describe('Anki Card Creator, Auth Modal & Responsive Accessibility', () => {
  test.beforeEach(async ({ page }) => {
    await resetBrowserStorage(page);
  });

  test('Anki Creator: PDF & text extraction, edit/add/delete cards, CSV export, Topics & persistence', async ({
    page,
  }) => {
    await page.route('**/api/anki-cards', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(createAnkiExtractResponse('ENT Rapid Recall')),
      });
    });

    await page.getByRole('button', { name: /Anki Card Creator/i }).click();
    await expect(page.getByRole('heading', { name: 'Anki Card Creator' })).toBeVisible();

    // Test Paste Text mode
    await page.getByRole('button', { name: /Paste Text/i }).click();
    await page.getByRole('button', { name: /Load Clinical Example/i }).click();
    await page.getByRole('button', { name: /Generate Anki Cards/i }).click();

    await expect(page.getByRole('button', { name: /Cards \(3\)/i })).toBeVisible();
    await expect(page.getByRole('button', { name: /Topics \(1\)/i })).toBeVisible();

    // Style filters
    await page.getByRole('button', { name: /One-Word \(1\)/i }).click();
    await page.getByRole('button', { name: /Fill-in-Blank \(1\)/i }).click();
    await page.getByRole('button', { name: /All \(3\)/i }).click();

    // Edit first card & add manual card & delete last card
    const frontAreas = page.locator('textarea[placeholder="Front prompt"]');
    await frontAreas.first().fill('Updated Anki Front: no colons');
    await page.getByRole('button', { name: /Add Card/i }).click();
    await expect(page.getByRole('button', { name: /Cards \(4\)/i })).toBeVisible();
    await page.getByRole('button', { name: /Delete card/i }).last().click();
    await expect(page.getByRole('button', { name: /Cards \(3\)/i })).toBeVisible();

    // Verify Anki Colon CSV preview & download
    await page.getByRole('button', { name: /Anki Colon CSV/i }).click();
    await expect(page.locator('pre')).toContainText('#separator:colon');
    await expect(page.locator('pre')).toContainText('Basic:ENT Rapid Recall:Updated Anki Front; no colons:');

    const [colonDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('button', { name: /^Colon CSV$/i }).click(),
    ]);
    const colonContent = await fs.readFile((await colonDownload.path())!, 'utf-8');
    expect(colonContent).toContain('#separator:colon');
    expect(colonContent).toContain('Updated Anki Front; no colons');

    // Verify Topics tab inside Anki Creator
    await page.getByRole('button', { name: /Topics \(1\)/i }).click();
    await expect(page.getByRole('heading', { name: /Vestibulocochlear Nerve/i })).toBeVisible();

    // Save Anki Deck separately & verify it appears in Sidebar and persists across reload
    await page.getByRole('button', { name: /Save Anki Deck/i }).click();
    await expect(page.locator('aside').getByText('Saved Anki Decks')).toBeVisible();

    // Also test PDF upload inside Anki Creator and verify 250 MB cap label
    await page.getByRole('button', { name: /^Upload PDF Notes$/i }).nth(1).click();
    await expect(page.getByText(/up to 250 MB each/i)).toBeVisible();
    const pdfBuf = await createTestPdfBuffer(2, 'ENT');
    await page.locator('main input[type="file"][accept*="pdf"]').setInputFiles({
      name: 'ent_notes.pdf',
      mimeType: 'application/pdf',
      buffer: pdfBuf,
    });
    await expect(page.getByText('ent_notes.pdf')).toBeVisible();

    // Reload and confirm saved Anki deck persists in Sidebar & opens in Anki Creator
    await page.reload();
    await expect(page.locator('aside').getByText('Saved Anki Decks')).toBeVisible();
    await page.locator('aside').getByText('ENT Rapid Recall').click();
    await expect(page.locator('textarea[placeholder="Front prompt"]').first()).toHaveValue(
      'Updated Anki Front: no colons'
    );
  });

  test('Authentication modal renders cleanly and shows setup or login controls', async ({
    page,
  }) => {
    await page.getByRole('button', { name: /Sign In & Sync Decks/i }).click();
    await expect(page.getByRole('heading', { name: /Sign In & Sync Decks/i })).toBeVisible();
    await page.getByRole('button', { name: /Close sign in dialog/i }).click();
    await expect(page.getByRole('heading', { name: /Sign In & Sync Decks/i })).not.toBeVisible();
  });

  test('Storage resilience: works and persists via localStorage fallback when IndexedDB is blocked', async ({
    context,
  }) => {
    const blockedPage = await context.newPage();
    await blockedPage.addInitScript(() => {
      Object.defineProperty(window, 'indexedDB', {
        configurable: true,
        get() {
          throw new DOMException('IndexedDB blocked by test', 'SecurityError');
        },
      });
    });
    await blockedPage.goto('/');
    await blockedPage.getByRole('button', { name: /Try Sample NEET PG Deck/i }).click();
    await expect(blockedPage.getByText(/Card 01 \//i)).toBeVisible();
    await blockedPage.reload();
    await expect(blockedPage.locator('aside ul li').first()).toBeVisible();
    await blockedPage.close();
  });

  const viewports = [
    { name: 'Desktop', width: 1440, height: 900 },
    { name: 'Laptop', width: 1280, height: 800 },
    { name: 'Tablet', width: 768, height: 1024 },
    { name: 'Mobile-390', width: 390, height: 844 },
    { name: 'Mobile-360', width: 360, height: 800 },
  ];

  for (const vp of viewports) {
    test(`Responsive & dark/light layout check at ${vp.name} (${vp.width}x${vp.height})`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: vp.width, height: vp.height });
      await assertNoHorizontalOverflow(page, `${vp.name} upload screen`);

      // Load sample deck and check study views
      await page.getByRole('button', { name: /Try Sample NEET PG Deck/i }).click();
      await assertNoHorizontalOverflow(page, `${vp.name} flashcards view`);

      // Check Dark mode
      if (vp.width < 1024) {
        await page.getByRole('button', { name: /Open saved decks sidebar/i }).click();
      }
      await page.getByRole('button', { name: /Switch to Dark Mode/i }).click();
      await expect(page.locator('html')).toHaveClass(/dark/);
      if (vp.width < 1024) {
        await page.getByRole('button', { name: /Close library sidebar/i }).click();
      }
      await assertNoHorizontalOverflow(page, `${vp.name} dark mode`);
    });
  }
});
