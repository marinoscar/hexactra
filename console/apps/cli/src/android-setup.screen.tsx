import { textColor, useTuiTheme, type TuiScreenProps } from '@marinoscar/platform-cli/tui';
import { Box, Text, useInput } from 'ink';
import { useMemo, useState, type ReactNode } from 'react';

import {
  formatSetupResult,
  planAndroidSetup,
  runAndroidSetup,
  sudoWithoutPassword,
  type SetupContext,
  type SetupResult,
  type SetupRunOptions,
} from './android-setup.js';

const TAIL_LINES = 12;

/**
 * Android: check and install everything the build needs (console dependencies,
 * a JDK, the Android SDK). Shows the plan, then Enter runs it and streams the
 * output; Esc goes back. A step that needs a sudo password is not started here:
 * the screen says to run `hexactra android setup` in a terminal instead.
 */
export function AndroidSetupScreen({ onDone, ctx, run }: TuiScreenProps & { ctx?: SetupContext; run?: SetupRunOptions['run'] }): ReactNode {
  const theme = useTuiTheme();
  // The plan is read once on mount, as the platform's Android screen reads the checkout.
  const plan = useMemo(() => planAndroidSetup(ctx), [ctx]);
  const [phase, setPhase] = useState<'plan' | 'running' | 'done'>('plan');
  const [lines, setLines] = useState<string[]>([]);
  const [result, setResult] = useState<SetupResult | null>(null);

  const start = () => {
    setPhase('running');
    const push = (line: string) => setLines((current) => [...current, line].slice(-TAIL_LINES));
    void runAndroidSetup(plan, { onLine: push, sudoWithoutPassword: sudoWithoutPassword(), run })
      .then((outcome) => {
        setResult(outcome);
        setPhase('done');
      })
      .catch((error: unknown) => {
        push(error instanceof Error ? error.message : String(error));
        setPhase('done');
      });
  };

  useInput((input, key) => {
    if (phase !== 'running' && (key.escape || input === 'q')) return onDone();
    if (phase === 'plan' && plan.problem === undefined && key.return) start();
  });

  return (
    <Box flexDirection="column" gap={1}>
      <Text bold {...textColor(theme.primary)}>
        Android: install dependencies
      </Text>
      {plan.problem !== undefined ? <Text {...textColor(theme.warning)}>{plan.problem}</Text> : null}
      {plan.steps.map((step) => (
        <Text key={step.id}>
          {step.state === 'done' ? '✓' : step.state === 'manual' ? '!' : '•'} {step.title}: {step.note}
        </Text>
      ))}
      {lines.length > 0 ? (
        <Box flexDirection="column">
          {lines.map((line, index) => (
            <Text key={`${index}-${line}`} dimColor wrap="truncate">
              {line}
            </Text>
          ))}
        </Box>
      ) : null}
      {result !== null ? <Text>{formatSetupResult(plan, result)}</Text> : null}
      <Text dimColor>
        {phase === 'plan' && plan.problem === undefined ? 'enter install what is missing · esc back' : phase === 'running' ? 'running…' : 'esc back'}
      </Text>
    </Box>
  );
}
