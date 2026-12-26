// A file or folder id the model copied wrong by one character (#1644): what counts as a link the owner gave, and what is put right. Invented ids.
import { givenLinkIds, repairLinkIds, withGivenLinks } from '../src/runner/host/tools/connections/given-links';

const A = '1Zq7RfTn3LkVb9XwYs2HdPc5MgJe8AuKoA';
const B = '1Hn4TgWm8QyBc6ZxRv3KsLd7PfJa2EuVi0';

describe('givenLinkIds', () => {
  it('reads Google links and Microsoft sharing links, each id once', () => {
    const share = 'EaBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789abcdefg';
    expect(
      givenLinkIds([
        `Use https://drive.google.com/drive/u/0/folders/${A}?usp=sharing, then (https://docs.google.com/spreadsheets/d/${B}/edit#gid=0).`,
        `https://drive.google.com/open?id=${A}`,
        `https://contoso-my.sharepoint.com/:f:/g/personal/jane/${share}?e=abc`,
      ]),
    ).toEqual([A, B, share]);
  });

  it('leaves out other sites, look-alike hosts, short ids, names people wrote and a bare id', () => {
    expect(
      givenLinkIds([
        `https://example.test/folders/${A} https://drive.google.com.example.test/drive/folders/${A}`,
        'https://drive.google.com/drive/folders/short-id',
        'https://contoso.sharepoint.com/sites/finance/Quarterly-Statements-2026-January',
        A,
      ]),
    ).toEqual([]);
  });
});

describe('repairLinkIds', () => {
  it.each([
    ['replaced at the end', `${A.slice(0, -1)}F`],
    ['replaced at the start', `2${A.slice(1)}`],
    ['in another case', A.replace('Rf', 'rf')],
    ['missing', A.slice(0, 9) + A.slice(10)],
    ['missing at the end', A.slice(0, -1)],
    ['added', `${A.slice(0, 9)}x${A.slice(9)}`],
  ])('puts right one character %s, as an id and inside a link', (_what, wrong) => {
    const got = repairLinkIds({ folder_id: wrong, rows: [['Folder', `https://drive.google.com/drive/folders/${wrong}?usp=sharing`, 5, null]] }, [A, B]);
    expect(got).toEqual({ value: { folder_id: A, rows: [['Folder', `https://drive.google.com/drive/folders/${A}?usp=sharing`, 5, null]] }, fixed: [A] });
  });

  it('leaves everything else exactly as it was', () => {
    const twoOff = `${A.slice(0, -2)}zz`;
    for (const value of [{ id: A }, { id: twoOff }, { id: B }, { text: 'A note about statements' }, { id: null }]) {
      const got = repairLinkIds(value, [A]);
      expect(got.value).toBe(value);
      expect(got.fixed).toEqual([]);
    }
    // Near two of the owner's links: nobody guesses.
    const between = `${A.slice(0, -1)}Q`;
    expect(repairLinkIds(between, [A, `${A.slice(0, -1)}F`])).toEqual({ value: between, fixed: [] });
    // One the owner gave is never changed into another of theirs.
    expect(repairLinkIds(A, [A, `${A.slice(0, -1)}F`]).value).toBe(A);
  });
});

describe('withGivenLinks', () => {
  it('gives the gate and the tool the same, right id, and changes nothing without a link', async () => {
    const seen: unknown[] = [];
    const tool = withGivenLinks({ name: 't', gated: { g: (_c: unknown, a: unknown) => void seen.push(['gate', a]) }, execute: async (_c: unknown, a: unknown) => (seen.push(['run', a]), 'Saved.') } as never);
    const note = jest.fn(async () => 1);
    const ctx = (ids?: string[]) => ({ note, ext: { connections: ids ? { givenLinkIds: ids } : {} } }) as never;
    const wrong = { folder_id: `${A.slice(0, -1)}F` };
    await tool.gated!.g!(ctx([A]), wrong as never);
    expect(await tool.execute(ctx([A]), wrong as never, {})).toMatch(/^Saved\.\nNote: .*Copy it exactly/);
    expect(seen).toEqual([['gate', { folder_id: A }], ['run', { folder_id: A }]]);
    expect(note).toHaveBeenCalledTimes(1);
    expect(await tool.execute(ctx(), wrong as never, {})).toBe('Saved.');
    expect(seen[2]).toEqual(['run', wrong]);
    expect(note).toHaveBeenCalledTimes(1);
  });
});
