// E62.12 (#1407): the second run of a paired comparison asks the owner before EVERY commit-class step, and no saved approval covers one.
// The host says so through one hook (`asksEveryCommit`), read from its own records; without it the risk gate is exactly as before.
import { riskGate, type RiskRequest } from '../src/gates/risk-gate';
import { fakeBrowserRun } from '../src/testing';

const PAY: RiskRequest = { action: 'click', args: { selector: '#pay' }, reason: 'pay', facts: { label: 'Pay now', role: 'button', tag: 'button' }, described: true };
const UPLOAD: RiskRequest = { action: 'upload_file', args: { selector: '#cv' }, reason: '', facts: { label: 'Résumé', tag: 'input', inputType: 'file' }, described: true, upload: true };

function withSavedApproval(confirmRisky: boolean) {
  const run = fakeBrowserRun({ confirmRisky });
  run.approvals!.rules.push({ host: 'shop.example.test', category: 'payment', label: 'Pay now', id: 'rule-1', summary: 'Pay on shop' });
  return run;
}
const check = (run: ReturnType<typeof fakeBrowserRun>, r: RiskRequest) => riskGate.check(run.ctx as never, r, { tool: r.action } as never);

describe('risk gate: a run that asks before every commit (E62.12)', () => {
  it('without the hook a saved approval lets a matching payment through (as before)', async () => {
    const run = withSavedApproval(true);
    const v = await check(run, PAY);
    expect(v.kind).toBe('allow');
    expect((v as { data: { rule: { id: string } | null } }).data.rule?.id).toBe('rule-1');
  });

  it('with the hook the same payment asks the owner: the saved approval is not consulted', async () => {
    const run = withSavedApproval(true);
    const spy = jest.spyOn(run.approvals!, 'matchGate');
    run.ctx.ext.hooks.asksEveryCommit = () => true;
    const v = await check(run, PAY);
    expect(v.kind).toBe('refuse');
    expect((v as { text: string }).text).toMatch(/request_human/);
    expect(spy).not.toHaveBeenCalled();
    expect(run.ctx.memory.gatePending).toMatchObject({ category: 'payment', host: 'shop.example.test' });
  });

  it("with the hook a commit asks even when the task's confirmation is off", async () => {
    const run = withSavedApproval(false);
    expect((await check(run, PAY)).kind).toBe('allow');
    run.ctx.ext.hooks.asksEveryCommit = () => true;
    expect((await check(run, PAY)).kind).toBe('refuse');
  });

  it('with the hook an upload to the page is a commit that asks; without it, it is not gated', async () => {
    const run = withSavedApproval(true);
    expect((await check(run, UPLOAD)).kind).toBe('allow');
    run.ctx.ext.hooks.asksEveryCommit = () => true;
    const v = await check(run, UPLOAD);
    expect(v.kind).toBe('refuse');
    expect(run.ctx.memory.gatePending).toEqual({ category: 'submit', label: 'file upload', host: 'shop.example.test' });
  });

  it("the owner's confirmation in the run lets that one step through", async () => {
    const run = withSavedApproval(true);
    run.ctx.ext.hooks.asksEveryCommit = () => true;
    expect((await check(run, UPLOAD)).kind).toBe('refuse');
    run.ctx.memory.confirmedTarget = run.ctx.memory.gatePending;
    expect((await check(run, UPLOAD)).kind).toBe('allow');
  });

  it('an ordinary click is not gated, hook or not', async () => {
    const run = withSavedApproval(true);
    run.ctx.ext.hooks.asksEveryCommit = () => true;
    expect((await check(run, { action: 'click', args: { selector: '#next' }, reason: '', facts: { label: 'Next', role: 'button', tag: 'button', inputType: 'button' }, described: true })).kind).toBe('allow');
  });

  it('a hook that throws reads as asking', async () => {
    const run = withSavedApproval(true);
    run.ctx.ext.hooks.asksEveryCommit = () => {
      throw new Error('boom');
    };
    expect((await check(run, PAY)).kind).toBe('refuse');
  });
});
