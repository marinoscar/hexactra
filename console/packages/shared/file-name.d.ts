// The one rule list for the name of a file the agent holds (E57.2, #1135). See file-name.js.

/** Bumped when a rule changes what a name becomes. */
export declare const FILE_NAME_RULES_VERSION: number;
/** The longest name, in UTF-16 code units (so also in characters). */
export declare const MAX_FILE_NAME_LENGTH: number;
/** What an empty name becomes. */
export declare const DEFAULT_FILE_NAME: string;
/** The longest extension kept when a name is clipped, without the dot. */
export declare const MAX_EXTENSION_LENGTH: number;
/** What a refused character becomes. */
export declare const REPLACEMENT: string;
/** Names Windows reserves for devices, compared without case against what stands before the first dot. */
export declare const RESERVED_DEVICE_NAMES: readonly string[];

export type FileNamePatternKey = 'separator' | 'control' | 'bidi' | 'invisible' | 'forbidden' | 'whitespace' | 'leading' | 'trailing' | 'extension';
/** The character classes, as regex sources. */
export declare const FILE_NAME_PATTERNS: Readonly<Record<FileNamePatternKey, { readonly source: string; readonly flags: string }>>;
/** The steps of `sanitiseFileName`, in order. */
export declare const FILE_NAME_STEPS: readonly string[];
/** What every implementation of the rules must turn each input into. */
export declare const FILE_NAME_CASES: readonly { readonly input: string; readonly output: string }[];

/**
 * The name a file is stored and shown under. Always 1 to 200 characters, with no path, control or bidirectional character,
 * no leading dot and no reserved device name. The original name is never kept.
 */
export declare function sanitiseFileName(input: unknown): string;
/** The extension of a (sanitised) name, lowercase and without the dot; '' when it has none. */
export declare function fileExtension(name: string): string;
