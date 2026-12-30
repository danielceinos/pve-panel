// Rules for the session signing secret, shared by startup and the setup check.
// Startup fails closed: a guessable value lets anyone forge a session, and it is
// also the input to the key that encrypts stored 2FA and SMTP secrets.
export const JWT_SECRET_MIN_LENGTH = 32;

// Placeholders from examples and documentation, or obvious guesses.
const PLACEHOLDER = /change[-_ ]?me|replace[-_ ]?(?:me|with)|your[-_ ]?(?:jwt[-_ ]?)?secret|placeholder|(?:^|[-_ ])example(?:[-_ ]|$)|^(?:secret|password|jwt[-_]?secret|example)/i;

export function weakJwtSecretReason(secret) {
  if (typeof secret !== 'string' || !secret.trim()) return 'it is empty';
  if (PLACEHOLDER.test(secret)) return 'it looks like an example or placeholder';
  if (secret.trim().length < JWT_SECRET_MIN_LENGTH) {
    return `it is shorter than ${JWT_SECRET_MIN_LENGTH} characters`;
  }
  if (new Set(secret).size < 4) return 'it uses too few different characters';
  return null;
}
