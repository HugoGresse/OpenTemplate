import { describe, expect, it } from 'vitest';

describe('test runtime', () => {
  // Production runs on Bun, and some dependencies behave differently there than on
  // Node (see patches/). A suite that silently ran on Node would prove nothing.
  it('is Bun, the runtime production uses', () => {
    expect(process.versions.bun).toBeDefined();
  });
});
