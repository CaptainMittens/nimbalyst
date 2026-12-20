import { historyManager } from '../HistoryManager';
import { listWindowsWithProject } from '../window/windowState';
import { dirtyEditorRegistry } from './DirtyEditorRegistry';
import { ProjectFileService } from './ProjectFileService';

// Editor and board writes must share the same workspace lock and dirty-file checks.
export const projectFiles = new ProjectFileService(historyManager, (file) => dirtyEditorRegistry.isDirty(file));

export function broadcastProjectFileWrite(
  workspace: string,
  receipt: Awaited<ReturnType<ProjectFileService['write']>>,
) {
  for (const window of listWindowsWithProject(workspace)) {
    window.webContents.send('project-fs:changed', receipt);
  }
}
