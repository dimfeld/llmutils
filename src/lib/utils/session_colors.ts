import type { MessageCategory } from '#lib/types/session.js';
import type { DisplayCategory } from './message_formatting.js';

/** The text color of a transcript message. Every color must be readable in both themes. */
export function categoryColorClass(category: MessageCategory | DisplayCategory): string {
  switch (category) {
    case 'llmOutput':
    case 'userInput':
      return 'text-foreground';
    case 'lifecycle':
      return 'text-emerald-700 dark:text-emerald-400';
    case 'toolUse':
    case 'fileChange':
    case 'command':
      return 'text-cyan-800 dark:text-cyan-400';
    case 'progress':
      return 'text-blue-700 dark:text-blue-400';
    case 'error':
      return 'text-red-700 dark:text-red-400';
    case 'structured':
    case 'log':
    default:
      return 'text-muted-foreground';
  }
}
