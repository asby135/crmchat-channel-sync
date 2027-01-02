/**
 * Remove a connection string and its password from text before it is logged.
 * Covers the whole URL and the password on its own, raw and URL-decoded.
 */
export function redactConnection(text: string, connectionString: string): string {
  let out = text.split(connectionString).join("<DATABASE_URL>");
  let password = "";
  try {
    password = new URL(connectionString).password;
  } catch {
    return out;
  }
  const forms = new Set([password, safeDecode(password)]);
  for (const form of forms) {
    // Very short passwords would blank out ordinary words.
    if (form.length >= 4) out = out.split(form).join("<password>");
  }
  return out;
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
