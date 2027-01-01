import { appendQualityGuidance } from './quality.js';
import * as path from 'path';
import type { PlanSchema, PlanWithLegacyMetadata } from './planSchema.js';
import type { TimConfig } from './configSchema.js';
import { buildPlanContextPrompt, isURL } from './context_helpers.js';
import { getGitRoot } from '../common/git.js';
import type { Executor } from './executors/types.js';

/**
 * Options for building execution prompts
 */
export interface ExecutionPromptOptions {
  executor: Executor;
  planData: PlanSchema;
  planFilePath: string;
  baseDir: string;
  config: TimConfig;
  task?: {
    title: string;
    description?: string;
    files?: string[];
  };
  filePathPrefix?: string;
  includeCurrentPlanContext?: boolean;
  includeProjectContext?: boolean;
  referenceArtifactPaths?: string[];
}

/**
 * Build the project or phase context section of a prompt
 */
export function buildProjectContextSection(planData: PlanSchema): string {
  const legacyPlan = planData as PlanWithLegacyMetadata;
  const parts: string[] = [];

  if (legacyPlan.project?.goal) {
    // We have a project-level context
    parts.push(
      `# Project Goal: ${legacyPlan.project.goal}\n`,
      'These instructions define a particular task of a feature implementation for this project'
    );

    if (legacyPlan.project.details) {
      parts.push(`## Project Details:\n\n${legacyPlan.project.details}\n`);
    }

    if (planData.goal) {
      parts.push(
        `# Current Phase Goal: ${planData.goal}\n\n## Phase Details:\n\n${planData.details}\n`
      );
    } else {
      parts.push(`## Phase Details:\n\n${planData.details}\n`);
    }
  } else {
    // No project-level context, use phase as top-level
    if (planData.goal) {
      parts.push(
        `# Project Goal: ${planData.goal}\n\n## Project Details:\n\n${planData.details}\n`
      );
    } else {
      parts.push(`## Project Details:\n\n${planData.details}\n`);
    }
  }

  return parts.join('\n');
}

/**
 * Build a documentation URLs section
 */
export function buildDocumentationSection(
  docs: string[] | undefined,
  isURL: (str: string) => boolean
): string {
  if (!docs || docs.length === 0) {
    return '';
  }

  const docURLs = docs.filter(isURL);
  if (docURLs.length === 0) {
    return '';
  }

  let section = `## Documentation URLs\n\n`;
  docURLs.forEach((url) => {
    section += `- ${url}\n`;
  });
  section += `\n`;

  return section;
}

export interface ReferenceArtifactsSectionOptions {
  /**
   * Controls the tense of the explanatory sentence. Planning-time prompts
   * (generate) promise the files will be present during execution; execution
   * and chat prompts state the files are present now.
   */
  phase?: 'planning' | 'execution';
}

/**
 * Build the canonical `## Reference Artifacts` prompt section shared by the
 * generate, execution, and chat prompts. Returns '' when there are no paths so
 * the section is omitted. Only the tense-specific explanatory sentence differs
 * between planning and execution so the wording cannot drift across call sites.
 */
export function buildReferenceArtifactsSection(
  referenceArtifactPaths: string[] | undefined,
  options: ReferenceArtifactsSectionOptions = {}
): string {
  if (!referenceArtifactPaths || referenceArtifactPaths.length === 0) {
    return '';
  }

  const phase = options.phase ?? 'execution';
  const explanation =
    phase === 'planning'
      ? `These files are persistent reference artifacts in a git-excluded cache under .tim/reference-artifacts. They will be present at the same paths during execution, so the generated plan may reference these paths directly when the implementing agent should inspect or use the files.`
      : `These files are persistent reference artifacts in a git-excluded cache under .tim/reference-artifacts. They are present at these exact paths, so reference these paths directly when you need to inspect or use the files.`;

  let section = `## Reference Artifacts\n\n`;
  section += `${explanation}\n\n`;
  section += `Reference material files:\n`;
  referenceArtifactPaths.forEach((artifactPath) => {
    section += `- ${artifactPath}\n`;
  });
  section += `\n`;

  return section;
}

/**
 * Build a prompt section that lists issue tracker URLs linked to the work. Returns an empty
 * string when there are no URLs.
 */
export function buildLinkedIssuesSection(issueUrls: readonly string[] | undefined): string {
  const urls = [...new Set((issueUrls ?? []).map((url) => url.trim()).filter(Boolean))];
  if (urls.length === 0) {
    return '';
  }

  let section = `## Linked Issues\n\n`;
  section += `These issue tracker URLs are linked to this work. Read them if the issue details would help:\n`;
  urls.forEach((url) => {
    section += `- ${url}\n`;
  });
  section += `\n`;

  return section;
}

/**
 * Build a file list section (for rmfilter paths or work files)
 */
