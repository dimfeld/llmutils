import { describe, expect, test } from 'vitest';

import { PROOF_FAILURE_MARKERS } from './marked_block.js';
import { buildProofNoteText, setProofNoteBlock } from './plan_note.js';
import type { StoredProofResult } from './results_schema.js';

const { start: PROOF_NOTE_START, end: PROOF_NOTE_END } = PROOF_FAILURE_MARKERS;
const block = (text: string): string => `${PROOF_NOTE_START}\n${text}\n${PROOF_NOTE_END}`;

describe('setProofNoteBlock', () => {
  test('adds, replaces, and removes the block in an empty note', () => {
    const first = setProofNoteBlock('', 'One');
    expect(first).toBe(block('One'));
    const second = setProofNoteBlock(first, 'Two');
    expect(second).toBe(block('Two'));
    expect(setProofNoteBlock(second, undefined)).toBe('');
  });

  test.each(['Text', '\n\n  Text\n\n\nMore  \n', 'a\r\nb\r\n'])(
    'does not change the text of the user: %j',
    (userText) => {
      const first = setProofNoteBlock(userText, 'One');
      expect(first).toBe(`${block('One')}\n\n${userText}`);
      const second = setProofNoteBlock(first, 'Two');
      expect(second).toBe(`${block('Two')}\n\n${userText}`);
      expect(setProofNoteBlock(second, undefined)).toBe(userText);
    }
  );

  test('keeps text that the user put before the block', () => {
    expect(setProofNoteBlock(`Before\n\n${block('One')}\n\nAfter`, 'Two')).toBe(
      `${block('Two')}\n\nBefore\n\n\n\nAfter`
    );
  });

  test.each([`${PROOF_NOTE_START}\nOne\n\nText`, `One\n${PROOF_NOTE_END}\n\nText`])(
    'does not delete text when a marker is absent',
    (note) => {
      expect(setProofNoteBlock(note, undefined)).toBe(note);
      const updated = setProofNoteBlock(note, 'Two');
      expect(updated).toBe(`${block('Two')}\n\n${note}`);
      expect(setProofNoteBlock(updated, 'Three')).toBe(`${block('Three')}\n\n${note}`);
      expect(setProofNoteBlock(updated, undefined)).toBe(note);
    }
  );
});

describe('buildProofNoteText', () => {
  const result: StoredProofResult = {
    scenarios: [
      {
        id: 'AS-1',
        source: 'acceptance',
        title: 'First',
        checks: [
          { title: 'A', state: 'fail' },
          { title: 'B', state: 'fail' },
        ],
      },
      {
        id: 'AS-2',
        source: 'acceptance',
        title: 'Second',
        checks: [{ title: 'C', state: 'pass' }],
      },
    ],
  };

  test('lists each failed scenario one time', () => {
    expect(buildProofNoteText(result)).toBe(
      '**Proof result: Failed.** Proof found failures.\n\nFailed scenarios:\n\n- AS-1: First'
    );
  });

  test('has the number of fix sessions and the stop reason', () => {
    expect(
      buildProofNoteText({ ...result, fixLoop: { sessions: 1, stopReason: 'no_change' } })
    ).toContain(
      'tim was not able to fix all failures that proof found. It ran 1 fix session, and stopped because the last fix session changed no code.'
    );
  });

  test('is absent without a failure', () => {
    expect(
      buildProofNoteText({
        scenarios: [result.scenarios[1]],
        fixLoop: { sessions: 1, stopReason: 'passed_or_gaps' },
      })
    ).toBeUndefined();
  });
});
