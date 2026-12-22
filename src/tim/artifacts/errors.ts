import { MAX_ARTIFACT_BYTES } from './constants.js';

/** The content of a transferred file does not have the expected size or SHA-256. */
export class ArtifactVerificationError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ArtifactVerificationError';
  }
}

export class ArtifactTooLargeError extends Error {
  constructor(size: number, maxBytes: number = MAX_ARTIFACT_BYTES) {
    super(`Artifact file is too large: ${size} bytes exceeds ${maxBytes} bytes`);
    this.name = 'ArtifactTooLargeError';
    this.size = size;
    this.maxBytes = maxBytes;
  }

  size: number;
  maxBytes: number;
}
