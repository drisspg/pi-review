/** Pi Review shown inside the Herdr desktop app: `?embed=herdr`, optionally with the page's own pane id. */
export type HerdrPage = { pane?: string };

export function herdrPageFromSearch(search: string): HerdrPage | null {
  const params = new URLSearchParams(search);
  if (params.get("embed") !== "herdr") return null;
  const pane = params.get("pane");
  return pane ? { pane } : {};
}