export async function buildFileListSection(
  files: string[] | undefined,
  baseDir: string,
  filePathPrefix?: string,
  sectionTitle: string = 'Relevant Files',
  sectionDescription?: string
): Promise<string> {
  if (!files || files.length === 0) {
    return '';
  }

  const parts: string[] = [`\n## ${sectionTitle}`];

  if (sectionDescription) {
    parts.push(`\n${sectionDescription}`);
  }

  const gitRoot = await getGitRoot(baseDir);
  const prefix = filePathPrefix || '';

  // Strip parenthetical comments from filenames and make paths relative
  const cleanFiles = files
    .filter((file) => !file.startsWith('-')) // Filter out flags (for rmfilter)
    .map((file) => {
      const cleanFile = file.replace(/\s*\([^)]*\)\s*$/, '').trim();
      const relativePath = path.isAbsolute(cleanFile)
        ? path.relative(gitRoot, cleanFile)
        : cleanFile;
      return `- ${prefix}${relativePath}`;
    });

  if (cleanFiles.length === 0) {
    return '';
  }

  parts.push(...cleanFiles);
  return parts.join('\n');
}

export async function buildExecutionPromptWithoutSteps(
  options: ExecutionPromptOptions
): Promise<string> {
  const {
    executor,
    planData,
    planFilePath,
    baseDir,
    config,
    task,
    filePathPrefix,
    includeCurrentPlanContext = true,
    includeProjectContext = true,
    referenceArtifactPaths,
  } = options;

  const promptParts: string[] = [];

  // Add project/phase context
  const projectContext = includeProjectContext ? buildProjectContextSection(planData) : '';
  if (projectContext) {
    promptParts.push(projectContext);
  }

  // Add parent plan context and sibling plans information
  const planContext = await buildPlanContextPrompt({
    planData,
    planFilePath,
    baseDir,
    configBaseDir: config.isUsingExternalStorage ? config.externalRepositoryConfigDir : undefined,
    includeCurrentPlanContext,
  });
  if (planContext) {
    promptParts.push(planContext);
  }

  // Add the work description if provided
  if (task) {
    promptParts.push(`## ${task.title}\n`);
    if (task.description) {
      promptParts.push(task.description);
    }

    const gitRoot = await getGitRoot(baseDir);
    const relativePlanPath = path.isAbsolute(planFilePath)
      ? path.relative(gitRoot, planFilePath)
      : planFilePath;
    const planDescription = includeProjectContext
      ? 'This is the plan file whose details are above. You can read it to check the plan again.'
      : 'Read this plan file if you need more high-level context. Your assignment should contain the details needed for your work.';
    const planFileReference = `\n## Plan File\n\n- ${relativePlanPath}: ${planDescription} Plan files in \`.tim/plans\` are excluded from source control, so they do not need to be committed.\n`;
    promptParts.push(planFileReference);

    // Add work files if available
    if (task.files && task.files.length > 0) {
      const fileSection = await buildFileListSection(
        task.files,
        baseDir,
        filePathPrefix,
        'Relevant Files',
        'These are relevant files for this work. If you think additional files are relevant, you can update them as well.'
      );
      if (fileSection) {
        promptParts.push(fileSection);
      }
    }
  } else {
    // For stub plans, add rmfilter paths if available
    if (planData.rmfilter?.length) {
      const fileSection = await buildFileListSection(
        planData.rmfilter,
        baseDir,
        filePathPrefix,
        'Potential file paths to look at'
      );
      if (fileSection) {
        promptParts.push(fileSection);
      }
    }
  }

  // Add documentation URLs
  const docSection = buildDocumentationSection(planData.docs, isURL);
  if (docSection) {
    promptParts.push(docSection);
  }

  const referenceArtifactsSection = buildReferenceArtifactsSection(referenceArtifactPaths);
  if (referenceArtifactsSection) {
    promptParts.push(referenceArtifactsSection);
  }

  // Add execution guidelines
  const executionGuidelines = buildExecutionGuidelines(executor, planData.id);
  promptParts.push(executionGuidelines);

  return appendQualityGuidance(promptParts.join('\n'), config.quality);
}

/**
 * Build execution guidelines section
 */
function buildExecutionGuidelines(executor: Executor, planId: number): string {
  let todoDirections = executor.todoDirections;
  if (todoDirections) {
    todoDirections = `### Track Your Progress
Create a TODO list to organize your work:
- Break down the task into specific, actionable items
- Include items for code changes, tests, and verification
- Track which items are completed as you progress
- Update the list if you discover additional work needed
${todoDirections}
`;
  }

  return `
## Execution Guidelines

${todoDirections || ''}

### Verify Your Work
After implementing changes, run the build, tests, and linting, and fix any issues before considering the task complete. Keep changes focused on the task: no debug code and no modifications to unrelated parts of the code.

### Evidence Artifacts
Evidence is optional. You do not have to make evidence for a task. But if your work or verification produces output that helps a person check the result, such as a screenshot, a rendered image or video of a game or UI, or a sample of generated output, we encourage you to attach it to the plan:

\`tim artifact add ${planId} <file> --evidence -m "<what the file shows>"\`

The \`-m\` message is optional. Each command adds a new artifact and keeps the earlier ones. Do not commit these files to the repository only to attach them.`;
}
