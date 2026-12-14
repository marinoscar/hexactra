// The test phone menu (E64.23, #1526): its script, and its driver on the worker's media seam (CI). The live driver is `telnyx-menu.ts`.
export { TestMenu, DEFAULT_MENU, answerLine, type MenuAction, type MenuConfig, type MenuLanguage, type MenuRecord, type MenuStage } from './menu-script';
export { MenuMedia, type FakeCaller, type MenuCall, type MenuMediaOptions } from './menu-media';
export { DialError } from '../src/media';
