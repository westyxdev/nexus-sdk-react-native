import { NexusError } from './core';

/**
 * Thrown when a Nexus hook is called outside a `<NexusProvider>`.
 */
export class NexusNotInitializedError extends NexusError {
  static override readonly errorName = 'NexusNotInitializedError';

  constructor(
    message = 'nexus: useNexus() must be called inside a <NexusProvider>. ' +
      'Wrap the component tree with <NexusProvider config={...}>.',
  ) {
    super(message);
    this.name = 'NexusNotInitializedError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
