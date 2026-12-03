// E59.3 (#1294): the pre-flight's pure rules: the node and version checks, the connections and sites the last runs used, the note
// and the stored row.
import { goalSites, nodeItems, noSavedLoginItem, preflightHeadline, preflightNote, preflightStatus, readPreflight, signedInSites, usedConnectionLabels } from '../src/schedules/preflight';

const host = (over: Record<string, unknown> = {}) => ({ id: 'h1', name: 'home-mini', version: '0.2.0', online: true, draining: false, ...over });
const task = (over: Record<string, unknown> = {}) => ({ hostId: null, hostFallback: true, needsBrowser: 'auto', ...over });

describe('pre-flight: the node', () => {
  it('an online node of the same version is ready', () => {
    expect(nodeItems({ task: task(), hosts: [host()], fabricVersion: '0.2.0' })).toEqual({ checked: ['node', 'version'], items: [] });
  });

  it('no node online', () => {
    expect(nodeItems({ task: task(), hosts: [host({ online: false })], fabricVersion: '0.2.0' }).items.map((i) => i.code)).toEqual(['NO_NODE_ONLINE']);
  });

  it("the task's own node offline: a problem without fallback, none when another node takes the run", () => {
    const hosts = [host({ online: false }), host({ id: 'h2', name: 'spare' })];
    expect(nodeItems({ task: task({ hostId: 'h1', hostFallback: false }), hosts, fabricVersion: null }).items).toEqual([expect.objectContaining({ code: 'NODE_OFFLINE', text: expect.stringContaining('"home-mini" is offline'), fix: { label: 'Open Fleet', link: '/fleet' } })]);
    expect(nodeItems({ task: task({ hostId: 'h1', hostFallback: true }), hosts, fabricVersion: null }).items).toEqual([]);
  });

  it('a node no longer enrolled', () => {
    expect(nodeItems({ task: task({ hostId: 'gone' }), hosts: [host()], fabricVersion: null }).items.map((i) => i.code)).toEqual(['NODE_MISSING']);
  });

  it('an agent older than the fabric must be updated; a console older than the node too', () => {
    expect(nodeItems({ task: task(), hosts: [host({ version: '0.1.9' })], fabricVersion: '0.2.0' }).items).toEqual([expect.objectContaining({ check: 'version', code: 'NODE_OUTDATED', text: expect.stringContaining('hexactra agent update') })]);
    expect(nodeItems({ task: task(), hosts: [host({ version: '0.3.0' })], fabricVersion: '0.2.0' }).items.map((i) => i.code)).toEqual(['CONSOLE_OUTDATED']);
  });

  it('an unreachable fabric is a problem; a task that never opens a browser needs no node', () => {
    expect(nodeItems({ task: task(), hosts: null, fabricVersion: null }).items.map((i) => i.code)).toEqual(['FABRIC_UNREACHABLE']);
    expect(nodeItems({ task: task({ needsBrowser: 'never' }), hosts: [], fabricVersion: null })).toEqual({ checked: [], items: [] });
  });
});

describe('pre-flight: connections and sites', () => {
  it('the labels the connection tools wrote in the steps', () => {
    expect(usedConnectionLabels([{ args: { connection: 'Work', subject: 'x' } }, { args: { url: 'https://a.test' } }, { args: null }, { args: { connection: 'Work' } }, { args: { connection: 'Personal' } }])).toEqual(['Work', 'Personal']);
  });

  it('the sites a goal names: links and bare domains, never an email address', () => {
    expect(goalSites('Keep my AT&T session active.\n1. Go to https://www.att.com/acctmgmt/billing and check marriott.com. Mail o@marin.cr')).toEqual(['att.com', 'marriott.com']);
  });

  it('a site the last runs signed into, and whether the latest of them used a saved login', () => {
    const goal = 'Keep my Marriott session active: https://www.marriott.com/loyalty';
    // Newest first: the latest run asked the owner (no saved login), an earlier one used one.
    expect(signedInSites(goal, [{ savedLoginSites: [], askedForLogin: true }, { savedLoginSites: ['marriott.com'], askedForLogin: false }])).toEqual([{ site: 'marriott.com', savedLoginUsed: false }]);
    expect(signedInSites(goal, [{ savedLoginSites: ['marriott.com'], askedForLogin: true }])).toEqual([{ site: 'marriott.com', savedLoginUsed: true }]);
    // A site no run signed into is not checked; a question is not tied to a site when the goal names two.
    expect(signedInSites(goal, [{ savedLoginSites: [], askedForLogin: false }])).toEqual([]);
    expect(signedInSites('a.com and b.com', [{ savedLoginSites: [], askedForLogin: true }])).toEqual([]);
    expect(noSavedLoginItem('marriott.com', 'builtin')).toEqual({ check: 'saved_login', code: 'NO_SAVED_LOGIN', text: expect.stringContaining('no saved login for marriott.com'), fix: { label: 'Open Saved logins', link: '/secrets' } });
  });
});

describe('pre-flight: the result', () => {
  const items = [noSavedLoginItem('att.com', 'vault'), { check: 'model' as const, code: 'MODEL_UNREACHABLE', text: 'The model did not answer.', fix: null }];

  it('ready without items; the note and the headline name the problems', () => {
    expect(preflightStatus([])).toBe('ready');
    expect(preflightStatus(items)).toBe('attention');
    expect(preflightNote({ items: [] })).toBeNull();
    expect(preflightNote({ items })).toMatch(/^Pre-flight before this run: There is no saved login for att\.com.* The model did not answer\.$/);
    expect(preflightHeadline(items)).toMatch(/\(and 1 more\)$/);
  });

  it('a stored row reads back; unknown checks and malformed items are dropped', () => {
    const at = new Date('2026-12-03T09:00:00Z');
    expect(readPreflight({ firingAt: at, checkedAt: at, status: 'attention', checked: ['node', 'bogus'], items: [...items, { nope: 1 }] })).toEqual({ firingAt: at.toISOString(), checkedAt: at.toISOString(), status: 'attention', checked: ['node'], items });
    expect(readPreflight(null)).toBeNull();
  });
});
