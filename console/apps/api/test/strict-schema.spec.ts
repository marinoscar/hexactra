// The strict-mode check the tool-schema specs share (#675, #1117): it refuses what OpenAI refuses, now also a lookaround in a pattern,
// and the web toolset's schemas pass it (a lookaround in web_search's `site` failed every run with web search on, #1117).
import { z } from 'zod';
import { filesTools } from '@marinoscar/hexactra-files-agent/tools';
import { webTools } from '@marinoscar/hexactra-web-agent/tools';
import { jsonSchemaOf, strictViolations } from './helpers/strict-schema';

describe('strictViolations', () => {
  it('refuses a lookahead or lookbehind in a pattern, anywhere, and accepts a plain one', () => {
    const shape = (re: RegExp) => jsonSchemaOf(z.object({ site: z.string().regex(re).nullable() }));
    expect(strictViolations('t', shape(/^(?=.{1,253}$)[a-z.]+$/))).toEqual(['t.site|: a pattern may not use a lookahead or lookbehind']);
    expect(strictViolations('t', shape(/^(?!www)[a-z.]+$/))).toHaveLength(1);
    expect(strictViolations('t', shape(/^(?<=a)b$/))).toHaveLength(1);
    expect(strictViolations('t', shape(/^[a-z]+(?:\.[a-z]+)+$/))).toEqual([]);
  });

  it('accepts every file tool as the provider receives it (E57.12)', () => {
    expect(filesTools.length).toBeGreaterThanOrEqual(5);
    for (const tool of filesTools as unknown as { name: string; parameters: unknown }[]) expect(strictViolations(tool.name, jsonSchemaOf(tool.parameters))).toEqual([]);
  });

  it('accepts every web tool as the provider receives it', () => {
    for (const tool of webTools as unknown as { name: string; parameters: unknown }[]) expect(strictViolations(tool.name, jsonSchemaOf(tool.parameters))).toEqual([]);
  });
});
