/** A scenario that the plan defines, from acceptance scenarios or from older runbooks. */
export interface PlanScenario {
  /** `AS-n` for an acceptance scenario, or `RB-n` for a manual testing runbook. */
  id: string;
  title: string;
  /** The Markdown text below the scenario heading. */
  text: string;
  startingState?: string;
  action?: string;
  /** Always absent for runbooks, which have no fixed format for the expected outcome. */
  expected?: string;
  services?: string;
}

type ScenarioField = 'startingState' | 'action' | 'expected' | 'services';

const SCENARIO_FIELDS: Record<string, ScenarioField> = {
  'starting state': 'startingState',
  action: 'action',
  'expected result': 'expected',
  services: 'services',
};

// Also accepts a list marker and bold labels, for example `- **Action:** text`.
const FIELD_PATTERN =
  /^ {0,3}(?:[-*] +)?(?:\*\*)?(starting state|action|expected result|services)(?:\*\*)? *:(?:\*\*)?(.*)$/i;
const SCENARIO_HEADING_PATTERN = /^(AS-\d+[a-z]?)\b\s*[:.–—-]?\s*(.*)$/i;

interface MarkdownLine {
  text: string;
  inFence: boolean;
  heading?: { level: number; title: string };
}

function readMarkdownLines(markdown: string): MarkdownLine[] {
  let openFence: string | undefined;
  return markdown.split(/\r?\n/).map((text) => {
    if (openFence) {
      const closing = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(text)?.[1];
      if (closing && closing[0] === openFence[0] && closing.length >= openFence.length) {
        openFence = undefined;
      }
      return { text, inFence: true };
    }

    openFence = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/.exec(text)?.[1];
    if (openFence) {
      return { text, inFence: true };
    }

    const heading = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(text);
    return {
      text,
      inFence: false,
      heading: heading ? { level: heading[1].length, title: heading[2] } : undefined,
    };
  });
}

/**
 * Returns the lines of each `## <name>` section. Text after the name is permitted, because some
 * plans have headings such as `## Manual Testing Runbooks (scoped to plan 12)`.
 */
function readSectionLines(markdown: string, name: string): MarkdownLine[] {
  const lines: MarkdownLine[] = [];
  let inSection = false;
  for (const line of readMarkdownLines(markdown)) {
    if (line.heading && line.heading.level <= 2) {
      inSection =
        line.heading.level === 2 && line.heading.title.toLowerCase().startsWith(name.toLowerCase());
    } else if (inSection) {
      lines.push(line);
    }
  }
  return lines;
}

/** Returns the text of the `## <name>` section, or an empty string when it does not exist. */
export function getPlanSectionText(markdown: string, name: string): string {
  return joinLines(readSectionLines(markdown, name));
}

function joinLines(lines: MarkdownLine[]): string {
  return lines
    .map((line) => line.text)
    .join('\n')
    .trim();
}

function splitAtSubheadings(
  lines: MarkdownLine[]
): Array<{ title: string; lines: MarkdownLine[] }> {
  const blocks: Array<{ title: string; lines: MarkdownLine[] }> = [];
  for (const line of lines) {
    if (line.heading?.level === 3) {
      blocks.push({ title: line.heading.title, lines: [] });
    } else {
      blocks.at(-1)?.lines.push(line);
    }
  }
  return blocks;
}

function parseScenarioFields(lines: MarkdownLine[]): Partial<Record<ScenarioField, string>> {
  const values = new Map<ScenarioField, string[]>();
  let current: string[] | undefined;
  for (const line of lines) {
    const match = line.inFence ? null : FIELD_PATTERN.exec(line.text);
    const field = match ? SCENARIO_FIELDS[match[1].toLowerCase()] : undefined;
    if (match && field && !values.has(field)) {
      current = [match[2]];
      values.set(field, current);
    } else {
      current?.push(line.text);
    }
  }

  const fields: Partial<Record<ScenarioField, string>> = {};
  for (const [field, valueLines] of values) {
    const value = valueLines.join('\n').trim();
    if (value) {
      fields[field] = value;
    }
  }
  return fields;
}

/**
 * Reads the scenarios that the plan defines. Plans without acceptance scenarios use each `###`
 * heading in `## Manual Testing Runbooks`. Returns an empty list when the plan has neither section.
 */
export function parsePlanScenarios(planDetails: string): PlanScenario[] {
  const acceptanceScenarios = splitAtSubheadings(
    readSectionLines(planDetails, 'Acceptance Scenarios')
  ).flatMap((block): PlanScenario[] => {
    const match = SCENARIO_HEADING_PATTERN.exec(block.title);
    if (!match) {
      return [];
    }
    const id = match[1].toUpperCase();
    return [
      {
        id,
        title: match[2] || id,
        text: joinLines(block.lines),
        ...parseScenarioFields(block.lines),
      },
    ];
  });
  if (acceptanceScenarios.length > 0) {
    return acceptanceScenarios;
  }

  return splitAtSubheadings(readSectionLines(planDetails, 'Manual Testing Runbooks')).map(
    (block, index) => ({
      id: `RB-${index + 1}`,
      title: block.title,
      text: joinLines(block.lines),
    })
  );
}
