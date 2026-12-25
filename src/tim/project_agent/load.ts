import type { Database } from 'bun:sqlite';

import { getProjectSetting } from '../db/project_settings.js';
import {
  parseProjectAgentSetting,
  PROJECT_AGENT_SETTING_KEY,
  type ProjectAgentSettings,
} from './settings.js';

export function getProjectAgentSettings(db: Database, projectId: number): ProjectAgentSettings {
  return parseProjectAgentSetting(getProjectSetting(db, projectId, PROJECT_AGENT_SETTING_KEY));
}
