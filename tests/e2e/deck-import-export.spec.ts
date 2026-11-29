import { test, expect } from '@playwright/test';
import fs from 'fs/promises';
import { loadSampleDeck, resetBrowserStorage } from '../helpers/appHelpers';

test.describe('Deck Management, Import/Export & Theme Persistence', () => {
  test.beforeEach(async ({ page }) => {
    await resetBrowserStorage(page);
    await loadSampleDeck(page);
  });

  test('renames deck, cancels deletion, deletes deck, and persists theme preference', async ({
    page,
  }) => {
    // Theme toggle persistence
    const themeBtn = page.getByRole('button', { name: /Switch to Dark Mode/i });
    await themeBtn.click();
    await expect(page.locator('html')).toHaveClass(/dark/);
    await page.reload();
    await expect(page.locator('html')).toHaveClass(/dark/);

    // Rename deck
    const sidebarDeck = page.locator('aside ul li').first();
    await sidebarDeck.hover();
    await sidebarDeck.locator('button[aria-label^="Rename "]').click();
    const renameInput = sidebarDeck.locator('input');
    await renameInput.fill('Cardiology Master Deck');
    await renameInput.press('Enter');
    await expect(page.getByText('Cardiology Master Deck').first()).toBeVisible();

    // Cancel deletion
    await sidebarDeck.hover();
    await sidebarDeck.locator('button[aria-label^="Delete "]').click();
    await sidebarDeck.locator('button[aria-label="Cancel delete"]').click();
    await expect(page.getByText('Cardiology Master Deck').first()).toBeVisible();

    // Confirm deletion
    await sidebarDeck.hover();
    await sidebarDeck.locator('button[aria-label^="Delete "]').click();
    await sidebarDeck.locator('button[aria-label="Confirm delete deck"]').click();
    await expect(page.getByText('Cardiology Master Deck')).not.toBeVisible();
  });

  test('exports JSON & Anki CSV with verified file contents and handles valid/invalid JSON imports', async ({
    page,
  }) => {
    // Export JSON and read downloaded content
    await page.getByRole('button', { name: /Export/i }).click();
    const [jsonDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: /Export Deck Backup \(JSON\)/i }).click(),
    ]);
    const jsonPath = await jsonDownload.path();
    expect(jsonPath).toBeTruthy();
    const jsonContent = await fs.readFile(jsonPath!, 'utf-8');
    const parsedJson = JSON.parse(jsonContent);
    expect(parsedJson.schemaVersion).toBe(2);
    expect(parsedJson.deck.title).toContain('Cardiology');

    // Export Anki CSV and verify contents
    await page.getByRole('button', { name: /Export/i }).click();
    const [csvDownload] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: /Export Anki CSV/i }).click(),
    ]);
    const csvPath = await csvDownload.path();
    const csvContent = await fs.readFile(csvPath!, 'utf-8');
    expect(csvContent.split('\n')[0]).toBe('Front,Back,Tags');
    expect(csvContent).toContain('Nitrates');

    // Import malformed JSON -> error toast
    const importInput = page.locator('aside input[type="file"][accept*="json"]');
    await importInput.setInputFiles({
      name: 'bad.json',
      mimeType: 'application/json',
      buffer: Buffer.from('{not valid json'),
    });
    await expect(page.getByRole('status')).toContainText(/JSON|could not import|unexpected/i);

    // Import incomplete JSON -> error toast
    await importInput.setInputFiles({
      name: 'empty.json',
      mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ title: 'Empty', flashcards: [], qaItems: [], mcqs: [] })),
    });
    await expect(page.getByRole('status')).toContainText(/contains no flashcards/i);

    // Import the valid exported JSON (handles duplicate IDs by assigning new ID)
    await importInput.setInputFiles({
      name: 'backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(jsonContent),
    });
    await expect(page.locator('aside ul li')).toHaveCount(2);
  });
});
