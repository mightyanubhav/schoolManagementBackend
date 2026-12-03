// Every date the school prints uses dd/mm/yyyy, in Indian time so a stored
// midnight-UTC day never shows as the previous day.
const formatter = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  timeZone: "Asia/Kolkata",
});

export function formatDate(value, fallback = "—") {
  if (value == null || value === "") return fallback;
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return fallback;
  return formatter.format(date);
}
