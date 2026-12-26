import type assert from 'node:assert/strict';

export interface Mutant {
  id: string;
  task: string;
  file: string;
  kind: string;
  description: string;
  from: string;
  to: string;
  proof: (load: (file: string) => Promise<any>, assertion: typeof assert) => Promise<unknown>;
}
export const MUTANTS: Mutant[];
export function applyMutant(files: Record<string, string>, mutant?: Mutant): Record<string, string>;
