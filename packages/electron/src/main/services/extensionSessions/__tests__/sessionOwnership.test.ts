// @vitest-environment node
import { expect, it } from 'vitest';
import { stripOwnerControlledMetadata } from '../sessionOwnership';

it('strips harness and stoppedBy', () => {
  expect(stripOwnerControlledMetadata({ harness: {}, stoppedBy: {}, keep: 1 })).toEqual({ keep: 1 });
});
