// The text side of titles (E55.2, #1095): what the title model reads (masked, without value marks) and how its answer becomes a title.
import { cleanTitle, TITLE_INPUT_MAX, TITLE_MAX, titleInput } from '../src/run-titles/title-text';

describe('titleInput', () => {
  it('keeps an ordinary inserted value, masks a sensitive one, and drops the value marks', () => {
    const got = titleInput('Send ONE text to ⟦Valeria Marin⟧ at ⟦+1 415 555 0134⟧ saying "⟦I hope you feel better soon⟧".', 'Send a Text Message');
    expect(got).toContain('Saved task: Send a Text Message');
    expect(got).toContain('Valeria Marin');
    expect(got).toContain('I hope you feel better soon');
    expect(got).not.toContain('415 555 0134');
    expect(got).not.toMatch(/[⟦⟧]/u);
  });

  it('masks a free-text goal as a whole: an email, a card number and a token never reach the model', () => {
    const got = titleInput('Email person@example.test, pay with 4111 1111 1111 1111 and use the key sk-live-abcdefghijklmnopqrstuvwxyz012345.');
    expect(got).not.toContain('person@example.test');
    expect(got).not.toContain('4111 1111 1111 1111');
    expect(got).not.toContain('abcdefghijklmnopqrstuvwxyz012345');
    expect(got.startsWith('Text: Email ')).toBe(true);
  });

  it('reads only the start of a long goal, on one line', () => {
    const got = titleInput(`Book a table.\n${'Then check the page again. '.repeat(400)}`);
    expect(got.length).toBeLessThanOrEqual(TITLE_INPUT_MAX + 'Text: '.length);
    expect(got).not.toContain('\n');
  });
});

describe('cleanTitle', () => {
  it('takes the first line, without quotes, a "Title:" lead or a full stop', () => {
    expect(cleanTitle('"Text Valeria: feel better soon."')).toBe('Text Valeria: feel better soon');
    expect(cleanTitle('Title: Pay the water bill\nIt pays the bill on the utility site.')).toBe('Pay the water bill');
    expect(cleanTitle('\n\n  **Compare travel strollers**  ')).toBe('Compare travel strollers');
  });

  it('masks a value the model copied, and removes value marks', () => {
    const got = cleanTitle('Email person@example.test about ⟦dinner⟧');
    expect(got).not.toContain('person@example.test');
    expect(got).toContain('dinner');
    expect(got).not.toMatch(/[⟦⟧]/u);
  });

  it('cuts a long answer at a word, within the column', () => {
    const got = cleanTitle('Check the electricity bill and '.repeat(12));
    expect(got.length).toBeLessThanOrEqual(TITLE_MAX);
    expect(got.endsWith('…')).toBe(true);
    expect(got).not.toMatch(/ …$/u);
  });

  it('is empty for no answer', () => {
    expect(cleanTitle('')).toBe('');
    expect(cleanTitle(null)).toBe('');
    expect(cleanTitle('  \n "" ')).toBe('');
  });
});
