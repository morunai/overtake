// POSIX shell quoting for values written into generated shell scripts.
// Single quotes keep everything literal except a single quote itself, which is
// closed, escaped and reopened: it's becomes 'it'\''s'.
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
