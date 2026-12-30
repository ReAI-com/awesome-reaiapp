// Requests can complete after a workspace switch or after a newer poll.
// A late mutation from another workspace must not invalidate the active poll.
export class WorkspaceRequests {
  private id = "";
  private sequence = 0;

  select(id: string) {
    if (this.id === id) return false;
    this.id = id;
    this.sequence++;
    return true;
  }

  active(id: string) {
    return this.id === id;
  }

  async refresh<T>(id: string, read: () => Promise<T>, apply: (value: T) => void) {
    if (!this.active(id)) return;
    const sequence = ++this.sequence;
    try {
      const value = await read();
      if (sequence === this.sequence) apply(value);
    } catch (error) {
      if (sequence === this.sequence) throw error;
    }
  }
}

export function updateDraft(
  drafts: Record<string, string>, id: string, value: string, expected?: string,
) {
  if (expected !== undefined && drafts[id] !== expected) return drafts;
  return { ...drafts, [id]: value };
}
