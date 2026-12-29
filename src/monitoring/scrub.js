// Everything sent to Sentry passes through here. Links can carry tokens (password recovery, invites) and error
// messages can carry an email or phone, so only the path and a redacted message leave the browser.
const EMAIL = /[^\s@"'<>/?&=]+@[^\s@"'<>/?&=]+\.[A-Za-z]{2,}/g;
const LONG_NUMBER = /\+?\d[\d\s().-]{6,}\d/g;

export function redact(text) {
  return String(text)
    .replace(/(https?:\/\/[^\s?#"']+)[?#][^\s"']*/g, "$1")
    .replace(EMAIL, "[email]")
    .replace(LONG_NUMBER, "[número]");
}

export function scrubUrl(url) {
  return String(url || "").split(/[?#]/)[0];
}

export function scrubEvent(event) {
  const clean = { ...event };
  delete clean.user;
  delete clean.breadcrumbs;
  delete clean.extra;
  if (clean.request) clean.request = { url: scrubUrl(clean.request.url), headers: { "User-Agent": clean.request.headers?.["User-Agent"] } };
  if (clean.message) clean.message = redact(clean.message);
  if (clean.exception?.values) {
    clean.exception = {
      ...clean.exception,
      values: clean.exception.values.map((v) => ({ ...v, value: v.value == null ? v.value : redact(v.value) })),
    };
  }
  return clean;
}
