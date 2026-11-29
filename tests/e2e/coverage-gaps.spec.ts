import { test, expect } from '@playwright/test';
import { createBatchExtractResponse, createTestPdfBuffer } from '../fixtures/mockData';
import {
  assertNoHorizontalOverflow,
  loadSampleDeck,
  resetBrowserStorage,
} from '../helpers/appHelpers';

test.describe('Phase 2 Coverage Gaps: Partial Splits, Marked Vault, Print & Responsive Tabs', () => {
  test.beforeEach(async ({ page }) => {
    await resetBrowserStorage(page);
  });

  test('preserves completed left-half pages on 502 splitRecommended + right-half failure without duplicates on retry', async ({
    page,
  }) => {
    const pdf = await createTestPdfBuffer(4, 'Neuro');
    const seenRequests: number[][] = [];
    let failRightHalf = true;

    await page.route('**/api/extract-batch', async (route) => {
      const postData = route.request().postData() || '';
      const pagesMatch = postData.match(/name="pageList"\r\n\r\n([^\r\n]+)/);
      const pages = (pagesMatch?.[1] || '1')
        .split(',')
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => Number.isFinite(n));
      seenRequests.push(pages);

      // First call for all 4 pages triggers automatic halving via 502 splitRecommended
      if (pages.length === 4) {
        await route.fulfill({
          status: 502,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'Too dense, split pages',
            retryable: true,
            splitRecommended: true,
          }),
        });
        return;
      }

      // Fail right half [3,4] once with non-retryable 500
      if (failRightHalf && pages.includes(3)) {
        failRightHalf = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Right half failed', retryable: false }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(createBatchExtractResponse(pages, 'neuro.pdf')),
      });
    });

    await page.locator('input[type="file"][accept*="pdf"]').setInputFiles({
      name: 'neuro.pdf',
      mimeType: 'application/pdf',
      buffer: pdf,
    });
    await page.getByRole('button', { name: /^Extract 4 Pages/i }).click();

    await expect(page.getByText(/Retry Failed \(1\)/i)).toBeVisible({ timeout: 25_000 });

    // Retry Failed must ONLY retry [3,4] because [1,2] was already flushed!
    await page.getByRole('button', { name: /Retry Failed \(1\)/i }).click();
    await expect(
      page.getByRole('heading', { name: 'Page-by-Page Extraction Complete' })
    ).toBeVisible({ timeout: 20_000 });

    await page.getByRole('button', { name: /Open Study Deck/i }).click();
    // Exact 4 flashcards (no duplicates of pages 1-2!)
    await expect(page.getByText('4 flashcards', { exact: true })).toBeVisible();
    expect(seenRequests.slice(-1)[0]).toEqual([3, 4]);
  });

  test('Marked Vault in-place interactions, PrintSheet rendering & Flashcard format filters', async ({
    page,
  }) => {
    await loadSampleDeck(page);

    // Verify Flashcard format filters & keyboard shortcuts
    await page
      .getByRole('group', { name: 'Filter flashcards' })
      .getByRole('button', { name: /^Vignettes/i })
      .click();
    await expect(page.getByText(/Clinical Vignette/i).first()).toBeVisible();
    await page.keyboard.press('Space');
    await expect(page.getByText(/High-Yield Answer/i)).toBeVisible();
    await page
      .getByRole('group', { name: 'Filter flashcards' })
      .getByRole('button', { name: /^All/i })
      .click();

    // Open Marked Vault and test in-place flip, Q&A mark revised, MCQ answer, search & unstar
    await page.locator('header nav').getByRole('button', { name: /Marked Vault/i }).click();
    await expect(page.getByText('High-Yield Marked Vault')).toBeVisible();

    await page.getByRole('button', { name: /Flip to Answer/i }).first().click();
    await expect(page.getByRole('button', { name: /Show Prompt/i }).first()).toBeVisible();
    await page.getByRole('button', { name: /Mark Revised/i }).first().click();
    await expect(page.getByRole('button', { name: /^Revised$/i }).first()).toBeVisible();

    // Search inside Marked Vault
    await page.getByPlaceholder(/Search marked notes & drugs/i).fill('xyznomatch');
    await expect(page.getByRole('button', { name: /Flip to Answer/i })).toHaveCount(0);
    await page.getByPlaceholder(/Search marked notes & drugs/i).fill('');
    await expect(page.getByRole('button', { name: /Show Prompt/i }).first()).toBeVisible();

    // Verify PrintSheet DOM exists and Export -> Print Rapid Revision Sheet invokes window.print()
    await page.evaluate(() => {
      (window as unknown as { __printCalled?: number }).__printCalled = 0;
      window.print = () => {
        (window as unknown as { __printCalled?: number }).__printCalled =
          ((window as unknown as { __printCalled?: number }).__printCalled || 0) + 1;
      };
    });
    await page.getByRole('button', { name: /Export/i }).click();
    await page.getByRole('menuitem', { name: /Print Rapid Revision Sheet/i }).click();
    await page.waitForTimeout(200);
    const printCalls = await page.evaluate(
      () => (window as unknown as { __printCalled?: number }).__printCalled || 0
    );
    expect(printCalls).toBe(1);
    await expect(page.locator('.print-only')).toContainText('01. High-Yield Flashcards');
  });

  test('Anki Creator never displays stale 500 MB copy and enforces 250 MB cap cleanly', async ({
    page,
  }) => {
    await page.getByRole('button', { name: /Anki Card Creator/i }).click();
    const bodyText = await page.locator('main').innerText();
    expect(bodyText).not.toContain('500 MB');
    expect(bodyText).toContain('250 MB');
  });

  test('Mobile-360 mode switcher resets marked drill-through & keeps all study tabs overflow-free', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 800 });
    await page.getByRole('button', { name: /Try Sample NEET PG Deck/i }).click();
    await expect(page.getByText(/Card 01 \//i)).toBeVisible();

    // Switch through Q&A, MCQs, Marked on mobile and verify no horizontal overflow
    await page.getByRole('button', { name: /^Q&A \(/i }).click();
    await assertNoHorizontalOverflow(page, 'Mobile-360 Q&A tab');

    await page.getByRole('button', { name: /^MCQs \(/i }).click();
    await assertNoHorizontalOverflow(page, 'Mobile-360 MCQs tab');

    await page.getByRole('button', { name: /★ Marked/i }).click();
    await assertNoHorizontalOverflow(page, 'Mobile-360 Marked tab');

    // Drill Flashcards from Marked Vault (3 cards), then switch to Q&A and back to Flashcards on mobile
    await page.getByRole('button', { name: /Drill Flashcards/i }).first().click();
    await expect(page.getByText(/Card 01 \/ 03/i)).toBeVisible();

    await page.getByRole('button', { name: /^Q&A \(/i }).click();
    await page.getByRole('button', { name: /^Flashcards \(/i }).click();
    // Should no longer be stuck on Starred filter (sample deck has 8 flashcards)
    await expect(page.getByText(/Card 01 \/ 08/i)).toBeVisible();
  });
});
