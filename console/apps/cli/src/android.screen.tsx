import { androidTuiScreen } from '@marinoscar/platform-cli/android';
import { textColor, useTuiTheme, type TuiScreenProps } from '@marinoscar/platform-cli/tui';
import { Box, Text, useInput } from 'ink';
import { useEffect, useState, type ComponentType, type ReactNode } from 'react';

import { AndroidSetupScreen } from './android-setup.screen.js';
import { applyAndroidCheckout, cloneOfThisCli, missingDependenciesMessage, nestedCheckoutNote, noCheckoutMessage } from './android-checkout.js';

/** What the folder check found, as the notice to show before the platform's screen (#478). */
export function androidScreenNotice(ctx: Parameters<typeof applyAndroidCheckout>[0] = {}): { problem?: string; note?: string } {
  const checkout = applyAndroidCheckout(ctx);
  if (checkout.root === undefined) return { problem: noCheckoutMessage(checkout, ctx.cwd ?? process.cwd(), cloneOfThisCli(ctx)) };
  const problem = missingDependenciesMessage(checkout.root, ctx);
  return {
    ...(problem !== undefined ? { problem } : {}),
    ...(checkout.nested && !checkout.explicit ? { note: nestedCheckoutNote(checkout.root) } : {}),
  };
}

/**
 * The platform's Android screen behind the folder check: a wrong folder or a
 * checkout without its dependencies is said first, because a release would
 * otherwise bump the version and fail a minute into Gradle. Enter goes on (the
 * releases list and the keystore need no checkout); Esc returns to the menu.
 */
export function AndroidGateScreen(props: TuiScreenProps): ReactNode {
  const theme = useTuiTheme();
  // Before the platform's screen mounts: it reads the checkout once, on mount.
  const [notice] = useState(() => androidScreenNotice());
  const [accepted, setAccepted] = useState(notice.problem === undefined);
  const [installing, setInstalling] = useState(false);
  const [Screen, setScreen] = useState<ComponentType<TuiScreenProps> | null>(null);

  useEffect(() => {
    let mounted = true;
    void androidTuiScreen.load?.().then((loaded) => {
      if (mounted) setScreen(() => loaded);
    });
    return () => {
      mounted = false;
    };
  }, []);

  // `i` opens the setup from the notice and from the platform's own screen (which uses
  // r and esc); esc and enter belong to the notice only until it is accepted.
  useInput((input, key) => {
    if (input === 'i') setInstalling(true);
    else if (!accepted && key.escape) props.onDone();
    else if (!accepted && key.return) setAccepted(true);
  }, { isActive: !installing });

  if (installing) return <AndroidSetupScreen {...props} />;
  if (!accepted) {
    return (
      <Box flexDirection="column">
        <Text bold {...textColor(theme.warning)}>
          Android app: this folder is not ready to build
        </Text>
        <Text>{notice.problem}</Text>
        <Text dimColor>i check and install what is missing · enter continue anyway · esc back</Text>
      </Box>
    );
  }
  if (Screen === null) return <Text dimColor>Loading…</Text>;
  return (
    <Box flexDirection="column">
      {notice.note !== undefined ? <Text dimColor>{notice.note}</Text> : null}
      <Screen {...props} />
      <Text dimColor>i check and install what is missing (console dependencies, JDK, Android SDK)</Text>
    </Box>
  );
}
