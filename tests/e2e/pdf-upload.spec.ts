import { test, expect } from '@playwright/test';
import { createBatchExtractResponse, createTestPdfBuffer } from '../fixtures/mockData';
import { resetBrowserStorage } from '../helpers/appHelpers';

test.describe('PDF Upload, Batching, Errors & Recovery', () => {
  test.beforeEach(async ({ page }) => {
    await resetBrowserStorage(page);
  });

  test('rejects invalid non-PDF files and corrupted PDFs cleanly', async ({ page }) => {
    const fileInput = page.locator('input[type="file"][accept*="pdf"]');

    // Upload a .txt file
    await fileInput.setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('plain text'),
    });
    await expect(page.getByText(/is not a PDF file/i)).toBeVisible();

    // Upload a corrupted .pdf file
    await fileInput.setInputFiles({
      name: 'broken.pdf',
      mimeType: 'application/pdf',
      buffer: Buffer.from('not-a-pdf-structure'),
    });
    await expect(page.getByText(/Could not read PDF structure/i)).toBeVisible();
  });

  test('handles multi-PDF queue, removal, and page range validation', async ({ page }) => {
    const pdf1 = await createTestPdfBuffer(6, 'Renal');
    const pdf2 = await createTestPdfBuffer(4, 'Cardio');

    const fileInput = page.locator('input[type="file"][accept*="pdf"]');
    await fileInput.setInputFiles([
      { name: 'renal.pdf', mimeType: 'application/pdf', buffer: pdf1 },
      { name: 'cardio.pdf', mimeType: 'application/pdf', buffer: pdf2 },
    ]);

    await expect(page.getByText('renal.pdf')).toBeVisible();
    await expect(page.getByText('cardio.pdf')).toBeVisible();

    const rangeInputs = page.getByLabel(/Pages to extract:/i);
    // Test invalid / out-of-bounds page range on first PDF
    await rangeInputs.nth(0).fill('1-99');
    await expect(page.getByText(/is invalid for a 6-page PDF/i)).toBeVisible();

    await rangeInputs.nth(0).fill('abc');
    await expect(page.getByText(/Could not understand/i)).toBeVisible();

    // Test duplicate and valid range normalization: 1, 1-2, 4 -> 3 pages
    await rangeInputs.nth(0).fill('1, 1-2, 4');
    await expect(page.getByText(/3 pp selected/i).first()).toBeVisible();

    // Remove second PDF from queue
    await page.getByRole('button', { name: /Remove cardio\.pdf/i }).click();
    await expect(page.getByText('cardio.pdf')).not.toBeVisible();
  });

  test('extracts PDF batches with mocked responses, supports separate multi-PDF mode & custom title', async ({
    page,
  }) => {
    const pdf1 = await createTestPdfBuffer(2, 'Renal');
    const pdf2 = await createTestPdfBuffer(2, 'Neuro');

    await page.route('**/api/extract-batch', async (route) => {
      const req = route.request();
      const postData = req.postData() || '';
      const sourceMatch = postData.match(/name="sourceFile"\r\n\r\n([^\r\n]+)/);
      const pagesMatch = postData.match(/name="pageList"\r\n\r\n([^\r\n]+)/);
      const sourceFile = sourceMatch?.[1] || 'renal.pdf';
      const pages = (pagesMatch?.[1] || '1,2')
        .split(',')
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => Number.isFinite(n));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(createBatchExtractResponse(pages, sourceFile)),
      });
    });

    const fileInput = page.locator('input[type="file"][accept*="pdf"]');
    await fileInput.setInputFiles([
      { name: 'renal.pdf', mimeType: 'application/pdf', buffer: pdf1 },
      { name: 'neuro.pdf', mimeType: 'application/pdf', buffer: pdf2 },
    ]);

    await page.getByRole('button', { name: /Separate Deck per PDF/i }).click();
    await page.locator('#deck-title-input').fill('Exam Sprint');
    await page.getByRole('button', { name: /Ultra-Dense/i }).click();
    await page.getByLabel(/Concept Emphasis/i).selectOption('clinical_vignettes');

    await page.getByRole('button', { name: /^Extract 4 Pages/i }).click();

    await expect(
      page.getByRole('heading', { name: 'Page-by-Page Extraction Complete' })
    ).toBeVisible({
      timeout: 20_000,
    });
    await expect(page.getByText(/Exam Sprint — renal/i).first()).toBeVisible();
    await expect(page.getByText(/Exam Sprint — neuro/i).first()).toBeVisible();
  });

  test('handles partial batch failures, retry without duplicates, and appending uncovered pages', async ({
    page,
  }) => {
    const pdf = await createTestPdfBuffer(10, 'Pharma');
    let failSecondBatch = true;
    let transient429Batch1 = true;
    const calledPages: number[][] = [];

    await page.route('**/api/extract-batch', async (route) => {
      const postData = route.request().postData() || '';
      const pagesMatch = postData.match(/name="pageList"\r\n\r\n([^\r\n]+)/);
      const pages = (pagesMatch?.[1] || '1')
        .split(',')
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => Number.isFinite(n));
      calledPages.push(pages);

      // Simulate 429 daily-quota limit once on batch 1 to verify safe pause + resume recovery
      if (transient429Batch1 && pages.includes(1)) {
        transient429Batch1 = false;
        await route.fulfill({
          status: 429,
          contentType: 'application/json',
          body: JSON.stringify({
            error: 'Daily quota exhausted',
            quotaScope: 'daily',
            retryable: true,
          }),
        });
        return;
      }

      // Fail batch containing page 9 once with HTTP 500
      if (failSecondBatch && pages.includes(9)) {
        failSecondBatch = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Simulated server error', retryable: false }),
        });
        return;
      }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(createBatchExtractResponse(pages, 'pharma.pdf')),
      });
    });

    const fileInput = page.locator('input[type="file"][accept*="pdf"]');
    await fileInput.setInputFiles({
      name: 'pharma.pdf',
      mimeType: 'application/pdf',
      buffer: pdf,
    });

    // Standard density = 8 pp/batch -> batch 1: 1-8, batch 2: 9-10
    await page.getByRole('button', { name: /^Standard/i }).click();
    await page.getByRole('button', { name: /^Extract 10 Pages/i }).click();

    // Daily 429 pauses safely; clicking Resume completes batch 1 and reaches batch 2 failure
    await expect(page.getByText(/daily API quota reached/i).first()).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: /^Resume$/i }).click();

    await expect(page.getByText(/Retry Failed \(1\)/i)).toBeVisible({ timeout: 25_000 });

    // Retry failed batch -> should extract only pages 9-10 and succeed
    await page.getByRole('button', { name: /Retry Failed \(1\)/i }).click();
    await expect(
      page.getByRole('heading', { name: 'Page-by-Page Extraction Complete' })
    ).toBeVisible({
      timeout: 20_000,
    });

    await page.getByRole('button', { name: /Open Study Deck/i }).click();
    await expect(page.getByText('10 flashcards', { exact: true })).toBeVisible();

    // Verify appending pages defaults to uncovered pages if any were missing
    await page.getByRole('button', { name: /Add PDF \/ Pages/i }).click();
    const appendPdf = await createTestPdfBuffer(12, 'Pharma');
    await page.locator('input[type="file"][accept*="pdf"]').setInputFiles({
      name: 'pharma.pdf',
      mimeType: 'application/pdf',
      buffer: appendPdf,
    });
    // 1-10 are covered, so 11-12 should be pre-selected!
    await expect(page.getByLabel(/Pages to extract:/i)).toHaveValue('11-12');
  });

  test('supports pasted text extraction (/api/extract)', async ({ page }) => {
    await page.route('**/api/extract', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(createBatchExtractResponse([1], 'Pasted Medical Notes')),
      });
    });

    await page.getByRole('tab', { name: /Paste Medical Notes/i }).click();
    await page
      .locator('textarea')
      .fill(
        'Inferior wall MI with hypotension, raised JVP, and clear lung fields indicates right ventricular infarction. Avoid nitrates and diuretics.'
      );
    await page.getByRole('button', { name: /Generate Study Deck/i }).click();

    await expect(page.getByText('Mocked Renal & Cardio Deck').first()).toBeVisible();
    await expect(
      page.locator('main').getByText(/Mock flashcard prompt for Pasted Medical Notes page 1/i)
    ).toBeVisible();
  });

  test('supports pausing, resuming, and stopping batch extraction while preserving completed pages', async ({
    page,
  }) => {
    const pdf = await createTestPdfBuffer(10, 'Surgery');

    await page.route('**/api/extract-batch', async (route) => {
      const postData = route.request().postData() || '';
      const pagesMatch = postData.match(/name="pageList"\r\n\r\n([^\r\n]+)/);
      const pages = (pagesMatch?.[1] || '1')
        .split(',')
        .map((n) => Number.parseInt(n, 10))
        .filter((n) => Number.isFinite(n));
      await new Promise((r) => setTimeout(r, 400));
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(createBatchExtractResponse(pages, 'surgery.pdf')),
      });
    });

    await page.locator('input[type="file"][accept*="pdf"]').setInputFiles({
      name: 'surgery.pdf',
      mimeType: 'application/pdf',
      buffer: pdf,
    });

    await page.getByRole('button', { name: /^Standard/i }).click();
    await page.getByRole('button', { name: /^Extract 10 Pages/i }).click();

    // Pause during extraction
    await page.getByRole('button', { name: /^Pause$/i }).click();
    await expect(page.getByText(/Batch Extraction Paused/i)).toBeVisible();

    // Resume and then Stop & Keep after batch 1 completes
    await page.getByRole('button', { name: /^Resume$/i }).click();
    await expect(page.getByRole('button', { name: /Open Study Deck|Study Extracted Cards Now/i })).toBeVisible({
      timeout: 15_000,
    });
    await page.getByRole('button', { name: /Stop & Keep/i }).click();
    await expect(page.getByRole('heading', { name: /Extraction Stopped/i })).toBeVisible();
  });
});
