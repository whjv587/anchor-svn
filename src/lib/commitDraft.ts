const key = (wcPath: string) => `anchorsvn.commitDraft:${wcPath}`;

export function loadCommitDraft(wcPath: string): string {
  return localStorage.getItem(key(wcPath)) ?? "";
}

export function saveCommitDraft(wcPath: string, message: string): void {
  if (message.trim()) localStorage.setItem(key(wcPath), message);
  else localStorage.removeItem(key(wcPath));
}
