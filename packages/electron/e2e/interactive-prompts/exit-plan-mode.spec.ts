/**
 * E2E test for a plan card whose agent has stopped. The card, the atom and the
 * main process run for real; only the transcript rows are inserted.
 */

import { test, expect } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { launchElectronApp, createTempWorkspace, TEST_TIMEOUTS } from '../helpers';
import {
  approveExitPlanMode,
  cancelExitPlanMode,
  cleanupTestSessions,
  createTestSession,
  denyExitPlanModeWithFeedback,
  insertPendingExitPlanMode,
  insertUserPrompt,
  waitForExitPlanMode,
} from '../utils/interactivePromptTestHelpers';
import { switchToAgentMode } from '../utils/testHelpers';
import * as fs from 'fs/promises';
import * as path from 'path';

let app: ElectronApplication;
let page: Page;
let workspacePath: string;

test.beforeAll(async () => {
  workspacePath = await createTempWorkspace();
  await fs.writeFile(path.join(workspacePath, 'test.md'), '# Test Document\n', 'utf8');
  app = await launchElectronApp({
    workspace: workspacePath,
    env: { NIMBALYST_CDP_PORT: '0' },
    permissionMode: 'allow-all',
  });
  page = await app.firstWindow();
  await expect(page.locator('.workspace-sidebar')).toBeVisible({ timeout: TEST_TIMEOUTS.VERY_LONG });
  await switchToAgentMode(page);
});

test.afterAll(async () => {
  if (page) await cleanupTestSessions(page, workspacePath);
  if (app) await app.close();
  await fs.rm(workspacePath, { recursive: true, force: true }).catch(() => undefined);
});

test('a plan whose agent stopped stays open with the reason, and can still be closed', async () => {
  const sessionId = await createTestSession(page, workspacePath, { title: 'Test Plan Without Agent' });
  await insertUserPrompt(page, sessionId, 'Plan the change');
  await insertPendingExitPlanMode(page, sessionId, 'plans/change.md');

  const sessionItem = page.locator(`#session-list-item-${sessionId}`);
  await expect(sessionItem).toBeVisible({ timeout: TEST_TIMEOUTS.MEDIUM });
  await sessionItem.click();
  await waitForExitPlanMode(page, TEST_TIMEOUTS.VERY_LONG);

  const card = page.getByTestId('exit-plan-mode-widget');
  const reason = card.getByTestId('exit-plan-mode-error');
  await approveExitPlanMode(page);
  await expect(reason).toContainText('no longer waits for this plan');
  await expect(card).toHaveAttribute('data-state', 'pending');

  await denyExitPlanModeWithFeedback(page, 'Use fewer steps');
  await expect(reason).toContainText('no longer waits for this plan');
  await expect(card).toHaveAttribute('data-state', 'pending');

  await cancelExitPlanMode(page);
  // The card shows a stopped plan as denied.
  await expect(card).toHaveAttribute('data-state', 'denied');
});
