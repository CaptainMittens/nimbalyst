export const SESSION_CONTROL = 'ai:command-center-control';

export interface SessionControls {
  queuePaused: boolean;
  hostTurnId?: string;
  canRedirect: boolean;
}

export type ControlAction = 'pause' | 'resume' | 'redirect' | 'stop';

export interface ControlResult {
  success: boolean;
  cancelled?: boolean;
  message: string;
}
