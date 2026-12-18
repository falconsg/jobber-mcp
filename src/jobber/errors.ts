/**
 * An error whose message is safe to show to the user or to Claude. Messages have no
 * full stop at the end.
 *
 * For writes, `definite` matters: true means Jobber certainly did not change
 * anything (nothing was sent, or it answered with a refusal). When it is not
 * true, the write may have gone through and must be checked by a person.
 */
export class JobberError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly definite = false,
  ) {
    super(message);
    this.name = 'JobberError';
  }
}

export const badInput = (message: string) => new JobberError('bad_input', message, true);
