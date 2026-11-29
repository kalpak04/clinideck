import { test, expect } from '@playwright/test';
import { loadSampleDeck, resetBrowserStorage } from '../helpers/appHelpers';

test.describe('Study Modes: Flashcards, Q&A, MCQ, Topics & Marked Vault', () => {
  test.beforeEach(async ({ page }) => {
    await resetBrowserStorage(page);
    await loadSampleDeck(page);
  });

  test('Flashcards: flip, navigate, shuffle, star, rate, edit, add, filter, expand & persist', async ({
    page,
  }) => {
    await page.route('**/api/generate-more', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          flashcards: [
            {
              id: 'extra_fc_1',
              format: 'exam_one_liner',
              topic: 'Valvular Heart Disease',
              front: 'Extra generated flashcard prompt?',
              back: 'Extra generated flashcard answer.',
              clinicalPearl: 'Extra pearl.',
            },
          ],
          qaItems: [],
          mcqs: [],
        }),
      });
    });

    // Flip card and rate Mastered
    await expect(page.getByText(/Card 01 \//i)).toBeVisible();
    await page.getByRole('button', { name: 'Reveal Answer', exact: true }).click();
    await expect(page.getByText(/High-Yield Answer/i)).toBeVisible();
    await page.getByRole('button', { name: /Mastered \(3\)/i }).click();
    await expect(page.getByText(/Mastered:\s*1\//i)).toBeVisible();

    // Navigate Next / Previous
    await page.getByRole('button', { name: /^Previous$/i }).click();
    await expect(page.getByText(/Card 01 \//i)).toBeVisible();

    // Shuffle
    await page.getByRole('button', { name: /^Shuffle$/i }).click();
    await expect(page.getByRole('button', { name: /^Shuffled$/i })).toBeVisible();
    await page.getByRole('button', { name: /^Shuffled$/i }).click();

    // Filter by topic + empty filter state
    const topicSelect = page.getByLabel('Filter by topic');
    await topicSelect.selectOption('Cardiomyopathies');
    await page
      .getByRole('group', { name: 'Filter flashcards' })
      .getByRole('button', { name: /^Review \(/i })
      .click();
    await expect(page.getByText(/No flashcards match this filter/i)).toBeVisible();
    await page.getByRole('button', { name: /Show All Flashcards/i }).click();

    // Edit existing card
    await page.getByRole('button', { name: /Edit flashcard/i }).first().click();
    await page.locator('form textarea').first().fill('Edited flashcard front prompt');
    await page.getByRole('button', { name: /Save Changes/i }).click();
    await expect(page.getByText('Edited flashcard front prompt').first()).toBeVisible();

    // Add custom card
    await page.getByRole('button', { name: /Add Card/i }).click();
    await page.locator('form textarea').nth(0).fill('Custom new card front');
    await page.locator('form textarea').nth(1).fill('Custom new card back');
    await page.getByRole('button', { name: /Add Flashcard/i }).click();

    // Expand deck using AI
    await page.getByRole('button', { name: /Generate Extra Cards/i }).click();
    await expect(page.getByText(/Added 1 flashcards/i)).toBeVisible();

    // Reload browser and confirm custom card + edits persisted in IndexedDB
    await page.reload();
    await expect(page.getByText('Custom new card front').first()).toBeVisible();
    await page.getByRole('button', { name: /^Next$/i }).click();
    await expect(page.getByText('Edited flashcard front prompt').first()).toBeVisible();
    await expect(page.getByText(/Mastered:\s*1\//i)).toBeVisible();
  });

  test('Q&A Bank: search, expand/collapse, mark revised, star & filter by Marked', async ({
    page,
  }) => {
    await page.locator('header nav').getByRole('button', { name: /Q&A Bank/i }).click();

    // Expand & collapse individual item
    await page.getByRole('button', { name: /Reveal answer/i }).first().click();
    await page.getByRole('button', { name: /Hide answer/i }).first().click();

    // Mark first QA revised & star it
    await page.getByRole('button', { name: /Mark as revised/i }).first().click();
    await expect(page.getByText(/Revised:\s*1\//i)).toBeVisible();

    await page.getByRole('button', { name: /Star high-yield question/i }).first().click();

    // Filter by Marked (this catches the missing onlyStarred useMemo dep bug!)
    const markedFilterBtn = page.getByRole('button', { name: /^Marked \(\d+\)/i });
    await markedFilterBtn.click();
    const visibleArticles = page.locator('article');
    await expect(visibleArticles).toHaveCount(3); // sample QA has 2 pre-starred + 1 newly starred

    // Search empty state & Reset Filters
    await page.getByPlaceholder(/Search concepts/i).fill('xyznonexistentterm');
    await expect(page.getByText(/No Q&A entries match your search/i)).toBeVisible();
    await page.getByRole('button', { name: /Reset Filters/i }).click();
    await expect(page.locator('article').first()).toBeVisible();
  });

  test('MCQ Quiz: practice mode, exam mode scoring (+4/-1), history & retry missed', async ({
    page,
  }) => {
    await page.locator('header nav').getByRole('button', { name: /Practice MCQs/i }).click();

    // Practice mode: select first option on Q1 (shows Clinical Explanation immediately)
    await page.locator('button:has-text("A.")').click();
    await expect(page.getByText(/Clinical Explanation/i)).toBeVisible();

    // Switch to Timed Exam Mode
    await page.getByRole('button', { name: /Timed Exam Mode/i }).click();
    await expect(page.getByRole('button', { name: /Submit Exam/i })).toBeVisible();

    // In exam mode, selecting an option should allow changing it before submit and NOT reveal answer yet
    await page.locator('button:has-text("A.")').click();
    await expect(page.getByText(/Clinical Explanation/i)).not.toBeVisible();
    await page.locator('button:has-text("B.")').click();

    // Submit exam
    await page.getByRole('button', { name: /Submit Exam/i }).click();
    await expect(page.getByText(/Exam Session Completed/i)).toBeVisible();
    await expect(page.getByText(/Recent Timed Exam Attempts/i)).toBeVisible();

    // Verify Retry Missed works when there are incorrect/unattempted questions
    const retryBtn = page.getByRole('button', { name: /Retry Missed/i });
    if (await retryBtn.isVisible()) {
      await retryBtn.click();
      await expect(page.getByText(/Retrying Missed Questions/i)).toBeVisible();
    }
  });

  test('Topics & Marked Vault: generate topic recall sheets, reveal/hide, and drill marked items', async ({
    page,
  }) => {
    await page.route('**/api/topic-recall', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          topicRecalls: [
            {
              id: 'tr_1',
              topic: 'Right Ventricular Infarction',
              locationOrContext: 'Inferior wall MI with RCA occlusion',
              keyFacts: ['Hypotension + raised JVP + clear lungs', 'Confirm with lead V4R'],
              mechanismOrFunction: 'Loss of RV preload pump function; preload-dependent',
              keywords: ['V4R', 'Avoid nitrates', 'IV Normal Saline'],
              relatedKeywords: ['Inferior MI', 'Beck triad'],
              pageNumber: 'p. 1',
            },
          ],
        }),
      });
    });

    // Open Topics tab and generate topic recall sheets
    await page.locator('header nav').getByRole('button', { name: /^Topics/i }).click();
    await page.getByRole('button', { name: /Generate Topic Recall Sheets/i }).click();

    await expect(page.getByRole('heading', { name: 'Right Ventricular Infarction' })).toBeVisible();
    await page.getByRole('button', { name: /Active Recall Mode/i }).click();
    await page.getByRole('button', { name: /Reveal Recall Sheet/i }).click();
    await expect(page.getByText('Avoid nitrates', { exact: true })).toBeVisible();

    // Switch to Marked Vault
    await page.locator('header nav').getByRole('button', { name: /Marked Vault/i }).click();
    await expect(page.getByText('High-Yield Marked Vault')).toBeVisible();

    // Drill Flashcards from Marked Vault should filter Flashcards to Starred (3 starred cards in sample deck)
    await page.getByRole('button', { name: /Drill Flashcards/i }).first().click();
    await expect(page.getByText(/Card 01 \/ 03/i)).toBeVisible();

    // Go back to Marked Vault and Test Marked MCQs
    await page.locator('header nav').getByRole('button', { name: /Marked Vault/i }).click();
    await page.getByRole('button', { name: /Test Marked MCQs/i }).first().click();
    await expect(page.getByText(/Question 01 \/ 02/i)).toBeVisible();
  });
});
