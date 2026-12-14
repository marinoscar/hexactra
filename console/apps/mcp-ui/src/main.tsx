// The run card's entry: the small MCP Apps bridge every card uses
// (src/shared/lite-host.ts, with ChatGPT's window.openai as its fallback).
// It used the SDK's App until #1543: the SDK made the card 286 KB, and
// ChatGPT never showed it ("Couldn't open ..."); the bridge is tested
// against the SDK's own host side (test/lite-host.test.ts).
import { version } from '../package.json';
import { ALLOWED_TOOLS } from './model';
import { RunCard } from './RunCard';
import { mountWidget } from './shared/mount';
import './styles.css';

mountWidget({ name: 'Hexactra run card', version }, ALLOWED_TOOLS, (host) => <RunCard host={host} />);
