import type { ProjectConfig } from '$lib/ipc/commands';

export const LITERARY_PROJECT_TYPE = 'literary-study';

export function isLiteraryStudyProject(config: ProjectConfig | null | undefined): boolean {
  return config?.project.type === LITERARY_PROJECT_TYPE;
}
