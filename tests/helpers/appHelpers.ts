import { expect, type Page } from '@playwright/test';

export async function resetBrowserStorage(page: Page) {
  await page.goto('/');
  await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('clinideck_db');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
  });
  await page.reload();
  await expect(page.getByRole('button', { name: /Upload PDF Notes/i })).toBeVisible();
}

export async function loadSampleDeck(page: Page) {
  const sampleBtn = page.getByRole('button', { name: /Try Sample NEET PG Deck/i });
  await sampleBtn.click();
  await expect(page.getByText('Cardiology & ECG Rapid Revision (Sample)').first()).toBeVisible();
}

export async function assertNoHorizontalOverflow(page: Page, contextLabel: string) {
  const overflow = await page.evaluate(() => {
    return document.documentElement.scrollWidth > document.documentElement.clientWidth + 1;
  });
  expect(overflow, `Horizontal overflow detected in ${contextLabel}`).toBe(false);
}
