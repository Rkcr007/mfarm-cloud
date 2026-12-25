import type { ModelSlot } from '../src/ai/provider.ts';

/** Three real questions to each configured provider; true when all were answered as expected. */
export function smoke(slots: ModelSlot[], out?: (line: string) => void): Promise<boolean>;
export const QUESTIONS: ReadonlyArray<{ name: string }>;
