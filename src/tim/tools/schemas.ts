import * as z from 'zod/v4';
import { prioritySchema } from '../planSchema.js';

export const getPlanParameters = z
  .object({
    plan: z.number().int().positive().describe('Numeric plan ID'),
  })
  .describe('Retrieve the full plan text for a given plan ID');

export type GetPlanArguments = z.infer<typeof getPlanParameters>;

export const attachPlanArtifactParameters = z
  .object({
    planId: z.number().int().positive().describe('Numeric plan ID'),
    filePath: z.string().min(1).describe('Path to the file to attach'),
    message: z.string().optional().describe('Optional message to associate with the artifact'),
    reference: z
      .boolean()
      .optional()
      .describe('Attach as a reference artifact; message becomes the reference description'),
    evidence: z
      .boolean()
      .optional()
      .describe(
        'Attach as evidence of the completed work, such as a screenshot. Do not combine with reference'
      ),
  })
  .refine((args) => !(args.reference && args.evidence), {
    message: 'An artifact cannot be both reference and evidence',
  })
  .describe('Attach a file artifact to a plan');

export type AttachPlanArtifactArguments = z.infer<typeof attachPlanArtifactParameters>;

export const updatePlanDetailsParameters = z
  .object({
    plan: z.number().int().positive().describe('Numeric plan ID'),
    details: z.string().describe('New details text to add or replace within the generated section'),
    append: z
      .boolean()
      .optional()
      .default(false)
      .describe(
        'If true, append the new details to existing generated content. If false, replace existing generated content (default: false)'
      ),
  })
  .describe('Update plan details within the delimiter-bounded generated section');

export type UpdatePlanDetailsArguments = z.infer<typeof updatePlanDetailsParameters>;

export const listReadyPlansParameters = z
  .object({
    priority: prioritySchema
      .optional()
      .describe('Filter by priority level (low|medium|high|urgent|maybe)'),
    limit: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Maximum number of plans to return (default: all)'),
    pendingOnly: z
      .boolean()
      .optional()
      .default(false)
      .describe('Show only pending plans, exclude in_progress (default: false)'),
    sortBy: z
      .enum(['priority', 'id', 'title', 'created', 'updated'])
      .optional()
      .default('priority')
      .describe('Sort field (default: priority)'),
    tags: z
      .array(z.string())
      .optional()
      .describe('Filter to plans that include any of the provided tags'),
    epic: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Filter to plans belonging to this epic (directly or indirectly)'),
  })
  .describe('List all ready plans that can be executed');

export type ListReadyPlansArguments = z.infer<typeof listReadyPlansParameters>;

export const createPlanParameters = z
  .object({
    title: z
      .string()
      .optional()
      .describe('Plan title. If omitted, a title is generated from the goal and details.'),
    goal: z.string().optional().describe('High-level goal'),
    details: z.string().optional().describe('Plan details (markdown)'),
    priority: prioritySchema.optional().describe('Priority level'),
    parent: z.number().int().positive().optional().describe('Parent plan ID'),
    basePlan: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "Plan ID whose branch this plan's branch stacks on, for stacked PRs. Omit to branch from trunk. This sets branch stacking only; use dependsOn to order the work."
      ),
    dependsOn: z
      .array(z.number().int().positive())
      .optional()
      .describe('Plan IDs blocking this plan, including direct children'),
    discoveredFrom: z
      .number()
      .int()
      .positive()
      .optional()
      .describe('Plan ID this was discovered from'),
    assignedTo: z.string().optional().describe('Username to assign plan to'),
    issue: z.array(z.string()).optional().describe('Task tracker issue URLs'),
    docs: z.array(z.string()).optional().describe('Documentation file paths'),
    tags: z.array(z.string()).optional().describe('Tags to assign to the plan'),
    container: z.boolean().optional().describe('Deprecated legacy flag. Use epic instead.'),
    epic: z
      .boolean()
      .optional()
      .describe(
        'Mark plan as an epic for organizing children plans with no implementation work in the plan itself'
      ),
    temp: z.boolean().optional().describe('Mark as temporary plan'),
  })
  .describe('Create a new plan file');

export type CreatePlanArguments = z.infer<typeof createPlanParameters>;
