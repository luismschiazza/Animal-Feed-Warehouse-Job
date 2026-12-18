// These fields are single SMTP mailboxes, not address lists or display-name syntax.
export function isMailAddress(value?: string): value is string {
  return !!value && value.length <= 254 && /^[^\s@<>,;:"\\]+@[^\s@<>,;:"\\]+$/.test(value);
}

export function isMailConfigText(value?: string): value is string {
  return (
    !!value?.trim() &&
    !Array.from(value).some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)
  );
}
