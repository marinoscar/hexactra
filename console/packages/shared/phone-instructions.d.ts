/** The longest an owner's (or a task's) instructions for the phone agent may be. */
export declare const PHONE_INSTRUCTIONS_MAX: 2000;
export type PhoneLanguage = 'en' | 'es';
export declare const PHONE_LANGUAGES: readonly PhoneLanguage[];
/** The shipped instructions per language; each includes the AI disclosure. */
export declare const DEFAULT_PHONE_INSTRUCTIONS: Readonly<Record<PhoneLanguage, string>>;
/** The shipped text for a language (English for anything else). */
export declare function defaultPhoneInstructions(language: string): string;
/** Whether the text still says the caller is an AI (English or Spanish). */
export declare function mentionsAi(text: unknown): boolean;
